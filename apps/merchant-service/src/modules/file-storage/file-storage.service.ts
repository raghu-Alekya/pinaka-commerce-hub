import { BadRequestException, Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ObjectStorage } from './object-storage';
import { StorageConfigService } from './storage-config.service';
import { contentTypeForFilename, type ResolvedStorageConfig } from './storage-config.constants';

/**
 * Merchant file layout, shared by local disk and S3:
 *
 *   {MerchantName}/{StoreName}/images/{filename}
 *   {MerchantName}/{StoreName}/images/{products|categories|...}/{filename}
 *   {MerchantName}/{StoreName}/media/{filename}
 *   employees/{filename}
 *
 * Local files stay under uploads/ and are served at /uploads/.
 * S3 objects use the configured base path and return HTTPS URLs.
 */
@Injectable()
export class FileStorageService implements OnModuleInit {
  private readonly logger = new Logger(FileStorageService.name);
  readonly root =
    process.env.MERCHANT_UPLOAD_ROOT?.trim() || join(process.cwd(), 'uploads');
  private readonly objects: ObjectStorage;

  constructor(
    @Inject(StorageConfigService) private readonly storageConfig: StorageConfigService,
  ) {
    this.objects = new ObjectStorage(this.root);
  }

  async onModuleInit(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const config = await this.storageConfig.getConfig();
    this.logger.log(
      config.storageProvider === 's3'
        ? `Merchant file storage: s3://${config.s3Bucket}/${config.s3BasePath}`
        : `Merchant file root: ${this.root}`,
    );
  }

  folderName(value: string): string {
    const cleaned = String(value ?? '')
      .replace(/\s+/g, '')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
      .replace(/^\.+/, '');
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      throw new BadRequestException('A folder name is required');
    }
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)
      ? `${cleaned}_`
      : cleaned;
  }

  async ensureMerchantFolder(merchantName: string): Promise<string> {
    const relative = this.folderName(merchantName);
    const config = await this.storageConfig.getConfig();
    if (config.storageProvider === 'local') {
      const path = join(this.root, relative);
      await mkdir(path, { recursive: true });
      this.logger.log(`Merchant folder ready: ${path}`);
      return path;
    }
    return relative;
  }

  async ensureStoreFolder(
    merchantName: string,
    storeName: string,
  ): Promise<string> {
    const relative = `${this.folderName(merchantName)}/${this.folderName(storeName)}`;
    const config = await this.storageConfig.getConfig();
    if (config.storageProvider === 'local') {
      const path = join(this.root, this.folderName(merchantName), this.folderName(storeName));
      await mkdir(path, { recursive: true });
      this.logger.log(`Store folder ready: ${path}`);
      return path;
    }
    return relative;
  }

  async ensureStoreImagesFolder(merchantName: string, storeName: string): Promise<string> {
    const storeFolder = await this.ensureStoreFolder(merchantName, storeName);
    const config = await this.storageConfig.getConfig();
    if (config.storageProvider === 'local') {
      const path = join(storeFolder, 'images');
      await mkdir(path, { recursive: true });
      return path;
    }
    return `${storeFolder}/images`;
  }

  async storeImagePublicPath(merchantName: string, storeName: string, filename: string): Promise<string> {
    const file = this.imageFileName(filename);
    if (!file) throw new BadRequestException('Invalid icon file name');
    return this.publicUrl(this.storeImageRelative(merchantName, storeName, file));
  }

  /**
   * Returns the canonical stored URL when the value already points at this
   * store's images folder. Any other location returns null.
   */
  async ownedStoreImagePath(merchantName: string, storeName: string, value: string): Promise<string | null> {
    const relative = await this.relativePathFromPublicUrl(value);
    if (!relative) return null;
    const parts = relative.split('/');
    if (parts.length !== 4 || parts[2] !== 'images') return null;
    if (parts[0] !== this.folderName(merchantName) || parts[1] !== this.folderName(storeName)) {
      return null;
    }
    const file = this.imageFileName(parts[3]);
    if (!file) return null;
    return this.canonicalOwnedUrl(value, this.storeImageRelative(merchantName, storeName, file));
  }

  async saveStoreImage(
    merchantName: string,
    storeName: string,
    filename: string,
    contents: Buffer,
  ): Promise<string> {
    const file = this.imageFileName(filename);
    if (!file) throw new BadRequestException('Invalid icon file name');
    await this.ensureStoreImagesFolder(merchantName, storeName);
    return this.putRelative(this.storeImageRelative(merchantName, storeName, file), contents);
  }

  async saveStoreModuleImage(
    merchantLabel: string,
    storeName: string,
    imageFor: string,
    originalExtension: string,
    contents: Buffer,
  ): Promise<string> {
    const allowedPurposes = [
      'product',
      'category',
      'brand',
      'tag',
      'fastkey',
      'other',
    ];

    if (!allowedPurposes.includes(imageFor)) {
      throw new BadRequestException('Invalid image purpose');
    }

    const extension = originalExtension.toLowerCase();

    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(extension)) {
      throw new BadRequestException('Unsupported image format');
    }

    const filename = `${randomUUID()}${extension}`;
    await this.ensureStoreImagesFolder(merchantLabel, storeName);
    const relative = `${this.folderName(merchantLabel)}/${this.folderName(storeName)}/images/${imageFor}s/${filename}`;
    return this.putRelative(relative, contents);
  }

  async saveStoreMedia(merchantName: string, storeName: string, filename: string, contents: Buffer): Promise<string> {
    const extension = filename.toLowerCase().match(/\.[a-z0-9]{1,10}$/)?.[0] ?? '';
    if (!extension) throw new BadRequestException('Media file extension is required');
    const safeName = `${randomUUID()}${extension}`;
    await this.ensureStoreFolder(merchantName, storeName);
    const relative = `${this.folderName(merchantName)}/${this.folderName(storeName)}/media/${safeName}`;
    return this.putRelative(relative, contents, contentTypeForFilename(filename));
  }

  async copyStoreMediaFile(merchantName: string, storeName: string, filename: string, sourcePath: string): Promise<string> {
    const extension = filename.toLowerCase().match(/\.[a-z0-9]{1,10}$/)?.[0] ?? '';
    if (!extension) throw new BadRequestException('Media file extension is required');
    const safeName = `${randomUUID()}${extension}`;
    await this.ensureStoreFolder(merchantName, storeName);
    const relative = `${this.folderName(merchantName)}/${this.folderName(storeName)}/media/${safeName}`;
    const config = await this.storageConfig.getConfig();
    await this.objects.putFromFile(config, this.objectKey(config, relative), sourcePath, contentTypeForFilename(filename));
    return this.publicUrlForConfig(config, relative);
  }

  async saveEmployeeImage(filename: string, contents: Buffer, contentType?: string): Promise<string> {
    const file = this.imageFileName(filename);
    if (!file) throw new BadRequestException('Invalid employee image file name');
    return this.putRelative(`employees/${file}`, contents, contentType);
  }

  async saveFastkeyImage(filename: string, contents: Buffer, contentType?: string): Promise<string> {
    const file = this.imageFileName(filename);
    if (!file) throw new BadRequestException('Invalid fastkey image file name');
    return this.putRelative(`fastkeys/${file}`, contents, contentType);
  }

  async savePromotionalImage(filename: string, contents: Buffer, contentType?: string): Promise<string> {
    const file = String(filename ?? '');
    if (!/^[0-9a-f-]{36}\.(png|jpe?g|webp|gif)$/i.test(file)) {
      throw new BadRequestException('Invalid promotional image file name');
    }
    return this.putRelative(`customer-display-promotions/${file}`, contents, contentType);
  }

  async deleteStoreMedia(merchantName: string, storeName: string, url: string): Promise<void> {
    const relative = await this.relativePathFromPublicUrl(url);
    if (!relative) throw new BadRequestException('Invalid media URL');
    const parts = relative.split('/');
    const filename = parts[parts.length - 1] ?? '';
    const isEmployeeImagePath = parts.length === 2 && parts[0] === 'employees'
      && /^[0-9a-f-]{36}\.(png|jpe?g|webp)$/i.test(filename);
    if (isEmployeeImagePath) {
      await this.deleteRelative(relative, url);
      return;
    }
    const isMediaPath = parts.length === 4 && parts[2] === 'media';
    const isStoreImagePath = parts.length === 5 && parts[2] === 'images'
      && ['products', 'categories', 'brands', 'tags', 'fastkeys', 'others'].includes(parts[3]);
    if (parts[0] !== this.folderName(merchantName)
      || parts[1] !== this.folderName(storeName) || (!isMediaPath && !isStoreImagePath)
      || !/^[0-9a-f-]{36}\.[a-z0-9]{1,10}$/i.test(filename)) {
      throw new BadRequestException('Media path does not belong to this store');
    }
    await this.deleteRelative(relative, url);
  }

  async deletePublicUrl(url: string): Promise<void> {
    const relative = await this.relativePathFromPublicUrl(url);
    if (!relative) return;
    await this.deleteRelative(relative, url);
  }

  async objectSizeForUrl(url: string): Promise<number | null> {
    const relative = await this.relativePathFromPublicUrl(url);
    if (!relative) return null;
    const config = await this.storageConfig.getConfig();
    return this.objects.size(config, this.objectKey(config, relative), relative);
  }

  async relativePathFromPublicUrl(value: string): Promise<string | null> {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    let pathname = raw;
    let absolute: URL | null = null;
    if (/^https?:\/\//i.test(raw)) {
      try {
        absolute = new URL(raw);
        pathname = absolute.pathname;
      } catch {
        return null;
      }
    }
    const decoded = this.decodeRelative(pathname.replace(/^\/+/, ''));
    if (!decoded) return null;
    if (decoded === 'uploads' || decoded.startsWith('uploads/')) {
      return decoded === 'uploads' ? null : decoded.slice('uploads/'.length);
    }
    const config = await this.storageConfig.getConfig();
    if (absolute && config.s3PublicBaseUrl) {
      const publicBase = config.s3PublicBaseUrl.replace(/\/+$/, '');
      if (raw === publicBase || raw.startsWith(`${publicBase}/`)) {
        const remainder = this.decodeRelative(raw.slice(publicBase.length).replace(/^\/+/, '').split(/[?#]/, 1)[0]);
        return this.stripBasePath(remainder, config.s3BasePath);
      }
    }
    const s3Relative = absolute ? this.relativePathFromS3Url(absolute, decoded, config) : null;
    if (s3Relative) return s3Relative;
    if (config.s3BasePath && (decoded === config.s3BasePath || decoded.startsWith(`${config.s3BasePath}/`))) {
      return decoded === config.s3BasePath ? null : decoded.slice(config.s3BasePath.length + 1);
    }
    return null;
  }

  async isManagedUploadUrl(value: string): Promise<boolean> {
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('..')) return false;
    if (raw.startsWith('/uploads/')) return true;
    return Boolean(await this.relativePathFromPublicUrl(raw));
  }

  async listFastkeyUploadFolders(): Promise<Record<string, Array<{ name: string; relativePath: string; folder: string }>>> {
    const config = await this.storageConfig.getConfig();
    const prefix = this.objectKey(config, 'fastkey-images');
    const localOverride = config.storageProvider === 'local'
      ? process.env.FASTKEY_UPLOAD_IMAGE_DIR?.trim()
      : '';
    const listed = localOverride
      ? await this.objects.listLocalAbsolute(localOverride, 'fastkey-images')
      : await this.objects.list(config, prefix, 'fastkey-images');
    const folders: Record<string, Array<{ name: string; relativePath: string; folder: string }>> = {};
    for (const item of listed) {
      const relative = config.storageProvider === 's3'
        ? this.stripBasePath(item.key, config.s3BasePath)
        : item.key;
      if (!relative?.startsWith('fastkey-images/')) continue;
      const parts = relative.split('/');
      if (parts.length !== 3) continue;
      const folder = parts[1];
      const name = parts[2];
      if (!folder || folder.includes('..') || !/\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) continue;
      folders[folder] ??= [];
      folders[folder].push({ name, folder, relativePath: relative });
    }
    for (const folder of Object.keys(folders)) {
      folders[folder].sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }));
    }
    return folders;
  }

  async publicUrlForRelative(relativePath: string): Promise<string> {
    return this.publicUrl(relativePath);
  }

  private async putRelative(relativePath: string, contents: Buffer, contentType?: string): Promise<string> {
    const config = await this.storageConfig.getConfig();
    const filename = relativePath.split('/').pop() || relativePath;
    await this.objects.put(
      config,
      this.objectKey(config, relativePath),
      contents,
      contentType || contentTypeForFilename(filename),
    );
    return this.publicUrlForConfig(config, relativePath);
  }

  private async deleteRelative(relativePath: string, originalUrl: string): Promise<void> {
    if (this.isLocalStyleUrl(originalUrl)) {
      await this.objects.deleteLocalRelative(relativePath);
      return;
    }
    const config = await this.storageConfig.getConfig();
    await this.objects.delete(config, this.objectKey(config, relativePath));
  }

  private async publicUrl(relativePath: string): Promise<string> {
    const config = await this.storageConfig.getConfig();
    return this.publicUrlForConfig(config, relativePath);
  }

  private publicUrlForConfig(config: ResolvedStorageConfig, relativePath: string): string {
    const encodedRelative = relativePath.split('/').map((part) => encodePathSegment(part)).join('/');
    if (config.storageProvider === 's3') {
      const key = this.objectKey(config, relativePath);
      const encodedKey = key.split('/').map((part) => encodePathSegment(part)).join('/');
      return `${config.s3PublicBaseUrl}/${encodedKey}`;
    }
    return `/uploads/${encodedRelative}`;
  }

  private async canonicalOwnedUrl(original: string, relativePath: string): Promise<string> {
    if (this.isLocalStyleUrl(original)) {
      return `/uploads/${relativePath.split('/').map((part) => encodePathSegment(part)).join('/')}`;
    }
    return this.publicUrl(relativePath);
  }

  private storeImageRelative(merchantName: string, storeName: string, filename: string): string {
    return `${this.folderName(merchantName)}/${this.folderName(storeName)}/images/${filename}`;
  }

  private objectKey(config: ResolvedStorageConfig, relativePath: string): string {
    const relative = relativePath.replace(/^\/+|\/+$/g, '');
    if (config.storageProvider !== 's3') return relative;
    return config.s3BasePath ? `${config.s3BasePath}/${relative}` : relative;
  }

  private relativePathFromS3Url(
    absolute: URL,
    decodedPath: string,
    config: ResolvedStorageConfig,
  ): string | null {
    const bucket = config.s3Bucket.trim().toLowerCase();
    if (!bucket) return null;
    const host = absolute.hostname.toLowerCase();
    const region = config.s3Region.trim().toLowerCase() || 'us-east-1';
    const virtualHosts = new Set([
      `${bucket}.s3.amazonaws.com`,
      `${bucket}.s3.${region}.amazonaws.com`,
      `${bucket}.s3.dualstack.${region}.amazonaws.com`,
    ]);
    if (virtualHosts.has(host)) {
      return this.stripBasePath(decodedPath, config.s3BasePath);
    }
    const pathHosts = new Set([
      's3.amazonaws.com',
      `s3.${region}.amazonaws.com`,
      `s3.dualstack.${region}.amazonaws.com`,
    ]);
    if (!pathHosts.has(host)) return null;
    if (decodedPath === bucket) return null;
    if (!decodedPath.toLowerCase().startsWith(`${bucket}/`)) return null;
    return this.stripBasePath(decodedPath.slice(bucket.length + 1), config.s3BasePath);
  }

  private stripBasePath(value: string | null, basePath: string): string | null {
    if (!value) return null;
    if (!basePath) return value;
    if (value === basePath) return null;
    return value.startsWith(`${basePath}/`) ? value.slice(basePath.length + 1) : value;
  }

  private decodeRelative(pathname: string): string | null {
    const parts = pathname.split('/').filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    if (!parts.length || parts.some((part) => part === '.' || part === '..' || part.includes('\\'))) {
      return null;
    }
    return parts.join('/');
  }

  private isLocalStyleUrl(value: string): boolean {
    const raw = String(value ?? '').trim();
    if (raw.startsWith('/uploads/')) return true;
    if (!/^https?:\/\//i.test(raw)) return false;
    try {
      return new URL(raw).pathname.startsWith('/uploads/');
    } catch {
      return false;
    }
  }

  private imageFileName(filename: string): string | null {
    const file = String(filename ?? '');
    return /^[0-9a-f-]{36}\.(png|jpe?g|webp)$/i.test(file) ? file : null;
  }
}

/** encodeURIComponent leaves quotes in names such as AA'sCorner, which breaks image URLs. */
export function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

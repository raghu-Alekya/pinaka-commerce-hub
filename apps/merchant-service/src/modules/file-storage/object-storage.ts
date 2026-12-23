import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { S3_CACHE_CONTROL, type ResolvedStorageConfig } from './storage-config.constants';

export type ListedObject = {
  key: string;
  name: string;
};

type S3Sdk = typeof import('@aws-sdk/client-s3');

export class ObjectStorage {
  private s3?: { region: string; client: InstanceType<S3Sdk['S3Client']> };
  private s3Sdk?: Promise<S3Sdk>;

  constructor(private readonly localRoot: string) {}

  async put(
    config: ResolvedStorageConfig,
    objectKey: string,
    contents: Buffer,
    contentType: string,
  ): Promise<void> {
    if (config.storageProvider === 's3') {
      const { sdk, client } = await this.client(config);
      await client.send(new sdk.PutObjectCommand({
        Bucket: config.s3Bucket,
        Key: objectKey,
        Body: contents,
        ContentType: contentType,
        CacheControl: S3_CACHE_CONTROL,
      }));
      return;
    }
    const diskPath = this.localPath(objectKey);
    await mkdir(dirname(diskPath), { recursive: true });
    await writeFile(diskPath, contents);
  }

  async putFromFile(
    config: ResolvedStorageConfig,
    objectKey: string,
    sourcePath: string,
    contentType: string,
  ): Promise<void> {
    const contents = await readFile(sourcePath);
    await this.put(config, objectKey, contents, contentType);
  }

  async delete(config: ResolvedStorageConfig, objectKey: string): Promise<void> {
    if (config.storageProvider === 's3') {
      const { sdk, client } = await this.client(config);
      await client.send(new sdk.DeleteObjectCommand({
        Bucket: config.s3Bucket,
        Key: objectKey,
      }));
      return;
    }
    try {
      await unlink(this.localPath(objectKey));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async deleteLocalRelative(relativePath: string): Promise<void> {
    try {
      await unlink(this.localPath(relativePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async size(config: ResolvedStorageConfig, objectKey: string, relativePath: string): Promise<number | null> {
    if (config.storageProvider === 's3') {
      try {
        const { sdk, client } = await this.client(config);
        const head = await client.send(new sdk.HeadObjectCommand({
          Bucket: config.s3Bucket,
          Key: objectKey,
        }));
        return typeof head.ContentLength === 'number' ? head.ContentLength : null;
      } catch {
        const localSize = await this.localSize(relativePath);
        return localSize;
      }
    }
    return this.localSize(relativePath);
  }

  async list(
    config: ResolvedStorageConfig,
    prefix: string,
    localRelativePrefix: string,
  ): Promise<ListedObject[]> {
    if (config.storageProvider === 's3') {
      const { sdk, client } = await this.client(config);
      const listed: ListedObject[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(new sdk.ListObjectsV2Command({
          Bucket: config.s3Bucket,
          Prefix: prefix.endsWith('/') ? prefix : `${prefix}/`,
          ContinuationToken: token,
        }));
        for (const item of page.Contents ?? []) {
          if (!item.Key || item.Key.endsWith('/')) continue;
          listed.push({
            key: item.Key,
            name: item.Key.split('/').pop() || item.Key,
          });
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return listed;
    }
    return this.listLocal(localRelativePrefix);
  }

  async listLocalAbsolute(directory: string, keyPrefix: string): Promise<ListedObject[]> {
    const listed: ListedObject[] = [];
    const walk = async (current: string, prefix: string) => {
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const nextKey = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(current, entry.name), nextKey);
        else if (entry.isFile()) listed.push({ key: nextKey, name: entry.name });
      }
    };
    await walk(directory, keyPrefix.replace(/\/+$/, ''));
    return listed;
  }

  localPath(relativePath: string): string {
    return join(this.localRoot, ...relativePath.split('/').filter(Boolean));
  }

  private async localSize(relativePath: string): Promise<number | null> {
    try {
      const info = await stat(this.localPath(relativePath));
      return info.isFile() ? info.size : null;
    } catch {
      return null;
    }
  }

  private async listLocal(relativePrefix: string): Promise<ListedObject[]> {
    const root = this.localPath(relativePrefix);
    const listed: ListedObject[] = [];
    const walk = async (directory: string, keyPrefix: string) => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const nextKey = keyPrefix ? `${keyPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(directory, entry.name), nextKey);
        else if (entry.isFile()) listed.push({ key: nextKey, name: entry.name });
      }
    };
    await walk(root, relativePrefix.replace(/\/+$/, ''));
    return listed;
  }

  private loadS3Sdk(): Promise<S3Sdk> {
    if (!this.s3Sdk) {
      this.s3Sdk = import('@aws-sdk/client-s3').catch((error: unknown) => {
        this.s3Sdk = undefined;
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `S3 storage requires @aws-sdk/client-s3. Run pnpm install in the repo root. ${detail}`,
        );
      });
    }
    return this.s3Sdk;
  }

  private async client(config: ResolvedStorageConfig): Promise<{
    sdk: S3Sdk;
    client: InstanceType<S3Sdk['S3Client']>;
  }> {
    const sdk = await this.loadS3Sdk();
    if (!this.s3 || this.s3.region !== config.s3Region) {
      this.s3 = {
        region: config.s3Region,
        client: new sdk.S3Client({ region: config.s3Region }),
      };
    }
    return { sdk, client: this.s3.client };
  }
}

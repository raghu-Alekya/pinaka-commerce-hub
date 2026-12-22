import {
  BadRequestException,
  Inject,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { DashboardDatabase } from '../dashboard/dashboard.database';
import {
  DEFAULT_S3_REGION,
  STORAGE_PROVIDERS,
  normalizeBasePath,
  resolveS3PublicBaseUrl,
  resolveS3Region,
  type StorageProvider,
  type StorageSettingsSource,
} from './storage-settings.constants';
import { UpdateStorageSettingsDto } from './storage-settings.dto';
import { ensureStorageSettingsSchema } from './storage-settings.schema';

type StorageSettingsRow = {
  storage_provider: string | null;
  s3_bucket: string | null;
  s3_region: string | null;
  s3_base_path: string | null;
  s3_public_base_url: string | null;
  updated_at: Date | string | null;
  updated_by: string | null;
};

export type StorageSettingsResponse = {
  success: true;
  storageProvider: StorageProvider;
  s3Bucket: string;
  s3Region: string;
  s3BasePath: string;
  s3PublicBaseUrl: string;
  source: StorageSettingsSource;
  updatedAt: string | null;
};

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_PATTERN = /^[a-z]{2}(?:-gov)?-[a-z]+-\d+$/;
const BASE_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;

@Injectable()
export class StorageSettingsService implements OnModuleInit {
  constructor(@Inject(DashboardDatabase) private readonly database: DashboardDatabase) {}

  async onModuleInit(): Promise<void> {
    const db = await this.database.getConnection();
    await ensureStorageSettingsSchema(db);
  }

  async getSettings(): Promise<StorageSettingsResponse> {
    const db = await this.database.getConnection();
    await ensureStorageSettingsSchema(db);
    const [row] = await db.query<StorageSettingsRow[]>(
      `SELECT storage_provider, s3_bucket, s3_region, s3_base_path, s3_public_base_url,
              updated_at, updated_by::text AS updated_by
         FROM public.platform_storage_settings
        WHERE id = 1
        LIMIT 1`,
    );
    return this.present(row);
  }

  async updateSettings(
    dto: UpdateStorageSettingsDto,
    updatedBy?: string,
  ): Promise<StorageSettingsResponse> {
    const next = this.validate(dto);
    const db = await this.database.getConnection();
    await ensureStorageSettingsSchema(db);
    const actor = this.uuidOrNull(updatedBy);
    await db.query(
      `INSERT INTO public.platform_storage_settings (
          id, storage_provider, s3_bucket, s3_region, s3_base_path, s3_public_base_url, updated_at, updated_by
        ) VALUES (1, $1, $2, $3, $4, $5, now(), $6::uuid)
        ON CONFLICT (id) DO UPDATE SET
          storage_provider = EXCLUDED.storage_provider,
          s3_bucket = EXCLUDED.s3_bucket,
          s3_region = EXCLUDED.s3_region,
          s3_base_path = EXCLUDED.s3_base_path,
          s3_public_base_url = EXCLUDED.s3_public_base_url,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by`,
      [
        next.storageProvider,
        next.s3Bucket || null,
        next.s3Region,
        next.s3BasePath || null,
        next.configuredPublicBaseUrl || null,
        actor,
      ],
    );
    return this.getSettings();
  }

  private present(row: StorageSettingsRow | undefined): StorageSettingsResponse {
    const dbConfigured = Boolean(row?.updated_at);
    const envProvider = this.envProvider();
    const envBucket = this.envText('S3_BUCKET');
    const envRegion = this.envText('S3_REGION');
    const envBasePath = this.envText('S3_BASE_PATH');
    const envPublicUrl = this.envText('S3_PUBLIC_URL');
    const envConfigured = Boolean(envProvider || envBucket || envRegion || envBasePath || envPublicUrl);

    const storageProvider = dbConfigured
      ? this.asProvider(row?.storage_provider)
      : envProvider || 'local';
    const s3Bucket = dbConfigured
      ? this.text(row?.s3_bucket)
      : envBucket;
    const s3Region = resolveS3Region(
      dbConfigured ? row?.s3_region : envRegion || row?.s3_region,
    );
    const s3BasePath = normalizeBasePath(
      dbConfigured ? row?.s3_base_path : envBasePath,
    );
    const configuredPublicBaseUrl = dbConfigured
      ? this.text(row?.s3_public_base_url)
      : envPublicUrl;
    const source: StorageSettingsSource = dbConfigured
      ? 'database'
      : envConfigured
        ? 'environment'
        : 'default';

    return {
      success: true,
      storageProvider,
      s3Bucket,
      s3Region,
      s3BasePath,
      s3PublicBaseUrl: resolveS3PublicBaseUrl(s3Bucket, s3Region, configuredPublicBaseUrl),
      source,
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  }

  private validate(dto: UpdateStorageSettingsDto): {
    storageProvider: StorageProvider;
    s3Bucket: string;
    s3Region: string;
    s3BasePath: string;
    configuredPublicBaseUrl: string;
  } {
    const storageProvider = this.asProvider(dto.storageProvider);
    const s3Bucket = this.text(dto.s3Bucket).toLowerCase();
    const s3Region = resolveS3Region(dto.s3Region);
    const s3BasePath = normalizeBasePath(dto.s3BasePath);
    const configuredPublicBaseUrl = this.text(dto.s3PublicBaseUrl).replace(/\/+$/, '');

    if (s3Bucket && !BUCKET_PATTERN.test(s3Bucket)) {
      throw new BadRequestException(
        's3Bucket must be a valid S3 bucket name: 3-63 lowercase letters, numbers, dots, or hyphens',
      );
    }
    if (s3Bucket.includes('..') || s3Bucket.includes('.-') || s3Bucket.includes('-.')) {
      throw new BadRequestException('s3Bucket must be a valid S3 bucket name');
    }
    if (!REGION_PATTERN.test(s3Region)) {
      throw new BadRequestException('s3Region must be a valid AWS region such as us-east-1');
    }
    if (s3BasePath) {
      if (s3BasePath.includes('..') || s3BasePath.includes('//') || !BASE_PATH_PATTERN.test(s3BasePath)) {
        throw new BadRequestException(
          's3BasePath may contain letters, numbers, dots, underscores, hyphens, and single slashes',
        );
      }
    }
    if (configuredPublicBaseUrl) {
      this.assertPublicBaseUrl(configuredPublicBaseUrl);
    }
    if (storageProvider === 's3' && !s3Bucket) {
      throw new BadRequestException('s3Bucket is required when storageProvider is s3');
    }

    return {
      storageProvider,
      s3Bucket,
      s3Region: s3Region || DEFAULT_S3_REGION,
      s3BasePath,
      configuredPublicBaseUrl,
    };
  }

  private assertPublicBaseUrl(value: string): void {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new BadRequestException('s3PublicBaseUrl must be an HTTPS URL');
    }
    const localHttp = parsed.protocol === 'http:'
      && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol !== 'https:' && !localHttp) {
      throw new BadRequestException('s3PublicBaseUrl must be an HTTPS URL');
    }
    if (parsed.username || parsed.password) {
      throw new BadRequestException('s3PublicBaseUrl must not include credentials');
    }
  }

  private asProvider(value: unknown): StorageProvider {
    const provider = String(value ?? '').trim().toLowerCase();
    if (provider === 's3' || provider === 'local') return provider;
    return 'local';
  }

  private envProvider(): StorageProvider | '' {
    const provider = this.envText('STORAGE_PROVIDER').toLowerCase();
    return STORAGE_PROVIDERS.includes(provider as StorageProvider)
      ? (provider as StorageProvider)
      : '';
  }

  private envText(name: string): string {
    return String(process.env[name] ?? '').trim();
  }

  private text(value: unknown): string {
    return String(value ?? '').trim();
  }

  private uuidOrNull(value: string | undefined): string | null {
    const text = String(value ?? '').trim();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)
      ? text
      : null;
  }
}

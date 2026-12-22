import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { postgresConnectionOptions } from '@pinaka-delivery-hub/database';
import {
  STORAGE_CONFIG_CACHE_MS,
  normalizeBasePath,
  resolveS3PublicBaseUrl,
  resolveS3Region,
  type ResolvedStorageConfig,
  type StorageProvider,
  type StorageSettingsSource,
} from './storage-config.constants';

type StorageSettingsRow = {
  storage_provider: string | null;
  s3_bucket: string | null;
  s3_region: string | null;
  s3_base_path: string | null;
  s3_public_base_url: string | null;
  updated_at: Date | string | null;
};

@Injectable()
export class StorageConfigService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageConfigService.name);
  private readonly dataSource = new DataSource({
    ...postgresConnectionOptions([]),
    synchronize: false,
  });
  private cache?: { expiresAt: number; value: ResolvedStorageConfig };
  private initialization?: Promise<DataSource>;

  async onModuleInit(): Promise<void> {
    try {
      await this.getConfig();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Storage config deferred: ${message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.dataSource.isInitialized) await this.dataSource.destroy();
  }

  async getConfig(): Promise<ResolvedStorageConfig> {
    if (this.cache && this.cache.expiresAt > Date.now()) return this.cache.value;
    const value = await this.loadConfig();
    this.cache = { expiresAt: Date.now() + STORAGE_CONFIG_CACHE_MS, value };
    return value;
  }

  clearCache(): void {
    this.cache = undefined;
  }

  private async loadConfig(): Promise<ResolvedStorageConfig> {
    const row = await this.readDatabaseRow();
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
    const s3Bucket = dbConfigured ? this.text(row?.s3_bucket) : envBucket;
    const s3Region = resolveS3Region(dbConfigured ? row?.s3_region : envRegion || row?.s3_region);
    const s3BasePath = normalizeBasePath(dbConfigured ? row?.s3_base_path : envBasePath);
    const configuredPublicBaseUrl = dbConfigured
      ? this.text(row?.s3_public_base_url)
      : envPublicUrl;
    const source: StorageSettingsSource = dbConfigured
      ? 'database'
      : envConfigured
        ? 'environment'
        : 'default';

    if (storageProvider === 's3' && !s3Bucket) {
      this.logger.warn('storageProvider is s3 but s3Bucket is empty; using local disk');
      return {
        storageProvider: 'local',
        s3Bucket,
        s3Region,
        s3BasePath,
        s3PublicBaseUrl: '',
        source,
      };
    }

    return {
      storageProvider,
      s3Bucket,
      s3Region,
      s3BasePath,
      s3PublicBaseUrl: resolveS3PublicBaseUrl(s3Bucket, s3Region, configuredPublicBaseUrl),
      source,
    };
  }

  private async readDatabaseRow(): Promise<StorageSettingsRow | undefined> {
    try {
      const db = await this.getConnection();
      await this.ensureSchema(db);
      const [row] = await db.query<StorageSettingsRow[]>(
        `SELECT storage_provider, s3_bucket, s3_region, s3_base_path, s3_public_base_url, updated_at
           FROM public.platform_storage_settings
          WHERE id = 1
          LIMIT 1`,
      );
      return row;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Storage settings database read failed: ${message}`);
      return undefined;
    }
  }

  private async ensureSchema(db: DataSource): Promise<void> {
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.platform_storage_settings (
        id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        storage_provider varchar(16) NOT NULL DEFAULT 'local'
          CHECK (storage_provider IN ('local', 's3')),
        s3_bucket varchar(255),
        s3_region varchar(64) NOT NULL DEFAULT 'us-east-1',
        s3_base_path varchar(512),
        s3_public_base_url varchar(2048),
        updated_at timestamptz,
        updated_by uuid
      )
    `);
    await db.query(`
      INSERT INTO public.platform_storage_settings (id, storage_provider, s3_region)
      VALUES (1, 'local', 'us-east-1')
      ON CONFLICT (id) DO NOTHING
    `);
  }

  private async getConnection(): Promise<DataSource> {
    if (this.dataSource.isInitialized) return this.dataSource;
    if (!this.initialization) {
      this.initialization = this.dataSource.initialize().catch((error) => {
        this.initialization = undefined;
        throw error;
      });
    }
    return this.initialization;
  }

  private asProvider(value: unknown): StorageProvider {
    return String(value ?? '').trim().toLowerCase() === 's3' ? 's3' : 'local';
  }

  private envProvider(): StorageProvider | '' {
    const provider = this.envText('STORAGE_PROVIDER').toLowerCase();
    return provider === 's3' || provider === 'local' ? provider : '';
  }

  private envText(name: string): string {
    return String(process.env[name] ?? '').trim();
  }

  private text(value: unknown): string {
    return String(value ?? '').trim();
  }
}

import type { DataSource } from 'typeorm';

/** Creates the singleton Admin Portal storage settings table. */
export async function ensureStorageSettingsSchema(db: DataSource): Promise<void> {
  await db.transaction(async (manager) => {
    await manager.query('SELECT pg_advisory_xact_lock(724621, 90)');
    await manager.query(`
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
    await manager.query(`
      INSERT INTO public.platform_storage_settings (id, storage_provider, s3_region)
      VALUES (1, 'local', 'us-east-1')
      ON CONFLICT (id) DO NOTHING
    `);
  });
}

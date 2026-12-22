-- Platform-wide image/file storage settings for the Admin Portal.
-- Safe to run more than once. Admin API startup applies the same changes.
-- AWS access keys are never stored here. Production uses the ECS task role.

BEGIN;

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
);

INSERT INTO public.platform_storage_settings (id, storage_provider, s3_region)
VALUES (1, 'local', 'us-east-1')
ON CONFLICT (id) DO NOTHING;

-- Employee profile URLs will store full S3/CloudFront HTTPS addresses.
ALTER TABLE IF EXISTS public.employees
  ALTER COLUMN profile_image_url TYPE varchar(2048);

COMMIT;

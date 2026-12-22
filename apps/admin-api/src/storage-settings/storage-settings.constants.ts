export const DEFAULT_S3_REGION = 'us-east-1';

export const STORAGE_PROVIDERS = ['local', 's3'] as const;
export type StorageProvider = (typeof STORAGE_PROVIDERS)[number];

export const STORAGE_SETTINGS_SOURCES = ['database', 'environment', 'default'] as const;
export type StorageSettingsSource = (typeof STORAGE_SETTINGS_SOURCES)[number];

/** Request keys that must never be accepted or persisted. */
export const FORBIDDEN_STORAGE_CREDENTIAL_KEYS = [
  'awsAccessKeyId',
  'awsSecretAccessKey',
  'awsSessionToken',
  'accessKeyId',
  'secretAccessKey',
  'sessionToken',
  'accessKey',
  'secretKey',
  'credentials',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const;

export function normalizeBasePath(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

export function resolveS3Region(value: string | null | undefined): string {
  const region = String(value ?? '').trim();
  return region || DEFAULT_S3_REGION;
}

/**
 * Public object origin used when building HTTPS file URLs.
 * Empty configured values fall back to the virtual-hosted S3 URL.
 */
export function resolveS3PublicBaseUrl(
  bucket: string | null | undefined,
  region: string | null | undefined,
  configuredUrl: string | null | undefined,
): string {
  const configured = String(configuredUrl ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const normalizedBucket = String(bucket ?? '').trim();
  if (!normalizedBucket) return '';
  return `https://${normalizedBucket}.s3.${resolveS3Region(region)}.amazonaws.com`;
}

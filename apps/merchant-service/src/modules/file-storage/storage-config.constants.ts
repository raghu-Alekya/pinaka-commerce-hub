export const DEFAULT_S3_REGION = 'us-east-1';
export const STORAGE_CONFIG_CACHE_MS = 30_000;
export const S3_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export type StorageProvider = 'local' | 's3';
export type StorageSettingsSource = 'database' | 'environment' | 'default';

export type ResolvedStorageConfig = {
  storageProvider: StorageProvider;
  s3Bucket: string;
  s3Region: string;
  s3BasePath: string;
  s3PublicBaseUrl: string;
  source: StorageSettingsSource;
};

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

export function contentTypeForFilename(filename: string, fallback = 'application/octet-stream'): string {
  const extension = filename.toLowerCase().match(/\.[a-z0-9]{1,10}$/)?.[0] ?? '';
  switch (extension) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.avif': return 'image/avif';
    case '.svg': return 'image/svg+xml';
    case '.mp4':
    case '.m4v': return 'video/mp4';
    case '.mov': return 'video/quicktime';
    case '.webm': return 'video/webm';
    case '.ogv': return 'video/ogg';
    case '.mp3': return 'audio/mpeg';
    case '.m4a': return 'audio/mp4';
    case '.wav': return 'audio/wav';
    case '.ogg': return 'audio/ogg';
    case '.pdf': return 'application/pdf';
    case '.txt': return 'text/plain';
    case '.csv': return 'text/csv';
    case '.doc': return 'application/msword';
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.xls': return 'application/vnd.ms-excel';
    case '.xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.ppt': return 'application/vnd.ms-powerpoint';
    case '.pptx': return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    default: return fallback;
  }
}

import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { STORAGE_PROVIDERS, type StorageProvider } from './storage-settings.constants';

const trimToUndefined = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text === '' ? undefined : text;
};

export class UpdateStorageSettingsDto {
  @IsIn(STORAGE_PROVIDERS)
  storageProvider!: StorageProvider;

  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(255)
  s3Bucket?: string;

  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(64)
  s3Region?: string;

  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(512)
  s3BasePath?: string;

  @IsOptional()
  @Transform(trimToUndefined)
  @IsString()
  @MaxLength(2048)
  s3PublicBaseUrl?: string;
}

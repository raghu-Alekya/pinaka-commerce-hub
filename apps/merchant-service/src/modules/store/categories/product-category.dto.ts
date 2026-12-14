import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsUUID,
  IsObject,
  MaxLength,
  Matches,
  Allow,
} from 'class-validator';
import { AuditInputDto } from '../../../audit.dto';

export class CreateProductCategoryDto extends AuditInputDto {
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  categoryName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsUUID()
  parentCategoryId?: string | null;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @Allow()
  taxClass?: Record<string, any> | null;

  @IsOptional()
  @Allow()
  taxPercent?: string | number | null;

  @IsOptional()
  @IsObject()
  categoryImage?: Record<string, any> | null;
}

export class UpdateProductCategoryDto extends AuditInputDto {
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  categoryName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsUUID()
  parentCategoryId?: string | null;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @Allow()
  taxClass?: Record<string, any> | null;

  @IsOptional()
  @Allow()
  taxPercent?: string | number | null;

  @IsOptional()
  @Allow()
  categoryImage?: Record<string, any> | null;
}

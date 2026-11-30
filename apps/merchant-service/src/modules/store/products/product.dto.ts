
import { Transform, Type } from 'class-transformer';
import {
  Allow,
  IsArray,
  IsEnum,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { AuditInputDto } from '../../../audit.dto';
import { RecordStatus } from '../../../entities/commerce-enums';

export class CreateProductDto extends AuditInputDto {
  @IsIn(['simple', 'variable'])
  productType!: string;

  @IsString()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Matches(/\S/)
  @MaxLength(255)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsEnum(RecordStatus)
  status?: RecordStatus;

  @IsOptional()
  @Allow()
  brand?: Record<string, any> | null;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  categories?: Record<string, any>[];

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @Allow()
  productImage?: any;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  tags?: Record<string, any>[];

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  regularPrice?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  salePrice?: number;

  // Simple product inventory
  @IsOptional()
  @IsObject()
  inventory?: Record<string, any>;

  // Tax configuration
  @IsOptional()
  @IsObject()
  tax?: Record<string, any>;

  // Variable product attributes
  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  attributes?: Record<string, any>[];

  // Generated product variations
  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  variations?: Record<string, any>[];
}

export class UpdateProductDto extends AuditInputDto {
  @IsOptional()
  @IsIn(['simple', 'variable'])
  productType?: string;

  @IsOptional()
  @IsString()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Matches(/\S/)
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsEnum(RecordStatus)
  status?: RecordStatus;

  @IsOptional()
  @Allow()
  brand?: Record<string, any> | null;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  categories?: Record<string, any>[];

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @Allow()
  productImage?: any;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  tags?: Record<string, any>[];

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  regularPrice?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  salePrice?: number;

  @IsOptional()
  @IsObject()
  inventory?: Record<string, any>;

  @IsOptional()
  @IsObject()
  tax?: Record<string, any>;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  attributes?: Record<string, any>[];

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  variations?: Record<string, any>[];
}

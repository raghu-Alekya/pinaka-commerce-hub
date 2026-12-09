import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsNumberString, IsObject, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

export class CouponInputDto {
  @IsUUID() merchantId!: string;
  @IsUUID() storeId!: string;
  @IsString() @IsNotEmpty() @MaxLength(255) code!: string;
  @IsNumberString() amount!: string;
  @IsIn(['percent', 'fixed_cart', 'fixed_product']) discountType!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() dateExpires?: string | null;
  @IsOptional() @IsBoolean() individualUse?: boolean;
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) productIds?: string[];
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) excludedProductIds?: string[];
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) usageLimit?: number | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) usageLimitPerUser?: number | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) limitUsageToXItems?: number | null;
  @IsOptional() @IsBoolean() freeShipping?: boolean;
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) productCategories?: string[];
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) excludedProductCategories?: string[];
  @IsOptional() @IsBoolean() excludeSaleItems?: boolean;
  @IsOptional() @IsNumberString() minimumAmount?: string;
  @IsOptional() @IsNumberString() maximumAmount?: string;
  @IsOptional() @IsArray() emailRestrictions?: string[];
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) requiredProductIds?: string[];
  @IsOptional() @IsBoolean() generateCoupon?: boolean;
  @IsOptional() @IsIn(['daily', 'weekly', 'monthly', 'yearly']) generateType?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) generateLimit?: number;
  @IsOptional() @IsArray() @IsObject({ each: true }) meta_data?: Record<string, unknown>[];
}

export class CouponSyncDto {
  @IsUUID() storeId!: string;
  @IsOptional() @IsUUID() merchantId?: string;
}

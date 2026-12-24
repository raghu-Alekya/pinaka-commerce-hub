import { Transform, Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsNumberString, IsObject, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

const fromSnake = (snake: string, camel: string) => Transform(({ obj, value }) => obj?.[snake] ?? value ?? obj?.[camel], { toClassOnly: true });

export class CouponInputDto {
  @fromSnake('merchant_id', 'merchantId') @IsUUID() merchantId!: string;
  @fromSnake('store_id', 'storeId') @IsUUID() storeId!: string;
  @IsString() @IsNotEmpty() @MaxLength(255) code!: string;
  @IsNumberString() amount!: string;
  @fromSnake('discount_type', 'discountType') @IsIn(['percent', 'fixed_cart', 'fixed_product']) discountType!: string;
  @IsOptional() @IsString() description?: string;
  @fromSnake('date_expires', 'dateExpires') @IsOptional() @IsString() dateExpires?: string | null;
  @fromSnake('individual_use', 'individualUse') @IsOptional() @IsBoolean() individualUse?: boolean;
  @fromSnake('product_ids', 'productIds') @IsOptional() @IsArray() @IsUUID('all', { each: true }) productIds?: string[];
  @fromSnake('excluded_product_ids', 'excludedProductIds') @IsOptional() @IsArray() @IsUUID('all', { each: true }) excludedProductIds?: string[];
  @fromSnake('usage_limit', 'usageLimit') @IsOptional() @Type(() => Number) @IsInt() @Min(0) usageLimit?: number | null;
  @fromSnake('usage_limit_per_user', 'usageLimitPerUser') @IsOptional() @Type(() => Number) @IsInt() @Min(0) usageLimitPerUser?: number | null;
  @fromSnake('limit_usage_to_x_items', 'limitUsageToXItems') @IsOptional() @Type(() => Number) @IsInt() @Min(0) limitUsageToXItems?: number | null;
  @fromSnake('free_shipping', 'freeShipping') @IsOptional() @IsBoolean() freeShipping?: boolean;
  @fromSnake('product_categories', 'productCategories') @IsOptional() @IsArray() @IsUUID('all', { each: true }) productCategories?: string[];
  @fromSnake('excluded_product_categories', 'excludedProductCategories') @IsOptional() @IsArray() @IsUUID('all', { each: true }) excludedProductCategories?: string[];
  @fromSnake('exclude_sale_items', 'excludeSaleItems') @IsOptional() @IsBoolean() excludeSaleItems?: boolean;
  @fromSnake('minimum_amount', 'minimumAmount') @IsOptional() @IsNumberString() minimumAmount?: string;
  @fromSnake('maximum_amount', 'maximumAmount') @IsOptional() @IsNumberString() maximumAmount?: string;
  @fromSnake('email_restrictions', 'emailRestrictions') @IsOptional() @IsArray() emailRestrictions?: string[];
  @fromSnake('required_product_ids', 'requiredProductIds') @IsOptional() @IsArray() @IsUUID('all', { each: true }) requiredProductIds?: string[];
  @fromSnake('generate_coupon', 'generateCoupon') @IsOptional() @IsBoolean() generateCoupon?: boolean;
  @fromSnake('generate_type', 'generateType') @IsOptional() @IsIn(['daily', 'weekly', 'monthly', 'yearly']) generateType?: string | null;
  @fromSnake('generate_limit', 'generateLimit') @IsOptional() @Type(() => Number) @IsInt() @Min(1) generateLimit?: number | null;
  @IsOptional() @IsBoolean() is_issued?: boolean;
  @IsOptional() @IsIn(['daily', 'weekly', 'monthly', 'yearly']) coupon_generate_type?: string | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) issuing_coupon_usage_limit?: number | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) coupon_usage_limit?: number | null;
  @IsOptional() @IsArray() @IsObject({ each: true }) meta_data?: Record<string, unknown>[];
}

export class CouponSyncDto {
  @fromSnake('store_id', 'storeId') @IsUUID() storeId!: string;
  @fromSnake('merchant_id', 'merchantId') @IsOptional() @IsUUID() merchantId?: string;
}


import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  ArrayMaxSize,
  IsIn,
  IsBoolean,
  IsInt,
  IsNumber,
  Min,
  IsDateString,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
  ValidateIf,
  IsUUID,
} from 'class-validator';

export class CreateProductVariationDto {
  @IsOptional() @IsBoolean()
  useParentSku?: boolean;

  @IsOptional() @IsBoolean()
  useParentImage?: boolean;

  @IsOptional() @IsIn(['taxable', 'shipping', 'none'])
  tax_status?: string;

  @IsOptional() @IsString()
  tax_class?: string;

  @IsOptional() @IsBoolean()
  useParentTax?: boolean;

  @IsOptional() @IsString()
  description?: string;

  @IsOptional() @IsString() @MaxLength(100)
  sku?: string;

  @IsOptional() @IsString() @Matches(/^(?:[0-9]{1,10}(?:\.[0-9]{1,2})?)?$/)
  regular_price?: string;

  @IsOptional() @IsString() @Matches(/^(?:[0-9]{1,10}(?:\.[0-9]{1,2})?)?$/)
  sale_price?: string;

  @IsOptional() @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @IsOptional() @IsBoolean()
  manage_stock?: boolean;

  @IsOptional() @IsInt()
  stock_quantity?: number | null;

  @IsOptional() @IsIn(['instock', 'outofstock', 'onbackorder'])
  stock_status?: string;

  @IsOptional() @IsIn(['no', 'notify', 'yes'])
  backorders?: string;

  @IsOptional() @IsString()
  weight?: string;

  @IsOptional() @IsObject()
  dimensions?: { length?: string; width?: string; height?: string };

  @IsOptional() @IsObject()
  image?: Record<string, unknown>;

  @IsOptional() @IsArray() @IsObject({ each: true })
  attributes?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  meta_data?: Record<string, unknown>[];
}

class ProductFieldsDto {
  @IsOptional() @IsIn(['Yes', 'No'])
  is_variant?: 'Yes' | 'No';

  @IsOptional() @IsIn(['Yes', 'No'])
  is_combo?: 'Yes' | 'No';

  @IsOptional() @IsIn(['Yes', 'No'])
  in_stock?: 'Yes' | 'No';

  @IsOptional() @IsBoolean()
  is_veg?: boolean | null;

  @IsOptional() @IsInt() @Min(0)
  low_stock_amount?: number | null;

  @IsOptional() @IsString()
  customs_commodity_code?: string | null;

  @IsOptional() @IsString()
  customs_country_of_origin?: string | null;

  @IsOptional() @IsString()
  customs_description?: string | null;

  @IsOptional() @IsIn(['simple', 'grouped', 'external', 'variable'])
  type?: string;

  @IsOptional() @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @IsOptional() @IsIn(['visible', 'catalog', 'search', 'hidden'])
  catalog_visibility?: string;

  @IsOptional() @IsIn(['taxable', 'shipping', 'none'])
  tax_status?: string;

  @IsOptional() @IsIn(['instock', 'outofstock', 'onbackorder'])
  stock_status?: string;

  @IsOptional() @IsIn(['no', 'notify', 'yes'])
  backorders?: string;

  @IsOptional() @IsBoolean()
  featured?: boolean;

  @IsOptional() @IsBoolean()
  virtual?: boolean;

  @IsOptional() @IsBoolean()
  downloadable?: boolean;

  @IsOptional() @IsBoolean()
  manage_stock?: boolean;

  @IsOptional() @IsBoolean()
  sold_individually?: boolean;

  @IsOptional() @IsBoolean()
  reviews_allowed?: boolean;

  @IsOptional() @IsString()
  description?: string;

  @IsOptional() @IsString()
  short_description?: string;

  @IsOptional() @IsString()
  global_unique_id?: string;

  @IsOptional() @IsString()
  external_url?: string;

  @IsOptional() @IsString()
  button_text?: string;

  @IsOptional() @IsString()
  tax_class?: string;

  @IsOptional() @IsString()
  weight?: string;

  @IsOptional() @IsString()
  shipping_class?: string;

  @IsOptional() @IsString()
  purchase_note?: string;

  @IsOptional() @IsString()
  post_password?: string;

  @IsOptional() @IsString() @MaxLength(100)
  sku?: string;

  @IsOptional() @IsString() @MaxLength(255)
  slug?: string;

  @IsOptional() @IsString() @Matches(/^(?:[0-9]{1,10}(?:\.[0-9]{1,2})?)?$/)
  regular_price?: string;

  @IsOptional() @IsString() @Matches(/^(?:[0-9]{1,10}(?:\.[0-9]{1,2})?)?$/)
  sale_price?: string;

  @IsOptional() @IsDateString()
  date_on_sale_from?: string | null;

  @IsOptional() @IsDateString()
  date_on_sale_to?: string | null;

  @IsOptional() @IsDateString()
  date_on_sale_from_gmt?: string | null;

  @IsOptional() @IsDateString()
  date_on_sale_to_gmt?: string | null;

  @IsOptional() @IsInt()
  download_limit?: number;

  @IsOptional() @IsInt()
  download_expiry?: number;

  @IsOptional() @IsInt()
  stock_quantity?: number | null;

  @IsOptional() @IsInt()
  shipping_class_id?: number;

  @IsOptional() @IsInt()
  menu_order?: number;

  @IsOptional() @IsInt()
  parent_id?: number;

  @IsOptional() @IsArray() @IsObject({ each: true })
  downloads?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  categories?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  tags?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  brands?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  images?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  attributes?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  default_attributes?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsObject({ each: true })
  meta_data?: Record<string, unknown>[];

  @IsOptional() @IsArray() @IsInt({ each: true })
  upsell_ids?: number[];

  @IsOptional() @IsArray() @IsInt({ each: true })
  cross_sell_ids?: number[];

  @IsOptional() @IsArray() @IsInt({ each: true })
  grouped_products?: number[];

  @IsOptional() @IsObject()
  dimensions?: { length?: string; width?: string; height?: string };
}

export class CreateProductDto extends ProductFieldsDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  name!: string;

  @IsOptional() @IsArray() @IsObject({ each: true })
  @ValidateNested({ each: true }) @Type(() => CreateProductVariationDto)
  variations?: CreateProductVariationDto[];
}

export class UpdateProductVariationDto extends CreateProductVariationDto {
  @IsOptional() @IsUUID()
  id?: string;
}

export class UpdateProductDto extends ProductFieldsDto {
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  name?: string;

  @IsOptional() @IsArray() @IsObject({ each: true })
  @ValidateNested({ each: true }) @Type(() => UpdateProductVariationDto)
  variations?: UpdateProductVariationDto[];
}

export class BulkUpdateProductsDto {
  @IsArray() @ArrayMaxSize(500) @IsUUID(undefined, { each: true })
  productIds!: string[];

  @IsOptional() @IsIn(['increase-amount', 'increase-percent', 'decrease-amount', 'decrease-percent'])
  priceAction?: string;
  @IsOptional() @IsNumber() @Min(0)
  priceAmount?: number;
  @IsOptional() @IsString() @Matches(/^(?:[0-9]{1,10}(?:\.[0-9]{1,2})?)?$/)
  salePrice?: string;
  @IsOptional() @IsIn(['increase', 'decrease'])
  quantityAction?: string;
  @IsOptional() @IsInt() @Min(0)
  quantityAmount?: number;
  @IsOptional() @IsArray() @IsUUID(undefined, { each: true })
  categoryIds?: string[];
  @IsOptional() @IsArray() @IsUUID(undefined, { each: true })
  tagIds?: string[];
  @IsOptional() @IsString()
  brand?: string;
  @IsOptional() @IsIn(['taxable', 'shipping', 'none'])
  taxStatus?: string;
  @IsOptional() @IsString()
  taxClass?: string;
  @IsOptional() @IsBoolean()
  inStock?: boolean;
  @IsOptional() @IsBoolean()
  manageStock?: boolean;
}

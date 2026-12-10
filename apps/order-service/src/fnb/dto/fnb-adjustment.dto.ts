import { Transform, Type } from 'class-transformer';
import { Allow, IsArray, IsInt, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';

function asText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text || undefined;
}

export class FnbOrderIdRevisionDto {
  @Transform(({ value }) => asText(value))
  @IsString()
  @IsNotEmpty()
  order_id!: string;

  @Type(() => Number)
  @IsInt({ message: 'revision is required' })
  @Min(1, { message: 'revision is required' })
  revision!: number;
}

export class UpdateFnbServiceChargeDto extends FnbOrderIdRevisionDto {
  @Allow()
  service_charge_percentage?: unknown;
}

export class AddFnbDiscountDto extends FnbOrderIdRevisionDto {
  @IsOptional()
  @Allow()
  amount?: unknown;

  @IsOptional()
  @Allow()
  type?: unknown;

  @IsOptional()
  @Allow()
  value?: unknown;

  @IsOptional()
  @Allow()
  is_nc?: unknown;

  @IsOptional()
  @Allow()
  reason?: unknown;
}

export class RemoveFnbDiscountDto extends FnbOrderIdRevisionDto {
  @IsOptional()
  @Allow()
  is_nc?: unknown;
}

export class AddFnbTipDto extends FnbOrderIdRevisionDto {
  @Allow()
  amount?: unknown;
}

export class ApplyFnbCouponDto {
  @Type(() => Number)
  @IsInt({ message: 'revision is required' })
  @Min(1, { message: 'revision is required' })
  revision!: number;

  @IsArray()
  coupon_lines!: unknown[];
}

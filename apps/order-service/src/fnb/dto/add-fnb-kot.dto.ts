import { Transform, Type } from 'class-transformer';
import { IsArray, IsInt, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const text = String(value).trim();
  return text || null;
}

export class AddFnbKotDto {
  @IsOptional()
  @IsString()
  flag_type?: string;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  parent_order_id?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  restaurant_id?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  zone_id?: string | null;

  @Transform(({ value }) => optionalText(value))
  @IsString()
  @IsNotEmpty()
  captain_id!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  revision?: number;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  kot_id?: string | null;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  note?: string | null;

  @IsArray()
  line_items!: unknown[];
}
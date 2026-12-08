import { Transform } from 'class-transformer';
import { IsArray, IsInt, IsOptional, IsString, Min } from 'class-validator';

function optionalText(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  return text || null;
}

export class CreateFnbOrderDto {
  @IsOptional()
  @IsString()
  flag_type?: string;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  table_id?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  table_name?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  zone_id?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  zone_name?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  restaurant_id?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  restaurant_name?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  guest_count?: number;

  @IsOptional()
  @IsArray()
  guest_details?: unknown[];

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  reservation_id?: string | null;

  @IsOptional()
  @IsString()
  order_datetime?: string;

  @IsOptional()
  @IsString()
  created_via?: string;
}
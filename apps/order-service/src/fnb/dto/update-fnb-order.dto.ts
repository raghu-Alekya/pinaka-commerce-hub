import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Min } from 'class-validator';

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const text = String(value).trim();
  return text || null;
}

export class UpdateFnbOrderDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  revision!: number;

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
  @Type(() => Number)
  @IsInt()
  @Min(1)
  guest_count?: number | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  captain_id?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  customer_name?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  customer_note?: string | null;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  reservation_id?: string | null;
}
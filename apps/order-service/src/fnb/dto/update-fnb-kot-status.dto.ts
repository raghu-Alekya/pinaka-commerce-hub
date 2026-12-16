import { Transform, Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const text = String(value).trim();
  return text || null;
}

export class UpdateFnbKotStatusDto {
  @IsOptional()
  @IsString()
  flag_type?: string;

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  created_via?: string | null;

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

  @IsOptional()
  @Transform(({ value }) => optionalText(value))
  @IsString()
  captain_id?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  revision?: number;

  @Transform(({ value }) => optionalText(value))
  @IsString()
  @IsNotEmpty()
  status!: string;
}

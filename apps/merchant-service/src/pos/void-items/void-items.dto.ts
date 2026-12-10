import { Type } from 'class-transformer';
import { IsNotEmpty, IsNumber, IsOptional, IsString, Min } from 'class-validator';

export class CreateVoidItemsEventDto {
  @IsNotEmpty() @IsString() offline_orderid!: string;
  @IsNotEmpty() @IsString() shift_id!: string;
  @IsNotEmpty() @IsString() item_id!: string;
  @Type(() => Number) @IsNumber() @Min(0) item_qty!: number;
  @Type(() => Number) @IsNumber() @Min(0) item_total!: number;
  @IsNotEmpty() @IsString() timestamp!: string;
  @IsOptional() @IsString() deleted_by?: string;
}

import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject,
  NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, ValidationPipe,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsNumber, IsString, IsUUID, Matches, MaxLength, Min, ValidateIf } from 'class-validator';
import { Raw } from 'typeorm';
import type { EntityManager, FindOptionsWhere } from 'typeorm';
import { StoreTableEntity, StoreTableStatus } from '../../entities/store-table.entity';
import { StoreZoneEntity } from '../../entities/store-zone.entity';
import { MerchantRepository } from '../merchant/merchant.repository';
import { relationshipUserId } from '../shared/relationships.controller';
import { RequireAuth } from '../shared/session-auth.guard';
import { requireRestaurantStore, storeLayoutScope, StoreLayoutRequest } from './store-layout-access';

class TableScopeDto {
  @IsUUID()
  merchant_id!: string;

  @IsUUID()
  store_id!: string;

  @IsUUID()
  zone_id!: string;
}

class TableTargetDto extends TableScopeDto {
  @IsUUID()
  table_id!: string;
}

class TableLayoutDto extends TableScopeDto {
  @ValidateIf((_, value) => value !== undefined) @IsNumber()
  pos_x?: number;

  @ValidateIf((_, value) => value !== undefined) @IsNumber()
  pos_y?: number;

  @ValidateIf((_, value) => value !== undefined) @IsNumber()
  rotation?: number;
}

class CreateStoreTableDto extends TableLayoutDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Matches(/\S/) @MaxLength(255)
  table_name!: string;

  @IsNumber() @Min(0)
  capacity!: number;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Matches(/\S/) @MaxLength(32)
  shape!: string;

  @ValidateIf((_, value) => value !== undefined) @IsIn([StoreTableStatus.AVAILABLE])
  status?: StoreTableStatus.AVAILABLE;
}

class UpdateStoreTableDto extends TableLayoutDto {
  @IsUUID()
  table_id!: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ValidateIf((_, value) => value !== undefined) @IsString() @Matches(/\S/) @MaxLength(255)
  table_name?: string;

  @ValidateIf((_, value) => value !== undefined) @IsNumber() @Min(0)
  capacity?: number;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ValidateIf((_, value) => value !== undefined) @IsString() @Matches(/\S/) @MaxLength(32)
  shape?: string;

  @ValidateIf((_, value) => value !== undefined) @IsIn(Object.values(StoreTableStatus).filter(status => status !== StoreTableStatus.INACTIVE))
  status?: StoreTableStatus;
}

type TableFilters = { uuid?: string; merchantId?: string; storeId?: string; zoneId?: string };

@Controller(['api/v1/tables', 'connector/api/v1/tables', 'tables'])
@RequireAuth()
export class StoreTableController {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}

  @Post('create-table')
  async create(
    @Body(new ValidationPipe({ expectedType: CreateStoreTableDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: CreateStoreTableDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const actor = relationshipUserId(request);
    const scope = this.bodyScope(request, body);
    const table = await this.merchants.getDataSource().transaction(async manager => {
      await this.requireZone(manager, scope);
      await this.assertTableNameAvailable(manager, scope.storeId, body.table_name);
      const tables = manager.getRepository(StoreTableEntity);
      return tables.save(tables.create({
        merchantId: scope.merchantId,
        storeId: scope.storeId,
        zoneId: body.zone_id,
        tableName: body.table_name,
        capacity: body.capacity,
        shape: body.shape,
        posX: body.pos_x,
        posY: body.pos_y,
        rotation: body.rotation,
        status: StoreTableStatus.AVAILABLE,
        createdBy: actor,
      }));
    });
    return { success: true, table: this.toResponse(table) };
  }

  @Put('update-table')
  async update(
    @Body(new ValidationPipe({ expectedType: UpdateStoreTableDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: UpdateStoreTableDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const actor = relationshipUserId(request);
    const fields = {
      tableName: body.table_name,
      capacity: body.capacity,
      shape: body.shape,
      posX: body.pos_x,
      posY: body.pos_y,
      rotation: body.rotation,
      status: body.status,
    };
    const changes = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<StoreTableEntity>;
    if (!Object.keys(changes).length) throw new BadRequestException('Provide at least one field to update');

    const table = await this.writeTable(request, body, { ...changes, updatedBy: actor, updatedAt: new Date() });
    return { success: true, table: this.toResponse(table) };
  }

  @Delete('delete-table')
  async remove(
    @Body(new ValidationPipe({ expectedType: TableTargetDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: TableTargetDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const actor = relationshipUserId(request);
    const table = await this.writeTable(request, body, {
      status: StoreTableStatus.INACTIVE,
      isDeleted: true,
      isDeletedAt: new Date(),
      isDeletedBy: actor,
    });
    return { success: true, message: 'Store table deleted', table: this.toResponse(table) };
  }

  @Get('get-tables-by-id')
  async get(@Query('table_id', ParseUUIDPipe) tableId: string, @Req() request: StoreLayoutRequest) {
    const db = this.merchants.getDataSource();
    const table = await db.getRepository(StoreTableEntity).findOneBy(storeLayoutScope(request, { uuid: tableId }));
    if (!table) throw new NotFoundException('Store table not found');
    await this.requireZone(db, table);
    return { success: true, table: this.toResponse(table) };
  }

  @Get()
  list(
    @Req() request: StoreLayoutRequest,
    @Query('merchant_id', new ParseUUIDPipe({ optional: true })) merchantId?: string,
    @Query('store_id', new ParseUUIDPipe({ optional: true })) storeId?: string,
    @Query('zone_id', new ParseUUIDPipe({ optional: true })) zoneId?: string,
  ) {
    return this.listTables(request, {
      ...(merchantId ? { merchantId } : {}),
      ...(storeId ? { storeId } : {}),
      ...(zoneId ? { zoneId } : {}),
    });
  }

  @Get('zone/:zoneId')
  listByZone(@Param('zoneId', ParseUUIDPipe) zoneId: string, @Req() request: StoreLayoutRequest) {
    return this.listTables(request, { zoneId });
  }

  @Get('store/:storeId')
  listByStore(@Param('storeId', ParseUUIDPipe) storeId: string, @Req() request: StoreLayoutRequest) {
    return this.listTables(request, { storeId });
  }

  @Get('merchant/:merchantId')
  listByMerchant(@Param('merchantId', ParseUUIDPipe) merchantId: string, @Req() request: StoreLayoutRequest) {
    return this.listTables(request, { merchantId });
  }

  private async listTables(request: StoreLayoutRequest, filters: TableFilters) {
    const where = storeLayoutScope(request, filters);
    const db = this.merchants.getDataSource();
    if (where.storeId) await requireRestaurantStore(db, where.storeId, where.merchantId);
    if (where.zoneId) {
      const zoneWhere: FindOptionsWhere<StoreZoneEntity> = {
        uuid: where.zoneId,
        isDeleted: false,
        ...(where.storeId ? { storeId: where.storeId } : {}),
        ...(where.merchantId ? { merchantId: where.merchantId } : {}),
      };
      const zone = await db.getRepository(StoreZoneEntity).findOneBy(zoneWhere);
      if (!zone) throw new NotFoundException('Store zone not found');
      await requireRestaurantStore(db, zone.storeId, zone.merchantId);
    }
    const tables = await db.getRepository(StoreTableEntity).find({
      where: {
        ...where,
        store: { isDeleted: false, storeType: { name: Raw(column => 'LOWER(BTRIM(' + column + ')) = :restaurant', { restaurant: 'restaurant' }) } },
        zone: { isDeleted: false },
      },
      order: { tableName: 'ASC', uuid: 'ASC' },
    });
    return { success: true, count: tables.length, tables: tables.map(table => this.toResponse(table)) };
  }

  private bodyScope(request: StoreLayoutRequest, body: TableScopeDto) {
    return storeLayoutScope(request, { merchantId: body.merchant_id, storeId: body.store_id, zoneId: body.zone_id });
  }

  private async requireZone(db: Pick<EntityManager, 'getRepository'>, scope: { merchantId: string; storeId: string; zoneId: string }) {
    await requireRestaurantStore(db, scope.storeId, scope.merchantId);
    const zone = await db.getRepository(StoreZoneEntity).findOneBy({
      uuid: scope.zoneId, merchantId: scope.merchantId, storeId: scope.storeId, isDeleted: false,
    });
    if (!zone) throw new NotFoundException('Store zone not found for this merchant and store');
  }

  private async writeTable(request: StoreLayoutRequest, body: TableTargetDto, changes: Partial<StoreTableEntity>) {
    const scope = this.bodyScope(request, body);
    return this.merchants.getDataSource().transaction(async manager => {
      await this.requireZone(manager, scope);
      const repository = manager.getRepository(StoreTableEntity);
      const table = await repository.findOne({
        where: { ...scope, uuid: body.table_id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!table) throw new NotFoundException('Store table not found');
      if (changes.tableName !== undefined) {
        await this.assertTableNameAvailable(manager, table.storeId, changes.tableName, table.uuid);
      }
      return repository.save(Object.assign(table, changes));
    });
  }

  private async assertTableNameAvailable(manager: EntityManager, storeId: string, tableName: string, tableId?: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 73))', [storeId]);
    const [duplicate] = await manager.query(`
      SELECT 1 FROM public.store_tables
      WHERE store_id = $1::uuid AND is_deleted = false
        AND lower(btrim(table_name)) = lower(btrim($2))
        AND ($3::uuid IS NULL OR uuid <> $3::uuid)
      LIMIT 1
    `, [storeId, tableName, tableId ?? null]);
    if (duplicate) throw new ConflictException('Table name already exists for this store');
  }

  private toResponse(table: StoreTableEntity) {
    return {
      uuid: table.uuid,
      merchant_id: table.merchantId,
      store_id: table.storeId,
      zone_id: table.zoneId,
      table_name: table.tableName,
      capacity: Number(table.capacity),
      shape: table.shape.trimEnd(),
      pos_x: table.posX,
      pos_y: table.posY,
      rotation: table.rotation,
      status: table.status,
      created_at: table.createdAt,
      created_by: table.createdBy ?? null,
      updated_at: table.updatedAt ?? null,
      updated_by: table.updatedBy ?? null,
      is_deleted: table.isDeleted,
      is_deleted_at: table.isDeletedAt ?? null,
      is_deleted_by: table.isDeletedBy ?? null,
    };
  }
}

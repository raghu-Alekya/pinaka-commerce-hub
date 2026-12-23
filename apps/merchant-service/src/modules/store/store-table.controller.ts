import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject,
  NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, ValidationPipe,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ArrayNotEmpty, IsArray, IsIn, IsNumber, IsString, IsUUID, Matches, MaxLength, Min, ValidateIf } from 'class-validator';
import { Raw } from 'typeorm';
import type { EntityManager, FindOptionsWhere } from 'typeorm';
import { StoreTableEntity, StoreTableStatus } from '../../entities/store-table.entity';
import { StoreZoneEntity } from '../../entities/store-zone.entity';
import { MerchantRepository } from '../merchant/merchant.repository';
import { relationshipUserId } from '../shared/relationships.controller';
import { RequireAuth } from '../shared/session-auth.guard';
import { requireRestaurantStore, storeLayoutScope } from './store-layout-access';
import type { StoreLayoutRequest } from './store-layout-access';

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

class MergeTargetDto extends TableScopeDto {
  @IsUUID()
  parent_table_id!: string;
}

class MergeTablesDto extends MergeTargetDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsUUID(undefined, { each: true })
  child_table_ids!: string[];
}

const mergeParentStatuses: StoreTableStatus[] = [
  StoreTableStatus.AVAILABLE, StoreTableStatus.DINE_IN, StoreTableStatus.READY_TO_PAY,
];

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
    const table = await this.merchants.requireDataSource().transaction(async manager => {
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

  @Get('get-all-merge-tables')
  async getMergeCandidates(
    @Query(new ValidationPipe({ expectedType: TableScopeDto, transform: true, whitelist: true })) query: TableScopeDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const scope = this.bodyScope(request, query);
    const db = this.merchants.requireDataSource();
    await this.requireZone(db, scope);
    const tables = await db.getRepository(StoreTableEntity).find({ where: scope, order: { tableName: 'ASC', uuid: 'ASC' } });
    const candidates = this.presentTables(tables);
    return {
      success: true,
      parent_tables: candidates.filter(table => !table.is_merged && mergeParentStatuses.includes(table.status)),
      child_tables: candidates.filter(table => !table.is_merged && table.status === StoreTableStatus.AVAILABLE),
    };
  }

  @Post('create-merge-tables-with-table-status')
  createMerge(
    @Body(new ValidationPipe({ expectedType: MergeTablesDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: MergeTablesDto,
    @Req() request: StoreLayoutRequest,
  ) {
    return this.writeMerge(request, body, 'create', body.child_table_ids);
  }

  @Post('update-merge-tables-with-table-status')
  updateMerge(
    @Body(new ValidationPipe({ expectedType: MergeTablesDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: MergeTablesDto,
    @Req() request: StoreLayoutRequest,
  ) {
    return this.writeMerge(request, body, 'update', body.child_table_ids);
  }

  @Post('delete-merge-tables-with-table-status')
  removeMerge(
    @Body(new ValidationPipe({ expectedType: MergeTargetDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: MergeTargetDto,
    @Req() request: StoreLayoutRequest,
  ) {
    return this.writeMerge(request, body, 'remove', []);
  }

  @Get('get-tables-by-id')
  async get(@Query('table_id', ParseUUIDPipe) tableId: string, @Req() request: StoreLayoutRequest) {
    const db = this.merchants.requireDataSource();
    const table = await db.getRepository(StoreTableEntity).findOneBy(storeLayoutScope<TableFilters>(request, { uuid: tableId }));
    if (!table) throw new NotFoundException('Store table not found');
    await this.requireZone(db, table);
    const tables = await db.getRepository(StoreTableEntity).find({
      where: { merchantId: table.merchantId, storeId: table.storeId, zoneId: table.zoneId, isDeleted: false },
      order: { tableName: 'ASC', uuid: 'ASC' },
    });
    const result = this.presentTables(tables).find(row => row.uuid === table.uuid);
    if (!result) throw new NotFoundException('Store table not found');
    return { success: true, table: result };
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
    const db = this.merchants.requireDataSource();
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
    return { success: true, count: tables.length, tables: this.presentTables(tables) };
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
    return this.merchants.requireDataSource().transaction(async manager => {
      await this.requireZone(manager, scope);
      await this.lockZoneTables(manager, scope.zoneId);
      const repository = manager.getRepository(StoreTableEntity);
      const table = await repository.findOne({
        where: { ...scope, uuid: body.table_id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!table) throw new NotFoundException('Store table not found');
      if (changes.isDeleted && (table.parentTableId || await repository.existsBy({ ...scope, parentTableId: table.uuid }))) {
        throw new ConflictException('Unmerge this table before deleting it');
      }
      if (changes.tableName !== undefined) {
        await this.assertTableNameAvailable(manager, table.storeId, changes.tableName, table.uuid);
      }
      return repository.save(Object.assign(table, changes));
    });
  }

  private async writeMerge(
    request: StoreLayoutRequest, body: MergeTargetDto, operation: 'create' | 'update' | 'remove', childIds: string[],
  ) {
    const scope = this.bodyScope(request, body);
    const actor = relationshipUserId(request);
    const parentId = body.parent_table_id.toLowerCase();
    const selected = new Set(childIds.map(id => id.toLowerCase()));
    if (selected.has(parentId) || selected.size !== childIds.length) {
      throw new BadRequestException('Choose distinct child tables other than the parent');
    }

    return this.merchants.requireDataSource().transaction(async manager => {
      await this.requireZone(manager, scope);
      await this.lockZoneTables(manager, scope.zoneId);
      const repository = manager.getRepository(StoreTableEntity);
      const tables = await repository.find({ where: scope, order: { tableName: 'ASC', uuid: 'ASC' } });
      const parent = tables.find(table => table.uuid === parentId);
      if (!parent) throw new NotFoundException('Parent table not found in this zone');
      if (parent.parentTableId) throw new ConflictException('A child table cannot be a merge parent');

      const current = tables.filter(table => table.parentTableId === parentId);
      if (operation === 'create' && current.length) throw new ConflictException('Parent already has a merge group');
      if (operation !== 'create' && !current.length) throw new NotFoundException('Table merge not found');
      if (operation !== 'remove' && !mergeParentStatuses.includes(parent.status)) {
        throw new ConflictException('Parent table must be Available, Dine In, or Ready to Pay');
      }

      const children = tables.filter(table => selected.has(table.uuid));
      if (children.length !== selected.size) throw new NotFoundException('One or more child tables were not found in this zone');
      const parents = new Set(tables.map(table => table.parentTableId));
      for (const child of children) {
        if (parents.has(child.uuid) || (child.parentTableId && child.parentTableId !== parentId)) {
          throw new ConflictException('A selected child already belongs to another merge group');
        }
        if (!child.parentTableId && child.status !== StoreTableStatus.AVAILABLE) {
          throw new ConflictException('New child tables must be Available');
        }
      }

      const now = new Date();
      const changed: StoreTableEntity[] = [Object.assign(parent, {
        mergeRole: selected.size ? 'parent' : null,
        parentTableId: null,
        childTableIds: selected.size ? [...selected].sort() : null,
        updatedAt: now,
        updatedBy: actor,
      })];
      for (const table of tables) {
        if (table.parentTableId !== parentId && !selected.has(table.uuid)) continue;
        const nextParent = selected.has(table.uuid) ? parentId : null;
        if (table.parentTableId === nextParent) continue;
        changed.push(Object.assign(table, {
          mergeRole: nextParent ? 'child' : null,
          parentTableId: nextParent,
          childTableIds: null,
          updatedAt: now,
          updatedBy: actor,
        }));
      }
      await repository.save(changed);

      const affected = new Set([parentId, ...current.map(table => table.uuid), ...selected]);
      return { success: true, merged_tables: this.presentTables(tables).filter(table => affected.has(table.uuid)) };
    });
  }

  private async lockZoneTables(manager: EntityManager, zoneId: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 76))', [zoneId]);
  }

  private presentTables(tables: StoreTableEntity[]) {
    const byId = new Map(tables.map(table => [table.uuid, table]));
    const childGroups = new Map<string, StoreTableEntity[]>();
    for (const table of tables) {
      if (!table.parentTableId) continue;
      const children = childGroups.get(table.parentTableId) ?? [];
      children.push(table);
      childGroups.set(table.parentTableId, children);
    }
    return tables.map(table => {
      const response = this.toResponse(table);
      const children = childGroups.get(table.uuid);
      if (children?.length) return {
        ...response,
        capacity: response.capacity + children.reduce((total, child) => total + Number(child.capacity), 0),
        is_merged: true,
        merge_role: 'parent',
        child_table_ids: children.map(child => child.uuid),
        merged_tables: [table.tableName, ...children.map(child => child.tableName)].join('-'),
      };
      const parent = table.parentTableId ? byId.get(table.parentTableId) : undefined;
      return parent ? {
        ...response,
        capacity: 0,
        is_merged: true,
        merge_role: 'child',
        parent_table_id: parent.uuid,
        merged_tables: [parent.tableName, table.tableName].join('-'),
      } : { ...response, is_merged: false, merged_tables: table.tableName };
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
      merge_role: table.mergeRole ?? null,
      parent_table_id: table.parentTableId ?? null,
      child_table_ids: table.childTableIds ?? null,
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

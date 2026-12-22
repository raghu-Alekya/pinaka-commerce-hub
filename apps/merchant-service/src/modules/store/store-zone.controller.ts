import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject,
  NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, ValidationPipe,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator';
import { Raw } from 'typeorm';
import type { EntityManager, FindOptionsWhere } from 'typeorm';
import { RecordStatus } from '../../entities/commerce-enums';
import { StoreZoneEntity } from '../../entities/store-zone.entity';
import { MerchantRepository } from '../merchant/merchant.repository';
import { relationshipUserId } from '../shared/relationships.controller';
import { RequireAuth } from '../shared/session-auth.guard';
import { requireRestaurantStore, storeLayoutScope } from './store-layout-access';
import type { StoreLayoutRequest } from './store-layout-access';

class StoreZoneScopeDto {
  @IsUUID()
  merchant_id!: string;

  @IsUUID()
  store_id!: string;
}

class StoreZoneTargetDto extends StoreZoneScopeDto {
  @IsUUID()
  zone_id!: string;
}

class CreateStoreZoneDto extends StoreZoneScopeDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  zone_name!: string;

  @IsOptional()
  @IsIn([RecordStatus.ACTIVE])
  status?: RecordStatus.ACTIVE;
}

class UpdateStoreZoneDto extends StoreZoneTargetDto {
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  zone_name?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(RecordStatus)
  status?: RecordStatus;
}

@Controller(['api/v1/zones', 'connector/api/v1/zones', 'zones'])
@RequireAuth()
export class StoreZoneController {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}

  @Post('create-zone')
  async create(
    @Body(new ValidationPipe({ expectedType: CreateStoreZoneDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: CreateStoreZoneDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const actor = relationshipUserId(request);
    this.where(request, { merchantId: body.merchant_id, storeId: body.store_id });
    const zone = await this.merchants.getDataSource().transaction(async manager => {
      const store = await requireRestaurantStore(manager, body.store_id, body.merchant_id);
      await this.assertZoneNameAvailable(manager, store.id, body.zone_name);
      const zones = manager.getRepository(StoreZoneEntity);
      return zones.save(zones.create({
        merchantId: store.merchantId,
        storeId: store.id,
        zoneName: body.zone_name,
        status: RecordStatus.ACTIVE,
        createdBy: actor,
      }));
    });
    return { success: true, zone: this.toResponse(zone) };
  }

  @Get()
  list(
    @Req() request: StoreLayoutRequest,
    @Query('merchant_id', new ParseUUIDPipe({ optional: true })) merchantId?: string,
    @Query('store_id', new ParseUUIDPipe({ optional: true })) storeId?: string,
  ) {
    return this.listZones(this.where(request, {
      ...(merchantId ? { merchantId } : {}),
      ...(storeId ? { storeId } : {}),
    }));
  }

  @Get('store/:storeId')
  listByStore(@Param('storeId', ParseUUIDPipe) storeId: string, @Req() request: StoreLayoutRequest) {
    return this.listZones(this.where(request, { storeId }));
  }

  @Get('merchant/:merchantId')
  listByMerchant(@Param('merchantId', ParseUUIDPipe) merchantId: string, @Req() request: StoreLayoutRequest) {
    return this.listZones(this.where(request, { merchantId }));
  }

  @Get('get-zones-by-id')
  async get(@Query('zone_id', ParseUUIDPipe) zoneId: string, @Req() request: StoreLayoutRequest) {
    const where = this.where(request, { uuid: zoneId });
    const db = this.merchants.getDataSource();
    const zone = await db.getRepository(StoreZoneEntity).findOneBy(where);
    if (!zone) throw new NotFoundException('Store zone not found');
    await requireRestaurantStore(db, zone.storeId, zone.merchantId);
    return { success: true, zone: this.toResponse(zone) };
  }

  @Put('update-zone')
  async update(
    @Body(new ValidationPipe({ expectedType: UpdateStoreZoneDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: UpdateStoreZoneDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const actor = relationshipUserId(request);
    if (body.zone_name === undefined && body.status === undefined) {
      throw new BadRequestException('Provide zone_name or status to update');
    }
    const zone = await this.writeZone(this.where(request, { uuid: body.zone_id, merchantId: body.merchant_id, storeId: body.store_id }), {
      ...(body.zone_name !== undefined ? { zoneName: body.zone_name } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      updatedBy: actor,
      updatedAt: new Date(),
    });
    return { success: true, zone: this.toResponse(zone) };
  }

  @Delete('delete-zone')
  async remove(
    @Body(new ValidationPipe({ expectedType: StoreZoneTargetDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: StoreZoneTargetDto,
    @Req() request: StoreLayoutRequest,
  ) {
    const actor = relationshipUserId(request);
    const zone = await this.writeZone(this.where(request, { uuid: body.zone_id, merchantId: body.merchant_id, storeId: body.store_id }), {
      status: RecordStatus.INACTIVE,
      isDeleted: true,
      isDeletedAt: new Date(),
      isDeletedBy: actor,
    });
    return { success: true, message: 'Store zone deleted', zone: this.toResponse(zone) };
  }

  private where(
    request: StoreLayoutRequest,
    filters: { uuid?: string; merchantId?: string; storeId?: string } = {},
  ): FindOptionsWhere<StoreZoneEntity> {
    return storeLayoutScope(request, filters);
  }

  private async listZones(where: FindOptionsWhere<StoreZoneEntity>) {
    const db = this.merchants.getDataSource();
    if (typeof where.storeId === 'string') {
      await requireRestaurantStore(db, where.storeId, typeof where.merchantId === 'string' ? where.merchantId : undefined);
    }
    const zones = await db.getRepository(StoreZoneEntity).find({
      where: {
        ...where,
        store: {
          isDeleted: false,
          storeType: { name: Raw(column => 'LOWER(BTRIM(' + column + ')) = :restaurant', { restaurant: 'restaurant' }) },
        },
      },
      order: { zoneName: 'ASC', uuid: 'ASC' },
    });
    return { success: true, count: zones.length, zones: zones.map(zone => this.toResponse(zone)) };
  }

  private async writeZone(where: FindOptionsWhere<StoreZoneEntity>, updates: Partial<StoreZoneEntity>) {
    return this.merchants.getDataSource().transaction(async manager => {
      const repository = manager.getRepository(StoreZoneEntity);
      const zone = await repository.findOne({ where, lock: { mode: 'pessimistic_write' } });
      if (!zone) throw new NotFoundException('Store zone not found');
      await requireRestaurantStore(manager, zone.storeId, zone.merchantId);
      if (updates.zoneName !== undefined) {
        await this.assertZoneNameAvailable(manager, zone.storeId, updates.zoneName, zone.uuid);
      }
      return repository.save(Object.assign(zone, updates));
    });
  }

  private async assertZoneNameAvailable(manager: EntityManager, storeId: string, zoneName: string, zoneId?: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 72))', [storeId]);
    const [duplicate] = await manager.query(`
      SELECT 1 FROM public.store_zones
      WHERE store_id = $1::uuid AND is_deleted = false
        AND lower(btrim(zone_name)) = lower(btrim($2))
        AND ($3::uuid IS NULL OR uuid <> $3::uuid)
      LIMIT 1
    `, [storeId, zoneName, zoneId ?? null]);
    if (duplicate) throw new ConflictException('Zone name already exists for this store');
  }

  private toResponse(zone: StoreZoneEntity) {
    return {
      uuid: zone.uuid,
      merchant_id: zone.merchantId,
      store_id: zone.storeId,
      zone_name: zone.zoneName,
      status: zone.status,
      created_at: zone.createdAt,
      created_by: zone.createdBy ?? null,
      updated_at: zone.updatedAt ?? null,
      updated_by: zone.updatedBy ?? null,
      is_deleted: zone.isDeleted,
      is_deleted_at: zone.isDeletedAt ?? null,
      is_deleted_by: zone.isDeletedBy ?? null,
    };
  }
}

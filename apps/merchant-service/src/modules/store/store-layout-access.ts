import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { StoreEntity } from '../../entities/store.entity';
import { relationshipUserId } from '../shared/relationships.controller';

export type StoreLayoutRequest = {
  user?: { id?: string; merchantId?: string; storeId?: string; role?: string };
};

export function storeLayoutScope<T extends { merchantId?: string; storeId?: string }>(
  request: StoreLayoutRequest,
  filters: T,
) {
  relationshipUserId(request);
  const { merchantId, storeId, role } = request.user ?? {};
  if (!merchantId && !['OWNER', 'ADMIN', 'SUPER_ADMIN', 'ADMINISTRATOR'].includes(role?.toUpperCase() ?? '')) {
    throw new ForbiddenException('Merchant access is required');
  }
  if ((merchantId && filters.merchantId && merchantId.toLowerCase() !== filters.merchantId.toLowerCase())
    || (storeId && filters.storeId && storeId.toLowerCase() !== filters.storeId.toLowerCase())) {
    throw new ForbiddenException('Store or merchant does not match the authenticated session');
  }
  return {
    ...filters,
    ...(merchantId ? { merchantId } : {}),
    ...(storeId ? { storeId } : {}),
    isDeleted: false as const,
  };
}

export async function requireRestaurantStore(db: Pick<DataSource, 'getRepository'>, storeId: string, merchantId?: string) {
  const store = await db.getRepository(StoreEntity).findOne({
    where: { id: storeId, ...(merchantId ? { merchantId } : {}), isDeleted: false },
    relations: { storeType: true },
  });
  if (!store) throw new NotFoundException('Store not found');
  if (store.storeType?.name.trim().toLowerCase() !== 'restaurant') {
    throw new ForbiddenException('Store zones and tables are only available for Restaurant stores');
  }
  return store;
}

import { BadRequestException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, In, Repository } from 'typeorm';
import { extractBearerToken, SessionEntity, verifyAccessToken } from '@pinaka-delivery-hub/auth';
import { connectPostgres } from '@pinaka-delivery-hub/database';
import { StorePosModifierGroupEntity } from './store-pos-modifier-group.entity';
import { StorePosModifierEntity } from './store-pos-modifier.entity';
import { MerchantEntity } from '../../../merchant-service/src/entities/merchant.entity';
import { StoreEntity } from '../../../merchant-service/src/entities/store.entity';
import { StoreTypeEntity } from '../../../merchant-service/src/entities/store-type.entity';

export type ModifierKind = 'groups' | 'modifiers';
export type ModifierActor = { id?: string; merchantId?: string; storeId?: string; accountType?: string; role?: string };

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) throw new BadRequestException(`${field} must be an array of non-empty strings`);
  return [...new Set(value.map((item: string) => item.trim()))];
}

export function normalizeModifierData(kind: ModifierKind, input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('json_data must be an object');
  const data = input as Record<string, unknown>;
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || name.length > 255) throw new BadRequestException('name is required (maximum 255 characters)');
  if (data.is_available !== undefined && typeof data.is_available !== 'boolean') throw new BadRequestException('is_available must be a boolean');
  const result: Record<string, unknown> = { ...data, name, is_available: data.is_available ?? true };
  delete result.is_online;
    for (const field of ['is_orderout', 'is_pos', 'is_kiosk']) if (data[field] !== undefined && typeof data[field] !== 'boolean') throw new BadRequestException(field + ' must be a boolean');
    if (kind === 'groups') {
      result.category_ids = stringList(data.category_ids ?? [], 'category_ids');
      result.platforms = Array.isArray(data.platforms) ? [...new Set(data.platforms.map((value: unknown) => String(value).toLowerCase()).filter((value: string) => ['orderout', 'pos', 'kiosk', 'online'].includes(value)))] : [];
    }
  else {
    const price = String(data.price ?? '').trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(price)) throw new BadRequestException('price must be a non-negative amount with at most two decimals');
    result.price = price;
    result.modifier_group_ids = stringList(data.modifier_group_ids ?? [], 'modifier_group_ids');
  }
  return result;
}

@Injectable()
export class StoreModifiersService {
  private source?: DataSource;
  private groups!: Repository<StorePosModifierGroupEntity>;
  private modifiers!: Repository<StorePosModifierEntity>;
  private stores!: Repository<StoreEntity>;
  private sessions!: Repository<SessionEntity>;

  async onModuleInit() {
    this.source = await connectPostgres('Menu Service modifier data', [StorePosModifierGroupEntity, StorePosModifierEntity, StoreEntity, StoreTypeEntity, MerchantEntity, SessionEntity], { synchronize: false });
    await this.source.query(`
      CREATE TABLE IF NOT EXISTS public.store_pos_modifier_groups (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid NOT NULL, store_id uuid NOT NULL,
        json_data jsonb NOT NULL DEFAULT '{}'::jsonb, created_by uuid, updated_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        is_deleted boolean NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS idx_store_pos_modifier_groups_store ON public.store_pos_modifier_groups(store_id);
      CREATE TABLE IF NOT EXISTS public.store_pos_modifiers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid NOT NULL, store_id uuid NOT NULL,
        json_data jsonb NOT NULL DEFAULT '{}'::jsonb, created_by uuid, updated_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        is_deleted boolean NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS idx_store_pos_modifiers_store ON public.store_pos_modifiers(store_id);
    `);
    await this.source.query(`
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS merchant_id uuid;
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS store_id uuid;
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS json_data jsonb NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS created_by uuid;
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS updated_by uuid;
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.store_pos_modifier_groups ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false;
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS merchant_id uuid;
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS store_id uuid;
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS json_data jsonb NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS created_by uuid;
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS updated_by uuid;
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.store_pos_modifiers ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false;
    `);
    await this.source.query(`
      UPDATE public.store_pos_modifier_groups SET json_data = json_data - 'is_online' WHERE json_data ? 'is_online';
      UPDATE public.store_pos_modifiers SET json_data = json_data - 'is_online' WHERE json_data ? 'is_online';
    `);
    this.groups = this.source.getRepository(StorePosModifierGroupEntity);
    this.modifiers = this.source.getRepository(StorePosModifierEntity);
    this.stores = this.source.getRepository(StoreEntity);
    this.sessions = this.source.getRepository(SessionEntity);
  }

  private repository(kind: ModifierKind) { return kind === 'groups' ? this.groups : this.modifiers; }

  async storeForActor(storeId: string, actor?: ModifierActor) {
    const store = await this.stores.findOne({ where: [{ id: storeId, isDeleted: false }, { storeCode: storeId, isDeleted: false }] });
    if (!store) throw new NotFoundException('Store not found');
    if (!actor) throw new ForbiddenException('Store access denied');
    if (actor.accountType === 'merchant' || actor.accountType === 'employee' || actor.merchantId) {
      if (actor.merchantId !== store.merchantId || (actor.storeId && actor.storeId !== store.id && actor.storeId !== store.storeCode)) throw new ForbiddenException('Store access denied');
    } else if (!['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(String(actor.role || '').toUpperCase())) throw new ForbiddenException('Store access denied');
    return store;
  }

  private async assertGroups(storeId: string, ids: string[]) {
    if (!ids.length) return;
    if (ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) throw new BadRequestException('modifier_group_ids must contain UUIDs');
    if (await this.groups.count({ where: { id: In(ids), storeId, isDeleted: false } }) !== ids.length) throw new BadRequestException('All modifier groups must belong to this store');
  }

  async list(kind: ModifierKind, storeId: string, actor?: ModifierActor) { const store = await this.storeForActor(storeId, actor); return this.repository(kind).find({ where: { storeId: store.id }, order: { createdAt: 'DESC' } }); }
  async get(kind: ModifierKind, storeId: string, id: string, actor?: ModifierActor) {
    const store = await this.storeForActor(storeId, actor);
    const record = await this.repository(kind).findOne({ where: { id, storeId: store.id, isDeleted: false } });
    if (!record) throw new NotFoundException(kind === 'groups' ? 'Modifier group not found' : 'Modifier not found');
    return record;
  }
  async create(kind: ModifierKind, storeId: string, input: unknown, actor?: ModifierActor) {
    const store = await this.storeForActor(storeId, actor);
    const jsonData = normalizeModifierData(kind, input);
    if (kind === 'modifiers') await this.assertGroups(store.id, jsonData.modifier_group_ids as string[]);
    const repo = this.repository(kind);
    return repo.save(repo.create({ storeId: store.id, merchantId: store.merchantId, jsonData, createdBy: actor?.id ?? null, updatedBy: actor?.id ?? null }));
  }
  async update(kind: ModifierKind, storeId: string, id: string, input: unknown, actor?: ModifierActor) {
    const record = await this.get(kind, storeId, id, actor);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('json_data must be an object');
    const jsonData = normalizeModifierData(kind, { ...record.jsonData, ...input });
    if (kind === 'modifiers') await this.assertGroups(record.storeId, jsonData.modifier_group_ids as string[]);
    record.jsonData = jsonData; record.updatedBy = actor?.id ?? null;
    return this.repository(kind).save(record);
  }
  async remove(kind: ModifierKind, storeId: string, id: string, actor?: ModifierActor) {
    const record = await this.get(kind, storeId, id, actor); record.isDeleted = true; record.updatedBy = actor?.id ?? null;
    await this.repository(kind).save(record); return { success: true };
  }
  async reactivate(kind: ModifierKind, storeId: string, id: string, actor?: ModifierActor) {
    const store = await this.storeForActor(storeId, actor);
    const record = await this.repository(kind).findOne({ where: { id, storeId: store.id } });
    if (!record) throw new NotFoundException(kind === 'groups' ? 'Modifier group not found' : 'Modifier not found');
    record.isDeleted = false; record.updatedBy = actor?.id ?? null;
    return this.repository(kind).save(record);
  }

  async actorFromAuthorization(authorization?: string): Promise<ModifierActor> {
    if (process.env.SKIP_AUTH === 'true' && !authorization) return { id: '11111111-1111-4111-8111-111111111111', role: 'OWNER' };
    const token = extractBearerToken(authorization);
    const payload = verifyAccessToken(token);
    if (!payload?.sub || !payload.jti) throw new ForbiddenException('Store access denied');
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuid.test(payload.jti)) {
      const session = await this.sessions.createQueryBuilder('session')
        .addSelect('session.accessTokenHash')
        .where('session.id = :id', { id: payload.jti })
        .getOne();
      const tokenHash = createHash('sha256').update(token).digest('hex');
      if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now() || session.accessTokenHash !== tokenHash || session.userId !== payload.sub) {
        throw new UnauthorizedException('Session is not active. Please log in again.');
      }
      return { id: payload.sub, merchantId: payload.merchantId, storeId: payload.storeId, accountType: payload.accountType, role: payload.roleName ?? payload.roleCode ?? payload.role ?? session.role };
    }
    if (!payload.jti.startsWith('sess_')) throw new UnauthorizedException('Invalid session');
    const [employeeSession] = await this.source!.query(
      `SELECT employee_id AS "employeeId", merchant_id AS "merchantId", store_id AS "storeId"
         FROM public.employee_sessions
        WHERE access_token = $1 AND status = 'Active' LIMIT 1`,
      [token],
    );
    if (!employeeSession || employeeSession.employeeId !== payload.sub || employeeSession.merchantId !== payload.merchantId || employeeSession.storeId !== payload.storeId) {
      throw new UnauthorizedException('Session is not active. Please log in again.');
    }
    return { id: payload.sub, merchantId: employeeSession.merchantId, storeId: employeeSession.storeId, accountType: 'employee', role: payload.roleName ?? payload.roleCode ?? payload.role };
  }
}

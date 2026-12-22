import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { connectPostgres, createMissingTables } from '@pinaka-delivery-hub/database';
import { OrderoutAccountEntity } from './orderout-account.entity';
import { OrderoutOnboardingRequestDto } from './orderout-onboarding.dto';
import { OrderoutRestaurantEntity } from './orderout-restaurant.entity';

export interface OnboardingMerchantRow {
  id: string;
  merchant_code: string;
  business_display_name: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
}

export interface OnboardingStoreRow {
  id: string;
  merchant_id: string;
  store_code: string;
  store_name: string;
  address_line1: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
  phone: string | null;
  store_email: string | null;
  address_line2: string | null;
  timezone: string | null;
}

export interface OrderOutStoreMapping {
  merchant_id: string;
  store_id: string;
  orderout_account_id: string;
  orderout_restaurant_id: string;
}

export interface OnboardingMappingRow {
  merchant_id: string;
  store_id: string;
  orderout_account_id: string;
  orderout_restaurant_id: string;
}

@Injectable()
export class OrderoutOnboardingRepository {
  private dataSource?: DataSource;

  async onModuleInit(): Promise<void> {
    await this.ensureDbConnected();
  }

  async findMerchant(merchant_key: string): Promise<OnboardingMerchantRow | null> {
    const dataSource = await this.connection();
    const rows: OnboardingMerchantRow[] = await dataSource.query(
      `SELECT id::text AS id,
              merchant_code,
              business_display_name,
              first_name,
              last_name,
              email,
              phone
         FROM public.merchants
        WHERE COALESCE(is_deleted, false) = false
          AND (id::text = $1 OR merchant_code = $1)
        LIMIT 1`,
      [merchant_key],
    );
    return rows[0] ?? null;
  }

  async findStore(store_key: string): Promise<OnboardingStoreRow | null> {
    const dataSource = await this.connection();
    const rows: OnboardingStoreRow[] = await dataSource.query(
      `SELECT id::text AS id,
            merchant_id::text AS merchant_id,
            store_code,
            store_name,
            address_line1,
            address_line2,
            city,
            state,
            postal_code,
            country,
            phone,
            store_email,
            timezone
        FROM public.stores
      WHERE COALESCE(is_deleted, false) = false
        AND (id::text = $1 OR store_code = $1)
      LIMIT 1`,
      [store_key],
    );
    return rows[0] ?? null;
  }

  async findRestaurant(store_id: string): Promise<OnboardingMappingRow | null> {
    const dataSource = await this.connection();
    const rows: OnboardingMappingRow[] = await dataSource.query(
      `SELECT merchant_id::text AS merchant_id,
              store_id::text AS store_id,
              orderout_account_id::text AS orderout_account_id,
              orderout_restaurant_id::text AS orderout_restaurant_id
         FROM public.orderout_restaurants
        WHERE store_id = $1::uuid
          AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [store_id],
    );
    return rows[0] ?? null;
  }

  async findActiveMappingByRestaurantId(orderout_restaurant_id: string): Promise<OrderOutStoreMapping | null> {
    return this.findActiveMapping('restaurant', orderout_restaurant_id);
  }

  async findActiveMappingByPosUuid(pos_uuid: string): Promise<OrderOutStoreMapping | null> {
    return this.findActiveMapping('pos_uuid', pos_uuid);
  }

  private async findActiveMapping(
    kind: 'restaurant' | 'pos_uuid',
    value: string,
  ): Promise<OrderOutStoreMapping | null> {
    const dataSource = await this.connection();
    const match = kind === 'restaurant'
      ? 'r.orderout_restaurant_id::text = $1'
      : 'r.pos_uuid = $1::uuid';
    const rows: OrderOutStoreMapping[] = await dataSource.query(
      `SELECT r.merchant_id::text AS merchant_id,
              r.store_id::text AS store_id,
              r.orderout_account_id::text AS orderout_account_id,
              r.orderout_restaurant_id::text AS orderout_restaurant_id
        FROM public.orderout_restaurants r
        JOIN public.stores s ON s.id = r.store_id
        JOIN public.merchants m ON m.id = s.merchant_id AND m.id = r.merchant_id
        WHERE ${match}
          AND COALESCE(r.is_deleted, false) = false
          AND r.status = 'ACTIVE'
          AND COALESCE(s.is_deleted, false) = false
          AND s.status::text = 'ACTIVE'
          AND COALESCE(m.is_deleted, false) = false
          AND m.status::text = 'ACTIVE'
        LIMIT 1`,
      [value],
    );
    return rows[0] ?? null;
  }

  async findAccount(merchant_id: string): Promise<{ orderout_account_id: string } | null> {
    const dataSource = await this.connection();
    const rows: Array<{ orderout_account_id: string }> = await dataSource.query(
      `SELECT orderout_account_id::text AS orderout_account_id
         FROM public.orderout_accounts
        WHERE merchant_id = $1::uuid
          AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [merchant_id],
    );
    return rows[0] ?? null;
  }

  async saveMapping(
    merchant_id: string,
    store_id: string,
    account_id: string,
    restaurant_id: string,
    request: OrderoutOnboardingRequestDto,
    response: Record<string, unknown>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.transaction(async (manager) => {
      await manager.getRepository(OrderoutAccountEntity).insert({
        merchant_id,
        orderout_account_id: account_id,
        account_name: request.account_name,
        status: 'ACTIVE',
        request_payload: request as unknown as Record<string, any>,
        response_payload: response as Record<string, any>,
      });
      await manager.getRepository(OrderoutRestaurantEntity).insert({
        store_id,
        merchant_id,
        orderout_account_id: account_id,
        orderout_restaurant_id: restaurant_id,
        pos_uuid: store_id,
        status: 'ACTIVE',
        request_payload: request as unknown as Record<string, any>,
        response_payload: response as Record<string, any>,
      });
    });
  }

  async saveAccount(
    merchant_id: string,
    account_id: string,
    account_name: string,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.getRepository(OrderoutAccountEntity).insert({
      merchant_id,
      orderout_account_id: account_id,
      account_name,
      status: 'ACTIVE',
      request_payload: request as Record<string, any>,
      response_payload: response as Record<string, any>,
    });
  }

  async updateAccountSnapshot(
    merchant_id: string,
    account_name: string,
    request: Record<string, unknown>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.getRepository(OrderoutAccountEntity).update(
      { merchant_id, is_deleted: false },
      { account_name, request_payload: request as Record<string, any>, last_error: null },
    );
  }

  async saveRestaurant(
    merchant_id: string,
    store_id: string,
    account_id: string,
    restaurant_id: string,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.getRepository(OrderoutRestaurantEntity).insert({
      store_id,
      merchant_id,
      orderout_account_id: account_id,
      orderout_restaurant_id: restaurant_id,
      pos_uuid: store_id,
      status: 'ACTIVE',
      request_payload: request as Record<string, any>,
      response_payload: response as Record<string, any>,
    });
  }

  async replaceRestaurant(
    store_id: string,
    account_id: string,
    restaurant_id: string,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.getRepository(OrderoutRestaurantEntity).update(
      { store_id, is_deleted: false },
      {
        orderout_account_id: account_id,
        orderout_restaurant_id: restaurant_id,
        pos_uuid: store_id,
        request_payload: request as Record<string, any>,
        response_payload: response as Record<string, any>,
        status: 'ACTIVE',
        last_error: null,
      },
    );
  }

  async updateRestaurantSnapshot(
    store_id: string,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.getRepository(OrderoutRestaurantEntity).update(
      { store_id, is_deleted: false },
      { request_payload: request as Record<string, any>, response_payload: response as Record<string, any>, status: 'ACTIVE', last_error: null },
    );
  }

  async findOrderOutMenu(store_id: string, menu_id: string): Promise<{
    id: string;
    menu_data: Record<string, unknown>;
    orderout_menu_id: string | null;
  } | null> {
    const dataSource = await this.connection();
    const rows: Array<{ id: string; menu_data: Record<string, unknown>; orderout_menu_id: string | null }> = await dataSource.query(
      `SELECT id::text AS id,
              menu_data,
              meta_data->>'orderout_menu_id' AS orderout_menu_id
         FROM public.store_pos_menu
        WHERE id = $1::uuid
          AND store_id = $2::uuid
          AND UPPER(platform) = 'ORDEROUT'
          AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [menu_id, store_id],
    );
    return rows[0] ?? null;
  }

  async markMenuPublished(
    store_id: string,
    menu_id: string,
    meta: Record<string, string>,
  ): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.query(
      `UPDATE public.store_pos_menu
          SET is_published = false, updated_at = NOW()
        WHERE store_id = $1::uuid
          AND UPPER(platform) = 'ORDEROUT'
          AND id <> $2::uuid
          AND is_published = true
          AND COALESCE(is_deleted, false) = false`,
      [store_id, menu_id],
    );
    await dataSource.query(
      `UPDATE public.store_pos_menu
          SET is_published = true,
              meta_data = COALESCE(meta_data, '{}'::jsonb) || $3::jsonb,
              updated_at = NOW()
        WHERE id = $2::uuid
          AND store_id = $1::uuid`,
      [store_id, menu_id, JSON.stringify(meta)],
    );
  }

  async markRestaurantError(store_id: string, last_error: string): Promise<void> {
    const dataSource = await this.connection();
    await dataSource.getRepository(OrderoutRestaurantEntity).update(
      { store_id, is_deleted: false },
      { last_error, status: 'ERROR' },
    );
  }

  private async connection(): Promise<DataSource> {
    if (!(await this.ensureDbConnected()) || !this.dataSource) {
      throw new ServiceUnavailableException('OrderOut database is unavailable');
    }
    return this.dataSource;
  }

  private async ensureDbConnected(): Promise<boolean> {
    if (this.dataSource?.isInitialized) return true;
    try {
      this.dataSource = await connectPostgres(
        'OrderOut onboarding',
        [OrderoutAccountEntity, OrderoutRestaurantEntity],
        { synchronize: false },
      );
      await createMissingTables(this.dataSource);
      await this.ensureForeignKeys(this.dataSource);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`[OrderOut onboarding] database unavailable: ${message}`);
      this.dataSource = undefined;
      return false;
    }
  }

  private async ensureForeignKeys(dataSource: DataSource): Promise<void> {
    await dataSource.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orderout_accounts_merchant_id_fkey') THEN
          ALTER TABLE public.orderout_accounts
            ADD CONSTRAINT orderout_accounts_merchant_id_fkey
            FOREIGN KEY (merchant_id) REFERENCES public.merchants(id);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orderout_restaurants_store_id_fkey') THEN
          ALTER TABLE public.orderout_restaurants
            ADD CONSTRAINT orderout_restaurants_store_id_fkey
            FOREIGN KEY (store_id) REFERENCES public.stores(id);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orderout_restaurants_merchant_id_fkey') THEN
          ALTER TABLE public.orderout_restaurants
            ADD CONSTRAINT orderout_restaurants_merchant_id_fkey
            FOREIGN KEY (merchant_id) REFERENCES public.merchants(id);
        END IF;
      END $$;
    `);
  }
}

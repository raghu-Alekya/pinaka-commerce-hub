import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { OrderRepository } from './order.repository';
import { ensureLoyaltySchema } from './loyalty/loyalty.schema';

export interface PayLaterCustomerInput {
  name: string;
  email: string | null;
  mobile: string | null;
  enablePayLater: boolean;
  actorId: string;
}

@Injectable()
export class PayLaterCustomerRepository {
  private schemaReady = false;

  constructor(@Inject(OrderRepository) private readonly orders: OrderRepository) {}

  async ensure(): Promise<void> {
    if (this.schemaReady) return;
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    await db.transaction(async (manager) => {
      await ensureLoyaltySchema(manager);

      // Move prior Pay Later records into the shared customer table while
      // preserving their IDs, which are referenced by existing order metadata.
      const legacyTable = await manager.query(
        `SELECT to_regclass('public.store_paylater_customers') IS NOT NULL AS exists`,
      );
      if (legacyTable[0]?.exists) {
        await manager.query(`
          INSERT INTO public.store_customers
            (id, merchant_id, store_id, name, email, mobile, username, customer_role,
             created_by, updated_by, created_at, updated_at)
          SELECT id, merchant_id, store_id, name, email, mobile,
                 'paylater_' || id::text, 'paylater_user', created_by, updated_by, created_at, updated_at
            FROM public.store_paylater_customers
          ON CONFLICT (id) DO UPDATE SET
            customer_role = 'paylater_user',
            updated_by = COALESCE(EXCLUDED.updated_by, store_customers.updated_by),
            updated_at = GREATEST(store_customers.updated_at, EXCLUDED.updated_at)
        `);
        await manager.query(`
          INSERT INTO public.store_customer_meta_data (customer_id, meta_key, meta_value)
          SELECT id, 'paylater', to_jsonb(CASE WHEN pay_later_enabled THEN 1 ELSE 0 END)
            FROM public.store_paylater_customers
          ON CONFLICT (customer_id, meta_key) DO UPDATE SET
            meta_value = EXCLUDED.meta_value,
            updated_at = now()
        `);
      }

      // Normalize Pay Later customers created by the earlier shared-table
      // implementation to the current role and metadata contract.
      await manager.query(`
        UPDATE public.store_customers AS customer
           SET customer_role = 'paylater_user', updated_at = now()
          FROM public.store_customer_meta_data AS tag
         WHERE tag.customer_id = customer.id
           AND tag.meta_key = 'customer_tag'
           AND lower(tag.meta_value #>> '{}') IN ('paylater', 'paylater_user')
      `);
      await manager.query(`
        INSERT INTO public.store_customer_meta_data (customer_id, meta_key, meta_value)
        SELECT tag.customer_id, 'paylater', '1'::jsonb
          FROM public.store_customer_meta_data AS tag
          JOIN public.store_customers AS customer ON customer.id = tag.customer_id
         WHERE tag.meta_key = 'customer_tag'
           AND lower(tag.meta_value #>> '{}') IN ('paylater', 'paylater_user', '1', 'true')
        ON CONFLICT (customer_id, meta_key) DO UPDATE SET
          meta_value = EXCLUDED.meta_value,
          updated_at = now()
      `);
    });
    this.schemaReady = true;
  }

  async create(merchantId: string, storeId: string, input: PayLaterCustomerInput) {
    await this.ensure();
    const db = this.orders.database()!;
    return db.transaction(async (manager) => {
      const lockKey = `${merchantId}:${storeId}:${input.email?.toLowerCase() || ''}:${input.mobile?.replace(/\D/g, '') || ''}`;
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lockKey]);
      const criteria: string[] = [];
      const values: unknown[] = [merchantId, storeId];
      if (input.email) {
        values.push(input.email);
        criteria.push(`lower(email) = lower($${values.length})`);
      }
      if (input.mobile) {
        values.push(input.mobile);
        criteria.push(`regexp_replace(COALESCE(mobile, ''), '[^0-9]', '', 'g') = regexp_replace($${values.length}, '[^0-9]', '', 'g')`);
      }
      const existing = await manager.query(
        `SELECT * FROM public.store_customers
          WHERE merchant_id = $1::uuid AND store_id = $2::uuid
            AND customer_role = 'paylater_user' AND (${criteria.join(' OR ')})
          ORDER BY created_at ASC LIMIT 1`,
        values,
      );
      let customer: Record<string, unknown>;
      let created: boolean;
      if (existing.length) {
        const existingCustomer = firstQueryRow(existing);
        const updated = await manager.query(
          `UPDATE public.store_customers
              SET name = $2, email = $3, mobile = $4,
                  updated_by = $5::uuid, updated_at = now()
            WHERE id = $1::uuid RETURNING *`,
          [existingCustomer.id, input.name, input.email, input.mobile, input.actorId],
        );
        customer = firstQueryRow(updated);
        created = false;
      } else {
        const rows = await manager.query(
          `INSERT INTO public.store_customers
             (merchant_id, store_id, name, email, mobile, username, customer_role, created_by, updated_by)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'paylater_' || gen_random_uuid()::text,
                   'paylater_user', $6::uuid, $6::uuid)
           RETURNING *`,
          [merchantId, storeId, input.name, input.email, input.mobile, input.actorId],
        );
        customer = firstQueryRow(rows);
        created = true;
      }
      await manager.query(
        `INSERT INTO public.store_customer_meta_data (customer_id, meta_key, meta_value)
         VALUES ($1::uuid, 'paylater', $2::jsonb)
         ON CONFLICT (customer_id, meta_key) DO UPDATE SET
           meta_value = EXCLUDED.meta_value,
           updated_at = now()`,
        [customer.id, JSON.stringify(input.enablePayLater ? 1 : 0)],
      );
      return {
        customer: {
          ...customer,
          customer_type: 'paylater',
          pay_later_enabled: input.enablePayLater,
        },
        created,
      };
    });
  }
}

function firstQueryRow(rows: unknown[]): Record<string, any> {
  let row: unknown = rows[0];
  while (Array.isArray(row)) row = row[0];
  if (!row || typeof row !== 'object') throw new Error('Pay Later customer query returned no row');
  return row as Record<string, any>;
}

import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { MerchantRepository } from '../../modules/merchant/merchant.repository';
import { PosSessionService } from '../../modules/pos-auth/services/pos-session.service';
import { CreateVoidItemsEventDto } from './void-items.dto';

type VoidItemsActor = { id?: string; accountId?: string; merchantId?: string; storeId?: string; role?: string } | undefined;

@Injectable()
export class VoidItemsService {
  constructor(
    @Inject(MerchantRepository) private readonly merchants: MerchantRepository,
    @Inject(PosSessionService) private readonly sessions: PosSessionService,
  ) {}

  async create(storeKey: string, body: CreateVoidItemsEventDto, authorization: string | undefined, actor: VoidItemsActor) {
    if (!actor?.id) throw new ForbiddenException('Authenticated user is required');
    const store = await this.merchants.getStoreById(storeKey);
    if (!store) throw new NotFoundException('Store not found');
    if (actor.role !== 'OWNER' && actor.storeId && actor.storeId !== store.id) {
      throw new ForbiddenException('Store does not match the authenticated session');
    }

    const source = this.merchants.requireDataSource();
    const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!token) throw new ForbiddenException('POS employee login token is required');
    const tokenData = this.sessions.verifyAccessToken(token);
    if (!tokenData?.sub || tokenData.storeId !== store.id || tokenData.merchantId !== store.merchantId) {
      throw new ForbiddenException('Login token does not match this store');
    }
    const [session] = await source.query(`
      SELECT session.employee_id::text AS employee_id
      FROM public.employee_sessions session
      JOIN public.employees employee ON employee.id = session.employee_id
      WHERE session.access_token = $1
        AND session.employee_id::text = $2
        AND session.store_id = $3::uuid
        AND session.merchant_id = $4::uuid
        AND lower(COALESCE(session.status,'')) = 'active'
        AND (employee.status IS NULL OR upper(employee.status::text) <> 'INACTIVE')
      ORDER BY session.session_created_at DESC NULLS LAST LIMIT 1
    `, [token, tokenData.sub, store.id, store.merchantId]);
    if (!session) throw new ForbiddenException('POS employee session is not active for this store');
    await this.ensureSchema(source);
    const [event] = await source.query(`
      INSERT INTO public.pos_void_items_events
        (store_id, merchant_id, client_order_id, shift_id, item_id, item_qty,
         item_total, event_timestamp, deleted_by, created_by)
      VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6::numeric,$7::numeric,$8,$9,$10)
      RETURNING id::text AS id
    `, [store.id, store.merchantId, body.client_order_id, body.shift_id, body.item_id,
      body.item_qty, body.item_total, body.timestamp, session.employee_id, session.employee_id]);

    return {
      success: true,
      message: 'Void items inserted successfully',
      void_item_id: body.item_id,
      event_id: event.id,
    };
  }

  async list(storeKey: string, actor: VoidItemsActor, page = 1, perPage = 100) {
    if (!actor?.id) throw new ForbiddenException('Authenticated user is required');
    const store = await this.merchants.getStoreById(storeKey);
    if (!store) throw new NotFoundException('Store not found');
    if (actor.role !== 'OWNER' && actor.storeId && actor.storeId !== store.id) {
      throw new ForbiddenException('Store does not match the authenticated session');
    }
    const source = this.merchants.requireDataSource();
    await this.ensureSchema(source);
    const offset = (page - 1) * perPage;
    const [count] = await source.query(
      `SELECT count(*)::int AS total FROM public.pos_void_items_events
        WHERE store_id = $1::uuid`, [storeKey],
    );
    const rows = await source.query(`
      SELECT event.id::text AS id,
             event.client_order_id AS "clientOrderId",
             event.shift_id AS "shiftId",
             COALESCE(shift_name.name, NULLIF(to_jsonb(matched_shift)->>'shift_name',''),
                      NULLIF(to_jsonb(matched_shift)->>'name',''), NULLIF(to_jsonb(matched_shift)->>'title',''),
                      NULLIF(to_jsonb(matched_shift)->>'cashier_name','')) AS "shiftName",
             event.item_id AS "itemId",
             product_name.name AS "itemName",
             event.item_qty::text AS quantity,
             event.item_total::text AS total,
             COALESCE(NULLIF(concat_ws(' ', employee.first_name, employee.last_name), ''),
                      NULLIF(to_jsonb(employee)->>'username',''), event.deleted_by) AS "deletedBy",
             event.event_timestamp AS date,
             to_char(event.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "dateKey"
        FROM public.pos_void_items_events event
        LEFT JOIN public.employees employee ON employee.id::text = event.deleted_by
        LEFT JOIN LATERAL (
          SELECT shift_row.* FROM public.pos_shifts shift_row
           WHERE shift_row.store_id::text IN (event.store_id::text, $2)
             AND (shift_row.merchant_id::text = event.merchant_id::text OR shift_row.merchant_id::text = $3)
             AND (lower(shift_row.id::text) = lower(event.shift_id)
               OR lower(shift_row.id::text) = lower(regexp_replace(event.shift_id, '^SHIFT-', '', 'i'))
               OR lower(to_jsonb(shift_row)->>'shift_id') = lower(event.shift_id)
               OR lower(to_jsonb(shift_row)->>'legacy_id') = lower(event.shift_id))
           ORDER BY (lower(shift_row.id::text) = lower(event.shift_id)) DESC LIMIT 1
        ) matched_shift ON true
        LEFT JOIN LATERAL (
          SELECT COALESCE(NULLIF(meta.meta_value->>'name',''), NULLIF(meta.meta_value #>> '{}','')) AS name
            FROM public.pos_shift_meta meta
           WHERE matched_shift IS NOT NULL AND meta.shift_id = matched_shift.id::text
             AND meta.meta_name IN ('title','cashier_name','shift_timing') AND meta.status = 'ACTIVE'
           ORDER BY CASE meta.meta_name WHEN 'title' THEN 0 WHEN 'cashier_name' THEN 1 ELSE 2 END,
                    meta.id DESC LIMIT 1
        ) shift_name ON true
        LEFT JOIN LATERAL (
          SELECT matched.name FROM (
            SELECT CASE
                     WHEN NULLIF(attribute_labels.label, '') IS NOT NULL
                       THEN concat_ws(' - ', catalog.name, attribute_labels.label)
                     ELSE catalog.name
                   END, 0 AS priority
              FROM public.store_product_items catalog
              LEFT JOIN LATERAL (
                SELECT string_agg(
                         CASE
                           WHEN NULLIF(attribute->>'name', '') IS NOT NULL
                             AND jsonb_typeof(attribute->'options') = 'array'
                             AND jsonb_array_length(attribute->'options') > 0
                             THEN (attribute->>'name') || ': ' ||
                                  (SELECT string_agg(product_option.value, ', ')
                                     FROM jsonb_array_elements_text(attribute->'options') AS product_option(value))
                           ELSE NULL
                         END,
                         ', ' ORDER BY attribute_ordinality
                       ) AS label
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(catalog.payload->'attributes') = 'array'
                         THEN catalog.payload->'attributes' ELSE '[]'::jsonb END
                  ) WITH ORDINALITY AS product_attribute(attribute, attribute_ordinality)
                 WHERE lower(COALESCE(attribute->>'variation','false')) IN ('true','yes','1')
              ) attribute_labels ON true
             WHERE lower(catalog.id::text) = lower(event.item_id)
            UNION ALL
            SELECT catalog.name, CASE WHEN lower(catalog.sku) = lower(event.item_id) THEN 1 ELSE 2 END AS priority
              FROM public.store_product_items catalog
             WHERE catalog.store_id::text = event.store_id::text
               AND (lower(catalog.sku) = lower(event.item_id)
                 OR lower(catalog.payload->>'id') = lower(event.item_id)
                 OR lower(catalog.payload->>'wordpressId') = lower(event.item_id)
                 OR lower(catalog.payload->>'wordpress_id') = lower(event.item_id)
                 OR lower(catalog.payload->>'product_id') = lower(event.item_id)
                 OR lower(catalog.payload->>'productId') = lower(event.item_id)
                 OR lower(catalog.payload->>'item_id') = lower(event.item_id)
                 OR lower(catalog.payload->>'itemId') = lower(event.item_id)
                 OR lower(catalog.payload->>'legacy_id') = lower(event.item_id)
                 OR lower(catalog.payload #>> '{product,id}') = lower(event.item_id)
                 OR lower(catalog.payload #>> '{item,id}') = lower(event.item_id))
            UNION ALL
            SELECT CASE
                     WHEN NULLIF(attributes.label, '') IS NOT NULL
                       THEN concat_ws(' - ', catalog.name, attributes.label)
                     WHEN NULLIF(variation->>'name', '') IS NOT NULL
                       AND lower(variation->>'name') <> lower(catalog.name)
                       AND lower(variation->>'name') NOT LIKE lower(catalog.name) || ' - %'
                       THEN concat_ws(' - ', catalog.name, variation->>'name')
                     ELSE catalog.name
                   END, 3
              FROM public.store_product_items catalog
              CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(catalog.payload->'variations') = 'array'
                     THEN catalog.payload->'variations' ELSE '[]'::jsonb END
              ) variation
              LEFT JOIN LATERAL (
                SELECT string_agg(
                         CASE
                           WHEN NULLIF(attribute->>'name', '') IS NOT NULL
                             AND NULLIF(COALESCE(attribute->>'option', attribute->>'value'), '') IS NOT NULL
                             THEN (attribute->>'name') || ': ' || COALESCE(attribute->>'option', attribute->>'value')
                           ELSE COALESCE(NULLIF(attribute->>'option', ''), NULLIF(attribute->>'value', ''), NULLIF(attribute->>'name', ''))
                         END,
                         ', ' ORDER BY attribute_ordinality
                       ) AS label
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(variation->'attributes') = 'array'
                         THEN variation->'attributes' ELSE '[]'::jsonb END
                  ) WITH ORDINALITY AS variation_attribute(attribute, attribute_ordinality)
              ) attributes ON true
             WHERE catalog.store_id::text = event.store_id::text
               AND (lower(variation->>'id') = lower(event.item_id)
                 OR lower(variation->>'sku') = lower(event.item_id)
                 OR lower(variation->>'variation_id') = lower(event.item_id)
                 OR lower(variation->>'product_id') = lower(event.item_id)
                 OR lower(variation->>'productId') = lower(event.item_id)
                 OR lower(variation #>> '{}') = lower(event.item_id))
          ) matched ORDER BY matched.priority LIMIT 1
        ) product_name ON true
       WHERE event.store_id = $1::uuid
       ORDER BY event.created_at DESC, event.id DESC
       LIMIT $4 OFFSET $5`,
    [storeKey, store.storeCode, store.merchantId, perPage, offset]);
    return { success: true, data: rows, total: Number(count.total), page, perPage };
  }

  private async ensureSchema(source: ReturnType<MerchantRepository['requireDataSource']>) {
    // Concurrent first requests can both observe the table as missing. Serialize
    // creation so PostgreSQL does not race while registering its table row type.
    await source.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(724621, 72)');
      await manager.query(`
        CREATE TABLE IF NOT EXISTS public.pos_void_items_events (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
          merchant_id uuid NOT NULL REFERENCES public.merchants(id) ON DELETE RESTRICT,
          client_order_id varchar(120) NOT NULL,
          shift_id varchar(120) NOT NULL,
          item_id varchar(120) NOT NULL,
          item_qty numeric(14,3) NOT NULL CHECK (item_qty >= 0),
          item_total numeric(14,2) NOT NULL CHECK (item_total >= 0),
          event_timestamp varchar(80) NOT NULL,
          deleted_by varchar(120) NOT NULL,
          created_by varchar(120) NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS pos_void_items_events_store_created_idx
          ON public.pos_void_items_events(store_id, created_at DESC);
      `);
      await manager.query(`
        DO $$ BEGIN
          IF EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema='public' AND table_name='pos_void_items_events'
                        AND column_name='offline_orderid')
             AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                              WHERE table_schema='public' AND table_name='pos_void_items_events'
                                AND column_name='client_order_id') THEN
            ALTER TABLE public.pos_void_items_events
              RENAME COLUMN offline_orderid TO client_order_id;
          END IF;
        END $$;
        CREATE INDEX IF NOT EXISTS pos_void_items_events_store_order_idx
          ON public.pos_void_items_events(store_id, client_order_id);
      `);
      // Earlier versions stored the employee's display name in deleted_by while
      // created_by already held the authenticated employee UUID. Normalize those
      // existing rows so the column consistently stores the employee ID.
      await manager.query(`
        UPDATE public.pos_void_items_events event
           SET deleted_by = event.created_by
          FROM public.employees employee
         WHERE employee.id::text = event.created_by
           AND event.deleted_by !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      `);
    });
  }
}

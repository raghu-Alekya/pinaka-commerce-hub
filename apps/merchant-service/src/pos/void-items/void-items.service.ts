import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { MerchantRepository } from '../../modules/merchant/merchant.repository';
import { PosSessionService } from '../../modules/pos-auth/services/pos-session.service';
import { CreateVoidItemsEventDto } from './void-items.dto';

type VoidItemsActor = { id?: string; accountId?: string; merchantId?: string; storeId?: string; role?: string } | undefined;

@Injectable()
export class VoidItemsService {
  private schemaReady?: Promise<void>;
  constructor(
    @Inject(MerchantRepository) private readonly merchants: MerchantRepository,
    @Inject(PosSessionService) private readonly sessions: PosSessionService,
  ) {}

  async create(storeKey: string, body: CreateVoidItemsEventDto, authorization: string | undefined, actor: VoidItemsActor) {
    if (!body) throw new BadRequestException('Request body is required');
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
    const countPromise = source.query(
      `SELECT count(*)::int AS total FROM public.pos_void_items_events
        WHERE store_id = $1::uuid`, [storeKey],
    );
    // This lookup has a complex plan. JIT compilation can cost several seconds
    // before execution begins, so disable it for this transaction only.
    const rowsPromise = source.transaction(async manager => {
      await manager.query('SET LOCAL jit = off');
      return manager.query(`
      WITH page_events AS MATERIALIZED (
        SELECT *
          FROM public.pos_void_items_events
         WHERE store_id = $1::uuid
         ORDER BY created_at DESC, id DESC
         LIMIT $4 OFFSET $5
      ), item_keys AS MATERIALIZED (
        SELECT DISTINCT store_id, item_id FROM page_events
      ), catalog_store AS MATERIALIZED (
        SELECT * FROM public.store_product_items
         WHERE store_id = (SELECT store_id FROM page_events LIMIT 1)
      ), catalog_lookup AS MATERIALIZED (
        SELECT catalog.id AS catalog_id, match_key.lookup_id
          FROM catalog_store catalog
          CROSS JOIN LATERAL (
            SELECT DISTINCT lower(value) AS lookup_id FROM (VALUES
              (catalog.id::text), (catalog.sku), (catalog.payload->>'id'),
              (catalog.payload->>'wordpressId'), (catalog.payload->>'wordpress_id'),
              (catalog.payload->>'product_id'), (catalog.payload->>'productId'),
              (catalog.payload->>'legacy_id'), (catalog.payload #>> '{product,id}'),
              (catalog.payload #>> '{item,id}')
            ) AS identifiers(value) WHERE value IS NOT NULL
          ) match_key
        UNION
        SELECT catalog.id, lower(variation->>'id')
          FROM catalog_store catalog
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(catalog.payload->'variations') = 'array'
                 THEN catalog.payload->'variations' ELSE '[]'::jsonb END
          ) variation
         WHERE variation->>'id' IS NOT NULL
      ), catalog_index AS MATERIALIZED (
        SELECT COALESCE(jsonb_object_agg(lookup_id, entries), '{}'::jsonb) AS entries
          FROM (
            SELECT lookup.lookup_id, jsonb_agg(jsonb_build_object(
                     'id', catalog.id::text, 'name', catalog.name, 'sku', catalog.sku,
                     'product_type', catalog.product_type::text,
                     'payload', jsonb_build_object('type', catalog.payload->>'type',
                                                   'parent_id', catalog.payload->>'parent_id')
                   )) AS entries
              FROM catalog_lookup lookup
              JOIN catalog_store catalog ON catalog.id = lookup.catalog_id
             GROUP BY lookup.lookup_id
          ) grouped
      ), product_candidates AS MATERIALIZED (
        SELECT match_key.item_id AS lookup_id,
               CASE
                 WHEN parent.name IS NULL THEN COALESCE(NULLIF(variant.payload->>'name', ''), variant.name)
                 WHEN lower(COALESCE(variant.name, variant.payload->>'name', '')) LIKE lower(parent.name) || ' - %'
                   OR lower(COALESCE(variant.name, variant.payload->>'name', '')) LIKE lower(parent.name) || ' %'
                 THEN COALESCE(NULLIF(variant.payload->>'name', ''), variant.name)
                 ELSE concat_ws(' - ', parent.name, COALESCE(NULLIF(variant.payload->>'name', ''), variant.name))
               END AS name,
               COALESCE(parent.id::text, NULLIF(variant.payload->>'parent_id', '')) AS parent_item_id,
               0 AS priority,
               COALESCE(NULLIF(variant.payload->>'name', ''), variant.name) AS variant_name,
               true AS is_variant
          FROM catalog_store variant
          LEFT JOIN catalog_store parent ON
            lower(parent.id::text) = lower(variant.payload->>'parent_id')
            OR lower(COALESCE(parent.payload->>'id', parent.payload->>'wordpressId',
                              parent.payload->>'wordpress_id', '')) = lower(variant.payload->>'parent_id')
          CROSS JOIN LATERAL (
            SELECT DISTINCT lower(value) AS item_id FROM (VALUES
              (variant.id::text), (variant.sku), (variant.payload->>'id')
            ) AS identifiers(value) WHERE value IS NOT NULL
          ) match_key
         WHERE lower(COALESCE(variant.product_type, variant.payload->>'type', '')) = 'variation'
        UNION ALL
        SELECT lower(catalog.id::text), catalog.name, catalog.id::text, 1, NULL::text, false
          FROM public.store_product_items catalog
          JOIN item_keys key ON lower(catalog.id::text) = lower(key.item_id)
        UNION ALL
        SELECT match_key.item_id, catalog.name, catalog.id::text, match_key.priority, NULL::text, false
          FROM catalog_store catalog
          CROSS JOIN LATERAL (
            SELECT DISTINCT lower(value) AS item_id, CASE WHEN bool_or(is_sku) THEN 2 ELSE 3 END AS priority
              FROM (VALUES
                (catalog.sku, true), (catalog.payload->>'id', false),
                (catalog.payload->>'wordpressId', false), (catalog.payload->>'wordpress_id', false),
                (catalog.payload->>'product_id', false), (catalog.payload->>'productId', false),
                (catalog.payload->>'item_id', false), (catalog.payload->>'itemId', false),
                (catalog.payload->>'legacy_id', false), (catalog.payload #>> '{product,id}', false),
                (catalog.payload #>> '{item,id}', false)
              ) AS identifiers(value, is_sku) WHERE value IS NOT NULL
             GROUP BY lower(value)
          ) match_key
        UNION ALL
        SELECT embedded.lookup_id, embedded.name, embedded.parent_item_id, embedded.priority,
               embedded.variant_name, embedded.is_variant
          FROM (
            SELECT match_key.item_id AS lookup_id, CASE
                     WHEN NULLIF(attributes.label, '') IS NOT NULL
                       THEN concat_ws(' - ', catalog.name, attributes.label)
                     WHEN NULLIF(variation->>'name', '') IS NOT NULL
                       AND lower(variation->>'name') <> lower(catalog.name)
                       AND lower(variation->>'name') NOT LIKE lower(catalog.name) || ' - %'
                       THEN concat_ws(' - ', catalog.name, variation->>'name')
                     ELSE catalog.name
                   END AS name, catalog.id::text AS parent_item_id, -1 AS priority,
                   COALESCE(NULLIF(variation->>'variantName', ''), NULLIF(variation->>'variant_name', ''),
                            NULLIF(variation->>'name', ''), NULLIF(attributes.label, ''),
                            NULLIF(variation->>'option', ''), NULLIF(variation->>'value', ''),
                            NULLIF(variation->>'label', '')) AS variant_name,
                   true AS is_variant
              FROM catalog_store catalog
              CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(catalog.payload->'variations') = 'array'
                     THEN catalog.payload->'variations' ELSE '[]'::jsonb END
              ) variation
              LEFT JOIN LATERAL (
                SELECT COALESCE(
                  (SELECT string_agg(
                            CASE
                              WHEN NULLIF(attribute->>'name', '') IS NOT NULL
                                AND NULLIF(COALESCE(attribute->>'option', attribute->>'value'), '') IS NOT NULL
                                THEN COALESCE(attribute->>'option', attribute->>'value')
                              ELSE COALESCE(NULLIF(attribute->>'option', ''), NULLIF(attribute->>'value', ''), NULLIF(attribute->>'name', ''))
                            END,
                            ', ' ORDER BY attribute_ordinality
                          )
                     FROM jsonb_array_elements(
                       CASE WHEN jsonb_typeof(variation->'attributes') = 'array'
                            THEN variation->'attributes' ELSE '[]'::jsonb END
                     ) WITH ORDINALITY AS variation_attribute(attribute, attribute_ordinality)),
                  (SELECT string_agg(
                            CASE WHEN NULLIF(attribute_value, '') IS NULL THEN attribute_name
                                 ELSE concat_ws(': ', NULLIF(attribute_name, ''), attribute_value) END,
                            ', ' ORDER BY attribute_name
                          )
                     FROM jsonb_each_text(
                       CASE WHEN jsonb_typeof(variation->'attributes') = 'object'
                            THEN variation->'attributes' ELSE '{}'::jsonb END
                     ) AS variation_attribute(attribute_name, attribute_value))
                ) AS label
              ) attributes ON true
              CROSS JOIN LATERAL (
                SELECT DISTINCT lower(value) AS item_id FROM (VALUES
                  (variation->>'id'), (variation->>'sku'), (variation->>'variation_id'),
                  (variation->>'product_id'), (variation->>'productId'), (variation #>> '{}')
                ) AS identifiers(value) WHERE value IS NOT NULL
              ) match_key
          ) embedded
      ), matched_products AS MATERIALIZED (
        SELECT DISTINCT ON (lower(key.item_id)) key.store_id, key.item_id,
               candidate.name, candidate.parent_item_id, candidate.variant_name, candidate.is_variant
          FROM item_keys key
          JOIN product_candidates candidate ON candidate.lookup_id = lower(key.item_id)
         WHERE key.item_id <> ''
         ORDER BY lower(key.item_id), candidate.priority
      ), resolved_products AS MATERIALIZED (
        SELECT * FROM matched_products
        UNION ALL
        SELECT event.store_id, event.item_id, product_name.name, product_name.parent_item_id,
               product_name.variant_name, product_name.is_variant
          FROM item_keys event
        LEFT JOIN LATERAL (
          SELECT matched.name, matched.parent_item_id, matched.variant_name, matched.is_variant FROM (
            SELECT CASE
                     WHEN parent.name IS NULL THEN COALESCE(NULLIF(variant.payload->>'name', ''), variant.name)
                     WHEN lower(COALESCE(variant.name, variant.payload->>'name', '')) LIKE lower(parent.name) || ' - %'
                       OR lower(COALESCE(variant.name, variant.payload->>'name', '')) LIKE lower(parent.name) || ' %'
                     THEN COALESCE(NULLIF(variant.payload->>'name', ''), variant.name)
                     ELSE concat_ws(' - ', parent.name, COALESCE(NULLIF(variant.payload->>'name', ''), variant.name))
                   END AS name,
                   COALESCE(parent.id::text, NULLIF(variant.payload->>'parent_id', '')) AS parent_item_id, 0 AS priority,
                   COALESCE(NULLIF(variant.payload->>'name', ''), variant.name) AS variant_name,
                   true AS is_variant
              FROM public.store_product_items variant
              LEFT JOIN public.store_product_items parent
                ON parent.store_id = variant.store_id
               AND (
                 lower(parent.id::text) = lower(variant.payload->>'parent_id')
                 OR lower(COALESCE(parent.payload->>'id', parent.payload->>'wordpressId',
                                   parent.payload->>'wordpress_id', ''))
                    = lower(variant.payload->>'parent_id')
               )
             WHERE variant.store_id::text = event.store_id::text
               AND lower(COALESCE(variant.product_type, variant.payload->>'type', '')) = 'variation'
               AND (lower(variant.id::text) = lower(event.item_id)
                 OR lower(variant.sku) = lower(event.item_id)
                 OR lower(variant.payload->>'id') = lower(event.item_id))
            UNION ALL
            SELECT catalog.name, catalog.id::text AS parent_item_id, 1 AS priority, NULL::text AS variant_name, false AS is_variant
              FROM public.store_product_items catalog
             WHERE lower(catalog.id::text) = lower(event.item_id)
            UNION ALL
            SELECT catalog.name, catalog.id::text AS parent_item_id, CASE WHEN lower(catalog.sku) = lower(event.item_id) THEN 2 ELSE 3 END AS priority, NULL::text AS variant_name, false AS is_variant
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
                   END, catalog.id::text AS parent_item_id, -1,
                   COALESCE(NULLIF(variation->>'variantName', ''), NULLIF(variation->>'variant_name', ''),
                            NULLIF(variation->>'name', ''), NULLIF(attributes.label, ''),
                            NULLIF(variation->>'option', ''), NULLIF(variation->>'value', ''),
                            NULLIF(variation->>'label', '')) AS variant_name,
                   true AS is_variant
              FROM public.store_product_items catalog
              CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(catalog.payload->'variations') = 'array'
                     THEN catalog.payload->'variations' ELSE '[]'::jsonb END
              ) variation
              LEFT JOIN LATERAL (
                SELECT COALESCE(
                  (SELECT string_agg(
                            CASE
                              WHEN NULLIF(attribute->>'name', '') IS NOT NULL
                                AND NULLIF(COALESCE(attribute->>'option', attribute->>'value'), '') IS NOT NULL
                                THEN COALESCE(attribute->>'option', attribute->>'value')
                              ELSE COALESCE(NULLIF(attribute->>'option', ''), NULLIF(attribute->>'value', ''), NULLIF(attribute->>'name', ''))
                            END,
                            ', ' ORDER BY attribute_ordinality
                          )
                     FROM jsonb_array_elements(
                       CASE WHEN jsonb_typeof(variation->'attributes') = 'array'
                            THEN variation->'attributes' ELSE '[]'::jsonb END
                     ) WITH ORDINALITY AS variation_attribute(attribute, attribute_ordinality)),
                  (SELECT string_agg(
                            CASE WHEN NULLIF(attribute_value, '') IS NULL THEN attribute_name
                                 ELSE concat_ws(': ', NULLIF(attribute_name, ''), attribute_value) END,
                            ', ' ORDER BY attribute_name
                          )
                     FROM jsonb_each_text(
                       CASE WHEN jsonb_typeof(variation->'attributes') = 'object'
                            THEN variation->'attributes' ELSE '{}'::jsonb END
                     ) AS variation_attribute(attribute_name, attribute_value))
                ) AS label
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
         WHERE event.item_id = ''
      ), shift_keys AS MATERIALIZED (
        SELECT DISTINCT store_id, merchant_id, shift_id FROM page_events
      ), resolved_shifts AS MATERIALIZED (
        SELECT event.store_id, event.merchant_id, event.shift_id,
               COALESCE(shift_name.name, NULLIF(to_jsonb(matched_shift)->>'shift_name',''),
                        NULLIF(to_jsonb(matched_shift)->>'name',''), NULLIF(to_jsonb(matched_shift)->>'title',''),
                        NULLIF(to_jsonb(matched_shift)->>'cashier_name','')) AS name
          FROM shift_keys event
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
      )
      SELECT event.id::text AS id,
             event.client_order_id AS "clientOrderId",
             event.shift_id AS "shiftId",
             shift_lookup.name AS "shiftName",
             event.item_id AS "itemId",
             CASE
               WHEN (COALESCE(product_name.is_variant, false)
                  OR NULLIF(order_line_name.variant_id, '') IS NOT NULL)
               THEN COALESCE(product_name.parent_item_id, order_line_name.parent_item_id)
               ELSE NULL
             END AS "parentItemId",
             CASE
               WHEN (COALESCE(product_name.is_variant, false)
                  OR NULLIF(order_line_name.variant_id, '') IS NOT NULL)
               THEN event.item_id
               ELSE NULL
             END AS "variantId",
             COALESCE(product_name.name, order_line_name.name) AS "itemName",
             COALESCE(product_name.variant_name, order_line_name.variant_name) AS "variantName",
             event.item_qty::text AS quantity,
             event.item_total::text AS total,
             COALESCE(NULLIF(concat_ws(' ', employee.first_name, employee.last_name), ''),
                      NULLIF(to_jsonb(employee)->>'username',''), event.deleted_by) AS "deletedBy",
             event.event_timestamp AS date,
             to_char(event.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "dateKey"
        FROM page_events event
        LEFT JOIN public.employees employee ON employee.id::text = event.deleted_by
        LEFT JOIN resolved_shifts shift_lookup ON shift_lookup.store_id = event.store_id
          AND shift_lookup.merchant_id = event.merchant_id AND shift_lookup.shift_id = event.shift_id
        LEFT JOIN resolved_products product_name ON product_name.store_id = event.store_id AND product_name.item_id = event.item_id
        LEFT JOIN LATERAL (
          SELECT CASE
                   WHEN lower(COALESCE(matched_catalog.product_type, matched_catalog.payload->>'type', '')) = 'variable'
                    AND NULLIF(order_item->>'name', '') IS NOT NULL
                    AND lower(left(order_item->>'name', length(matched_catalog.name))) <> lower(matched_catalog.name)
                   THEN concat_ws(' - ', matched_catalog.name, order_item->>'name')
                   ELSE NULLIF(order_item->>'name', '')
                 END AS name,
                 matched_catalog.parent_item_id,
                 NULLIF(NULLIF(order_item->>'variation_id', ''), '0') AS variant_id,
                 CASE WHEN NULLIF(NULLIF(order_item->>'variation_id', ''), '0') IS NOT NULL
                            AND order_item->>'variation_id' <> '0'
                      THEN NULLIF(order_item->>'name', '') ELSE NULL END AS variant_name
            FROM public.store_orders order_row
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(order_row.line_items) = 'array'
                   THEN order_row.line_items ELSE '[]'::jsonb END
            ) order_item
            JOIN LATERAL (
              SELECT candidate->>'id' AS id, candidate->>'name' AS name,
                     candidate->>'sku' AS sku, candidate->>'product_type' AS product_type, candidate->'payload' AS payload,
                     CASE
                       WHEN lower(COALESCE(candidate->>'product_type', candidate->'payload'->>'type', '')) = 'variation'
                       THEN COALESCE(NULLIF(candidate->'payload'->>'parent_id', ''), candidate->>'id')
                       ELSE candidate->>'id'
                     END AS parent_item_id
                FROM catalog_index
                CROSS JOIN LATERAL jsonb_array_elements(
                  COALESCE(catalog_index.entries -> lower(event.item_id), '[]'::jsonb)
                  || COALESCE(catalog_index.entries -> lower(COALESCE(order_item->>'product_id', event.item_id)), '[]'::jsonb)
                ) candidate
               WHERE lower(candidate->>'id') = lower(COALESCE(order_item->>'product_id', event.item_id))
                  OR candidate = ANY(ARRAY(SELECT jsonb_array_elements(
                       COALESCE(catalog_index.entries -> lower(event.item_id), '[]'::jsonb)
                     )))
               ORDER BY (lower(candidate->>'id') = lower(event.item_id)) DESC
               LIMIT 1
            ) matched_catalog ON true
           WHERE order_row.store_id = event.store_id
             AND order_row.client_order_id = event.client_order_id
             AND product_name.name IS NULL
             AND (
               lower(COALESCE(order_item->>'product_id', '')) IN (
                 lower(event.item_id), lower(matched_catalog.id),
                 lower(COALESCE(matched_catalog.payload->>'id', '')),
                 lower(COALESCE(matched_catalog.payload->>'wordpressId', '')),
                 lower(COALESCE(matched_catalog.payload->>'wordpress_id', '')),
                 lower(COALESCE(matched_catalog.payload->>'product_id', '')),
                 lower(COALESCE(matched_catalog.payload->>'productId', '')),
                 lower(COALESCE(matched_catalog.payload->>'legacy_id', ''))
               )
               OR lower(COALESCE(order_item->>'variation_id', '')) IN (
                 lower(event.item_id), lower(matched_catalog.id),
                 lower(COALESCE(matched_catalog.payload->>'id', '')),
                 lower(COALESCE(matched_catalog.payload->>'wordpressId', '')),
                 lower(COALESCE(matched_catalog.payload->>'wordpress_id', '')),
                 lower(COALESCE(matched_catalog.payload->>'variation_id', '')),
                 lower(COALESCE(matched_catalog.payload->>'legacy_id', ''))
               )
               OR lower(COALESCE(order_item->>'sku', '')) = lower(COALESCE(matched_catalog.sku, ''))
               OR lower(COALESCE(order_item->>'name', '')) = lower(COALESCE(matched_catalog.name, ''))
               OR lower(COALESCE(order_item->>'name', '')) LIKE lower(COALESCE(matched_catalog.name, '')) || ' - %'
               OR lower(COALESCE(order_item->>'name', '')) LIKE lower(COALESCE(matched_catalog.name, '')) || ' %'
             )
           ORDER BY CASE
                      WHEN lower(COALESCE(order_item->>'variation_id', '')) = lower(event.item_id) THEN 0
                      ELSE 1
                    END,
                    CASE
                      WHEN NULLIF(order_item->>'variation_id', '') IS NOT NULL
                       AND order_item->>'variation_id' <> '0' THEN 0
                      ELSE 1
                    END,
                    CASE
                      WHEN order_item->>'quantity' ~ '^[0-9]+([.][0-9]+)?$'
                       AND (order_item->>'quantity')::numeric = event.item_qty THEN 0
                      ELSE 1
                    END,
                    CASE
                      WHEN order_item->>'total' ~ '^-?[0-9]+([.][0-9]+)?$'
                       AND (order_item->>'total')::numeric = event.item_total THEN 0
                      WHEN order_item->>'subtotal' ~ '^-?[0-9]+([.][0-9]+)?$'
                       AND (order_item->>'subtotal')::numeric = event.item_total THEN 0
                      ELSE 1
                    END
           LIMIT 1
        ) order_line_name ON true
       ORDER BY event.created_at DESC, event.id DESC`,
      [storeKey, store.storeCode, store.merchantId, perPage, offset]);
    });
    const [[count], rows] = await Promise.all([countPromise, rowsPromise]);
    return { success: true, data: rows, total: Number(count.total), page, perPage };
  }

  private async ensureSchema(source: ReturnType<MerchantRepository['requireDataSource']>) {
    if (!this.schemaReady) {
      this.schemaReady = this.createSchema(source).catch(error => {
        this.schemaReady = undefined;
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async createSchema(source: ReturnType<MerchantRepository['requireDataSource']>) {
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
    });
  }
}

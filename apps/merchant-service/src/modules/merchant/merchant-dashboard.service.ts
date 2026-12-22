import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { MerchantRepository } from './merchant.repository';

const PERIOD_DAYS: Record<string, number> = { today: 1, '7days': 7, '30days': 30 };

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

@Injectable()
export class MerchantDashboardService {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}

  async stores(merchantId: string) {
    const rows = await this.merchants.requireDataSource().query(`
      SELECT id, store_name AS store_name, store_code AS store_code
        FROM public.stores
       WHERE merchant_id = $1::uuid AND COALESCE(is_deleted, false) = false
         AND upper(status::text) = 'ACTIVE'
       ORDER BY store_name, id`, [merchantId]);
    return { success: true, merchant_id: merchantId, stores: rows };
  }

  async overview(
    merchantId: string,
    requestedStoreId?: string,
    requestedPeriod = 'today',
    requestedStartDate?: string,
    requestedEndDate?: string,
  ) {
    let period = requestedPeriod.toLowerCase();
    const hasStart = Boolean(requestedStartDate?.trim());
    const hasEnd = Boolean(requestedEndDate?.trim());
    if (hasStart !== hasEnd) throw new BadRequestException('start_date and end_date must be provided together');
    const customRange = hasStart && hasEnd;
    if (period === 'custom' && !customRange) {
      throw new BadRequestException('period=custom requires start_date and end_date');
    }
    if (customRange) period = 'custom';
    const days = PERIOD_DAYS[period] ?? (period === 'custom' ? 1 : undefined);
    if (!days) throw new BadRequestException('period must be today, 7days, 30days, or custom');
    const startDate = requestedStartDate?.trim();
    const endDate = requestedEndDate?.trim();
    if (customRange && (!isIsoDate(startDate!) || !isIsoDate(endDate!))) {
      throw new BadRequestException('start_date and end_date must be valid YYYY-MM-DD dates');
    }
    if (customRange && startDate! > endDate!) {
      throw new BadRequestException('start_date must be on or before end_date');
    }
    const storeId = requestedStoreId?.trim() || null;
    const db = this.merchants.requireDataSource();
    if (storeId) {
      const [owned] = await db.query(`SELECT id FROM public.stores WHERE id::text = $1 AND merchant_id = $2::uuid AND COALESCE(is_deleted, false) = false`, [storeId, merchantId]);
      if (!owned) throw new ForbiddenException('Store does not belong to this merchant');
    }
    const params = [merchantId, storeId, startDate || null, endDate || null, days];
    const [plan] = await db.query(`
      SELECT sub.status AS status,
             p.name AS plan_name,
             COALESCE(
               NULLIF(to_jsonb(p)->>'included_stores',''),
               NULLIF(to_jsonb(p)->>'stores_limit',''),
               NULLIF(to_jsonb(p)->>'includedStores',''),
               '0'
             )::int AS total_stores_allowed,
             COALESCE(
               to_jsonb(sub)->>'renewal_date',
               to_jsonb(sub)->>'renewalDate',
               to_jsonb(sub)->>'current_period_end',
               to_jsonb(sub)->>'currentPeriodEnd'
             ) AS renewal_date
        FROM public.subscriptions sub
        LEFT JOIN public.plans p
          ON p.id::text = COALESCE(to_jsonb(sub)->>'plan_id', to_jsonb(sub)->>'planId')
       WHERE COALESCE(to_jsonb(sub)->>'merchant_id', to_jsonb(sub)->>'merchantId') = $1
         AND upper(COALESCE(to_jsonb(sub)->>'status','')) IN ('ACTIVE','TRIAL','TRIALING')
         AND NOT (
           COALESCE(to_jsonb(sub)->>'renewal_date', to_jsonb(sub)->>'renewalDate',
                    to_jsonb(sub)->>'current_period_end', to_jsonb(sub)->>'currentPeriodEnd') IS NOT NULL
           AND COALESCE(to_jsonb(sub)->>'renewal_date', to_jsonb(sub)->>'renewalDate',
                        to_jsonb(sub)->>'current_period_end', to_jsonb(sub)->>'currentPeriodEnd')::timestamptz <= now()
         )
       ORDER BY COALESCE(to_jsonb(sub)->>'created_at', to_jsonb(sub)->>'createdAt')::timestamptz DESC NULLS LAST
       LIMIT 1`, [merchantId]);
    const [storeUsage] = await db.query(`
      SELECT COUNT(*)::int AS enrolled_stores
        FROM public.stores
       WHERE merchant_id=$1::uuid AND COALESCE(is_deleted,false)=false`, [merchantId]);
    const [summary] = await db.query(`
      WITH scoped_orders AS (
        SELECT o.* FROM public.store_orders o
        JOIN public.stores s ON s.id = o.store_id AND s.merchant_id = $1::uuid
         WHERE ($2::text IS NULL OR o.store_id::text = $2)
           AND (($3::date IS NOT NULL AND o.created_at >= $3::date AND o.created_at < ($4::date + interval '1 day'))
             OR ($3::date IS NULL AND o.created_at >= date_trunc('day', now()) - (($5::int - 1) * interval '1 day')))
      )
      SELECT (SELECT COUNT(*)::int FROM public.stores s WHERE s.merchant_id = $1::uuid AND COALESCE(s.is_deleted,false)=false AND upper(s.status::text)='ACTIVE' AND ($2::text IS NULL OR s.id::text=$2)) AS stores,
             (SELECT COUNT(DISTINCT es.employee_id)::int FROM public.employee_stores es JOIN public.stores s ON s.id::text=es.store_id::text WHERE s.merchant_id=$1::uuid AND ($2::text IS NULL OR s.id::text=$2) AND COALESCE(to_jsonb(es)->>'status','ACTIVE')='ACTIVE') AS employees,
             COUNT(*)::int AS orders,
             COALESCE(SUM(o.total) FILTER (WHERE lower(o.status) IN ('completed','processing')),0)::numeric(14,2)::text AS sales
        FROM scoped_orders o`, params);
    const recentOrders = await db.query(`
      SELECT o.order_number AS order_number, o.store_id AS store_id, s.store_name AS store_name,
             o.customer_name AS customer_name, o.total::numeric(14,2)::text AS total,
             o.status, o.created_at AS created_at
        FROM public.store_orders o JOIN public.stores s ON s.id=o.store_id AND s.merchant_id=$1::uuid
       WHERE ($2::text IS NULL OR o.store_id::text=$2)
         AND (($3::date IS NOT NULL AND o.created_at >= $3::date AND o.created_at < ($4::date + interval '1 day'))
           OR ($3::date IS NULL AND o.created_at >= date_trunc('day', now()) - (($5::int - 1) * interval '1 day')))
       ORDER BY o.created_at DESC LIMIT 10`, params);
    const roles = await db.query(`
      SELECT rt.id AS role_template_id,
             COALESCE(mrt.name, rt.name, 'Role') AS name,
             COUNT(DISTINCT srt.store_id)::int AS stores_enabled
        FROM public.store_role_templates srt
        JOIN public.stores s ON s.id=srt.store_id AND s.merchant_id=$1::uuid
        JOIN public.role_templates rt ON rt.id=srt.role_template_id
        LEFT JOIN public.merchant_role_templates mrt
          ON mrt.merchant_id=$1::uuid AND mrt.source_role_template_id=rt.id
         AND upper(mrt.status)='ACTIVE'
       WHERE srt.enabled=true AND upper(srt.status)='ACTIVE'
         AND upper(rt.status::text)='ACTIVE'
         AND COALESCE(s.is_deleted,false)=false
         AND ($2::text IS NULL OR s.id::text=$2)
       GROUP BY rt.id, COALESCE(mrt.name, rt.name, 'Role')
       ORDER BY name, rt.id`, [merchantId, storeId]);
    const topProducts = await db.query(`
      SELECT item->>'product_id' AS product_id, COALESCE(item->>'name', item->>'product_name', 'Unknown product') AS name,
             SUM(COALESCE(NULLIF(item->>'quantity','')::numeric,0))::numeric(14,2)::text AS units,
             SUM(COALESCE(NULLIF(item->>'total','')::numeric, NULLIF(item->>'subtotal','')::numeric,0))::numeric(14,2)::text AS revenue
        FROM public.store_orders o JOIN public.stores s ON s.id=o.store_id AND s.merchant_id=$1::uuid
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.line_items,'[]'::jsonb)) item
       WHERE ($2::text IS NULL OR o.store_id::text=$2)
         AND (($3::date IS NOT NULL AND o.created_at >= $3::date AND o.created_at < ($4::date + interval '1 day'))
           OR ($3::date IS NULL AND o.created_at >= date_trunc('day', now()) - (($5::int - 1) * interval '1 day')))
         AND lower(o.status) IN ('completed','processing')
       GROUP BY 1,2 ORDER BY SUM(COALESCE(NULLIF(item->>'quantity','')::numeric,0)) DESC LIMIT 5`, params);
    const topCategories = await db.query(`
      WITH scoped_orders AS (
        SELECT o.store_id, o.line_items
          FROM public.store_orders o
          JOIN public.stores s ON s.id=o.store_id AND s.merchant_id=$1::uuid
         WHERE ($2::text IS NULL OR o.store_id::text=$2)
           AND (($3::date IS NOT NULL AND o.created_at >= $3::date AND o.created_at < ($4::date + interval '1 day'))
             OR ($3::date IS NULL AND o.created_at >= date_trunc('day', now()) - (($5::int - 1) * interval '1 day')))
           AND lower(o.status) IN ('completed','processing')
      ),
      catalog_products AS (
        SELECT catalog.store_id, catalog.id::text AS row_id,
               catalog.payload->>'id' AS product_id,
               catalog.payload->>'wordpress_id' AS wordpress_id,
               CASE
                 WHEN jsonb_typeof(catalog.payload->'categories') = 'array'
                   AND jsonb_array_length(catalog.payload->'categories') > 0 THEN catalog.payload->'categories'
                 WHEN NULLIF(catalog.payload->>'categoryId', '') IS NOT NULL THEN
                   jsonb_build_array(jsonb_build_object(
                     'id', catalog.payload->>'categoryId',
                     'name', NULLIF(catalog.payload->>'categoryName', '')
                   ))
                 ELSE '[]'::jsonb
               END AS categories
          FROM public.store_product_items catalog
         WHERE COALESCE(catalog.is_deleted, false) = false
           AND EXISTS (SELECT 1 FROM scoped_orders so WHERE so.store_id = catalog.store_id)
      ),
      category_sales AS (
        SELECT COALESCE(category->>'name', resolved_category.name, category->>'slug', 'Uncategorized') AS name,
               SUM(COALESCE(NULLIF(item->>'quantity','')::numeric,0))::numeric(14,2) AS units
          FROM scoped_orders o
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.line_items,'[]'::jsonb)) item
          LEFT JOIN catalog_products catalog_product
            ON catalog_product.store_id = o.store_id
           AND (
             catalog_product.product_id = COALESCE(item->>'product_id', item->>'productId', item->>'id')
             OR catalog_product.wordpress_id = COALESCE(item->>'product_id', item->>'productId', item->>'id')
             OR catalog_product.row_id = COALESCE(item->>'product_id', item->>'productId', item->>'id')
           )
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(item->'categories') = 'array' AND jsonb_array_length(item->'categories') > 0 THEN item->'categories'
            WHEN jsonb_typeof(catalog_product.categories) = 'array' AND jsonb_array_length(catalog_product.categories) > 0 THEN catalog_product.categories
            ELSE '[{"name":"Uncategorized"}]'::jsonb
          END
        ) category
        LEFT JOIN LATERAL (
          SELECT catalog_category.name
            FROM public.store_product_categories catalog_category
           WHERE catalog_category.store_id = o.store_id
             AND COALESCE(catalog_category.is_deleted, false) = false
             AND (
               catalog_category.id::text = category->>'id'
               OR catalog_category.payload->>'wordpressId' = category->>'id'
               OR catalog_category.payload->>'wordpress_id' = category->>'id'
               OR catalog_category.payload->>'woocommerce_id' = category->>'id'
             )
           ORDER BY catalog_category.id
           LIMIT 1
        ) resolved_category ON true
         GROUP BY 1
      )
      SELECT name, units::text AS units
        FROM category_sales
       ORDER BY category_sales.units DESC, name ASC
       LIMIT 5`, params);
    const shift = storeId ? null : (await db.query(`
      SELECT sh.id AS shift_id, sh.store_id AS store_id, s.store_name AS store_name, sh.opened_at AS started_at,
             sh.created_by AS opened_by,
             COALESCE(NULLIF(opening.meta_value #>> '{}','')::numeric, 0)::numeric(14,2)::text AS opening_cash,
             COALESCE(shift_sales.orders, 0)::int AS orders,
             COALESCE(shift_sales.sales, 0)::numeric(14,2)::text AS sales
        FROM public.pos_shifts sh JOIN public.stores s ON s.id::text=sh.store_id AND s.merchant_id=$1::uuid
        LEFT JOIN LATERAL (
          SELECT meta_value FROM public.pos_shift_meta
           WHERE shift_id=sh.id AND meta_name IN ('opening_cash','opening_balance') AND status='ACTIVE'
           ORDER BY id LIMIT 1
        ) opening ON true
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS orders, COALESCE(SUM(o.total),0) AS sales
            FROM public.store_orders o
           WHERE o.store_id::text=sh.store_id AND (o.shift_id=sh.id OR o.local_shift_id=sh.id)
             AND lower(o.status)='completed'
        ) shift_sales ON true
       WHERE upper(COALESCE(to_jsonb(sh)->>'status','OPEN')) IN ('OPEN','IN_PROGRESS')
       ORDER BY sh.opened_at DESC LIMIT 1`, [merchantId]))[0] || null;
    return {
      success: true, merchant_id: merchantId, store_id: storeId, period,
      date_range: customRange ? { start_date: startDate, end_date: endDate } : null,
      metrics: { stores: Number(summary.stores), employees: Number(summary.employees), sales: Number(summary.sales), orders: Number(summary.orders) },
      subscription_plan: plan ? {
        status: plan.status,
        plan_name: plan.plan_name,
        total_stores_allowed: Number(plan.total_stores_allowed),
        store_limit: Number(plan.total_stores_allowed),
        enrolled_stores: Number(storeUsage.enrolled_stores),
        renewal_date: plan.renewal_date,
      } : null,
      roles_count: roles.length,
      roles: roles.map((role: { role_template_id: string; name: string; stores_enabled: number }) => ({
        role_template_id: role.role_template_id,
        name: role.name,
        stores_enabled: Number(role.stores_enabled),
      })),
      recent_orders: recentOrders,
      current_shift: shift,
      top_products: topProducts,
      top_categories: topCategories,
    };
  }
}

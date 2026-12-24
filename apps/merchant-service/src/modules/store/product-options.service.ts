import { Inject, Injectable } from '@nestjs/common';
import { MerchantRepository } from '../merchant/merchant.repository';
import { readPosConfigDocument } from '../store-pos-configuration/store-pos-config-document';

@Injectable()
export class ProductOptionsService {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchantRepository: MerchantRepository,
  ) {}

  /** Returns catalog options using PCH's store scoped catalog records. */
  async getForStore(merchantId: string, storeId: string, attributeNames?: readonly string[]) {
    const db = this.merchantRepository.requireDataSource();
    const rows = await db.query(
      `SELECT id::text AS id, name, slug, parent::text AS parent, payload
         FROM public.store_product_categories
        WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false
        ORDER BY name, id`,
      [storeId],
    );
    const productCountRows = await db.query(
      `SELECT category_id, COUNT(DISTINCT product_id)::int AS products_count
         FROM (
           SELECT product.id AS product_id,
                  COALESCE(linked_category.value->>'id', linked_category.value #>> '{}') AS category_id
             FROM public.store_product_items AS product
             CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(product.payload->'categories') = 'array'
                    THEN product.payload->'categories' ELSE '[]'::jsonb END
             ) AS linked_category(value)
            WHERE product.store_id = $1::uuid
              AND COALESCE(product.is_deleted, false) = false
         ) AS product_categories
        WHERE category_id IS NOT NULL AND category_id <> ''
        GROUP BY category_id`,
      [storeId],
    );
    const productCounts = new Map<string, number>();
    for (const row of productCountRows as Array<Record<string, unknown>>) {
      productCounts.set(String(row.category_id), Number(row.products_count) || 0);
    }
    const categories = rows.map((row: Record<string, any>) => {
      const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? row.payload
        : {};
      return {
        ...payload,
        id: String(row.id),
        name: String(row.name ?? ''),
        slug: String(row.slug ?? ''),
        parent: row.parent ? String(row.parent) : '0',
        count: productCounts.get(String(row.id)) ?? 0,
        products_count: productCounts.get(String(row.id)) ?? 0,
      };
    });
    const taxClasses = new Set<string>();
    for (const category of categories) {
      const value = String(category.pos_tax_class ?? '').trim();
      if (value) taxClasses.add(value);
    }
    const taxConfiguration = await readPosConfigDocument(db, storeId, 'currency_taxes');
    const syncedTaxClasses: Array<Record<string, unknown>> = Array.isArray(taxConfiguration?.taxClasses)
      ? taxConfiguration.taxClasses.filter((item: unknown) => item && typeof item === 'object')
      : [];
    const taxOptions = [...taxClasses].map((value) => {
      const matches = syncedTaxClasses.filter(item =>
        String(item.slug ?? '').toLowerCase() === value.toLowerCase()
        || String(item.name ?? '').toLowerCase() === value.toLowerCase());
      const matched = matches.find(item => item.slug === value || item.name === value)
        ?? (matches.length === 1 ? matches[0] : undefined);
      const rate = matched?.rate;
      return { name: value, slug: value, rate: rate != null && String(rate).trim() !== '' && Number.isFinite(Number(rate)) ? Number(rate) : null };
    });

    const tagRows = await db.query(
      `SELECT id::text AS id, name, slug, payload
         FROM public.store_product_tags
        WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false
        ORDER BY name, id`,
      [storeId],
    );
    const tags = tagRows.map((row: Record<string, any>) => ({
      ...(row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : {}),
      id: String(row.id),
      name: String(row.name ?? ''),
      slug: String(row.slug ?? ''),
    }));
    const attributeRows = await db.query(
      `SELECT a.id::text AS id, a.name, a.slug, a.status,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'id', t.id::text, 'name', t.name, 'slug', t.slug,
                  'description', t.description, 'menu_order', t.menu_order
                ) ORDER BY t.menu_order, t.name, t.id)
                FROM public.store_product_attribute_terms t WHERE t.attribute_id = a.id
              ), '[]'::jsonb) AS terms
         FROM public.store_product_attributes a
        WHERE a.store_id = $1::uuid
          ${attributeNames ? 'AND lower(btrim(a.name)) = ANY($2::text[])' : ''}
        ORDER BY a.name, a.id`,
      attributeNames ? [storeId, attributeNames.map(name => name.trim().toLowerCase())] : [storeId],
    );
    const attributes = attributeRows.map((row: Record<string, any>) => ({
      id: String(row.id),
      name: String(row.name ?? ''),
      slug: String(row.slug ?? ''),
      type: 'select',
      status: row.status,
      terms: Array.isArray(row.terms) ? row.terms : [],
    }));
    return {
      success: true,
      merchant_id: merchantId,
      store_id: storeId,
      categories,
      tags,
      tax_classes: taxOptions,
      attributes,
      source: 'pch',
    };
  }
}

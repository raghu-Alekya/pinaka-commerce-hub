import { BadGatewayException, BadRequestException, Inject, Injectable } from '@nestjs/common';
import { MerchantRepository } from '../merchant/merchant.repository';

@Injectable()
export class ProductOptionsService {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchantRepository: MerchantRepository,
  ) {}


  async collect(params: { wordpressUrl: string; wordpressJwt: string }, path: string): Promise<unknown[]> {
    const baseUrl = params.wordpressUrl?.trim().replace(/\/+$/, '');
    const token = params.wordpressJwt?.trim();
    const resource = path.trim().replace(/^\/+/, '');
    if (!baseUrl || !token || !resource) throw new BadRequestException('WordPress URL, JWT, and resource path are required');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/wp-json/wc/v3/${resource}?per_page=100&page=1`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      throw new BadGatewayException(`WordPress request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new BadGatewayException(`WordPress returned HTTP ${response.status} for ${resource}`);
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) throw new BadGatewayException('WordPress returned an invalid collection response');
    return payload;
  }

  /** Returns catalog options using PCH's store scoped catalog records. */
  async getForStore(merchantId: string, storeId: string) {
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

    // Tags and attributes remain optional locally synced options. They are read
    // from PCH's store cache; this endpoint never contacts the website connection.
    const [cached] = await db.query(
      `SELECT tags, attributes FROM public.store_categories
        WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [storeId],
    );
    return {
      success: true,
      merchant_id: merchantId,
      store_id: storeId,
      categories,
      tags: Array.isArray(cached?.tags) ? cached.tags : [],
      tax_classes: [
        { name: 'Standard', slug: '' },
        ...[...taxClasses].map((value) => ({ name: value, slug: value })),
      ],
      attributes: Array.isArray(cached?.attributes) ? cached.attributes : [],
      source: 'pch',
    };
  }
}

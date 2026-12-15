import { Inject, Injectable } from '@nestjs/common';
import { MerchantRepository } from '../merchant/merchant.repository';

@Injectable()
export class ProductOptionsService {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchantRepository: MerchantRepository,
  ) {}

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

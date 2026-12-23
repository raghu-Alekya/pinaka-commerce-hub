import { Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe } from '@nestjs/common';
import { MerchantRepository } from '../../merchant/merchant.repository';
import { ProductCategoryEntity } from '../../../entities/product-category.entity';
import { ProductEntity } from '../../../entities/product.entity';
import { ProductTagEntity } from '../../../entities/product-tag.entity';
import { readPosConfigDocument } from '../../store-pos-configuration/store-pos-config-document';

@Controller([
  'api/v1/stores/:storeId/menu-catalog',
  'connector/api/v1/stores/:storeId/menu-catalog',
  'stores/:storeId/menu-catalog',
])
export class StoreProductCatalogController {
  constructor(
    @Inject(MerchantRepository) private readonly merchantRepository: MerchantRepository,
  ) {}

  @Get()
  async getCatalog(
    @Param('storeId', ParseUUIDPipe) storeId: string,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const source = this.merchantRepository.requireDataSource();
    const [categoryRows, productRows, tagRows, currencyTaxes] = await Promise.all([
      source.getRepository(ProductCategoryEntity).find({ where: { storeId: store.id, isDeleted: false }, order: { createdAt: 'ASC' } }),
      source.getRepository(ProductEntity).find({ where: { storeId: store.id, isDeleted: false }, order: { createdAt: 'ASC' } }),
      source.getRepository(ProductTagEntity).find({ where: { storeId: store.id, isDeleted: false }, order: { createdAt: 'ASC' } }),
      readPosConfigDocument(source, store.id, 'currency_taxes'),
    ]);
    const currency = String(currencyTaxes?.currency || store.currency || 'USD').toUpperCase();
    const currencySymbol = String(currencyTaxes?.currencySymbol || currencyTaxes?.currency_symbol || ({ USD: '$', INR: '₹', EUR: '€', GBP: '£', CAD: 'C$', AUD: 'A$' } as Record<string, string>)[currency] || '$');
    const categories = categoryRows.map((row) => ({ ...row.payload, id: row.id, name: row.categoryName, slug: row.slug ?? '', parent: row.parentCategoryId ?? 0 }));
    const tags = tagRows.map((row) => ({ ...row.payload, id: row.id, name: row.tagName, slug: row.slug ?? '' }));
    const categoryById = new Map(categories.map((category) => [String(category.id), category]));
    const tagById = new Map(tags.map((tag) => [String(tag.id), tag]));
    const products = productRows.map((row) => {
      const payload = row.payload ?? {};
      const linkedCategories = Array.isArray(payload.categories) ? payload.categories.map((value: unknown) => {
        const id = String(value && typeof value === 'object' ? (value as { id?: unknown }).id ?? '' : value);
        return categoryById.get(id) ?? value;
      }) : [];
      const linkedTags = Array.isArray(payload.tags) ? payload.tags.map((value: unknown) => {
        const id = String(value && typeof value === 'object' ? (value as { id?: unknown }).id ?? '' : value);
        return tagById.get(id) ?? value;
      }) : [];
      const firstCategory = linkedCategories[0] as { id?: unknown; name?: unknown } | undefined;
      const firstImage = Array.isArray(payload.images) ? payload.images[0] as { src?: unknown } | undefined : undefined;
      return { ...payload, id: row.id, name: row.name, slug: row.slug ?? '', sku: row.sku ?? '',
        is_veg: payload.is_veg === true || payload.is_veg === 1 || ['true', 'yes', '1'].includes(String(payload.is_veg).trim().toLowerCase())
          ? true : payload.is_veg === false || payload.is_veg === 0 || ['false', 'no', '0'].includes(String(payload.is_veg).trim().toLowerCase()) ? false : null,
        type: row.productType, status: row.status, price: payload.price ?? row.salePrice ?? row.regularPrice,
        regular_price: payload.regular_price ?? row.regularPrice, sale_price: payload.sale_price ?? row.salePrice ?? '',
        currency, currency_symbol: currencySymbol, currencySymbol,
        categories: linkedCategories, tags: linkedTags, categoryId: firstCategory?.id ?? '',
        category: firstCategory?.name ?? '', image: firstImage?.src ?? null };
    });
    return {
      success: true,
      storeId: store.id,
      merchantId: store.merchantId,
      currency,
      currency_symbol: currencySymbol,
      currencySymbol,
      currency_taxes_configured: currencyTaxes?.taxEnabled === true && Boolean(currencyTaxes?.currency)
        && (currencyTaxes?.defaultTaxRate != null || Array.isArray(currencyTaxes?.taxClasses)),
      categoryCount: categories.length,
      productCount: products.length,
      categories,
      categoriesWithTax: null,
      products,
      tags,
    };
  }
}

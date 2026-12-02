
import {
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { ProductEntity } from '../../../entities/product.entity';
import { ProductRepository } from './product.repository';
import {
  CreateProductDto,
  UpdateProductDto,
} from './product.dto';

@Injectable()
export class ProductService {
  constructor(
    @Inject(ProductRepository)
    private readonly productRepository: ProductRepository,
  ) {}

  // Create product
  async create(storeId: string, dto: CreateProductDto, createdBy: string) {
    return this.toProductResponse(await this.productRepository.create(storeId, dto, createdBy));
  }

  private async toProductResponse(product: ProductEntity) {
    const dto: UpdateProductDto = product.payload;
    const storeId = product.storeId;
    const taxonomy = dto.categories?.length || dto.tags?.length
      ? await this.productRepository.getCatalogTaxonomies(storeId)
      : { categories: [], tags: [] };
    const withTaxonomyDetails = (terms: Record<string, unknown>[] = [], saved: Record<string, unknown>[]) => {
      const byId = new Map(saved.map(term => [String(term.id), term]));
      return terms.map(term => {
        const match = byId.get(String(term.id));
        return { id: term.id, name: match?.name ?? term.name ?? '', slug: match?.slug ?? term.slug ?? '' };
      });
    };
    const created = product.createdAt.toISOString().slice(0, 19);
    const modified = (product.updatedAt ?? product.createdAt).toISOString().slice(0, 19);
    const regularPrice = dto.regular_price ?? (Number(product.regularPrice) ? product.regularPrice : '');
    const salePrice = dto.sale_price ?? product.salePrice ?? '';
    const status = ['active', 'publish'].includes(product.status.toLowerCase()) ? 'active' : 'inactive';
    const saleFrom = dto.date_on_sale_from_gmt ?? dto.date_on_sale_from;
    const saleTo = dto.date_on_sale_to_gmt ?? dto.date_on_sale_to;
    const now = Date.now();
    const onSale = Boolean(regularPrice && salePrice && Number(salePrice) < Number(regularPrice)
      && (!saleFrom || Date.parse(saleFrom) <= now) && (!saleTo || Date.parse(saleTo) >= now));
    const price = onSale ? salePrice : regularPrice;
    const collection = `/api/v1/stores/${storeId}/products`;
    const virtual = dto.virtual ?? false;
    const taxStatus = dto.tax_status ?? 'taxable';
    const backorders = dto.backorders ?? 'no';
    const manageStock = dto.manage_stock ?? false;
    const stockQuantity = manageStock ? (dto.stock_quantity ?? null) : null;
    const attributes = (dto.attributes ?? []).map(attribute => ({
      id: 0, slug: '', position: 0, visible: true, variation: false, options: [], ...attribute,
    }));

    return {
      id: product.id,
      name: product.name,
      created_by: product.createdBy ?? null,
      updated_by: product.updatedBy ?? null,
      slug: product.slug,
      permalink: '',
      date_created: created,
      date_created_gmt: created,
      date_modified: modified,
      date_modified_gmt: modified,
      type: product.productType,
      status,
      featured: dto.featured ?? false,
      catalog_visibility: dto.catalog_visibility ?? 'visible',
      description: dto.description ?? '',
      short_description: dto.short_description ?? '',
      sku: product.sku ?? '',
      global_unique_id: dto.global_unique_id ?? '',
      price,
      regular_price: regularPrice,
      sale_price: salePrice,
      date_on_sale_from: dto.date_on_sale_from ?? null,
      date_on_sale_from_gmt: saleFrom ?? null,
      date_on_sale_to: dto.date_on_sale_to ?? null,
      date_on_sale_to_gmt: saleTo ?? null,
      on_sale: onSale,
      purchasable: status === 'active' && price !== '' && product.productType !== 'external',
      total_sales: 0,
      virtual,
      downloadable: dto.downloadable ?? false,
      downloads: dto.downloads ?? [],
      download_limit: dto.download_limit ?? -1,
      download_expiry: dto.download_expiry ?? -1,
      external_url: dto.external_url ?? '',
      button_text: dto.button_text ?? '',
      tax_status: taxStatus,
      tax_class: dto.tax_class ?? '',
      manage_stock: manageStock,
      stock_quantity: stockQuantity,
      stock_status: dto.stock_status ?? 'instock',
      backorders,
      backorders_allowed: backorders !== 'no',
      backordered: backorders !== 'no' && stockQuantity !== null && stockQuantity < 1,
      sold_individually: dto.sold_individually ?? false,
      weight: dto.weight ?? '',
      dimensions: { length: '', width: '', height: '', ...dto.dimensions },
      shipping_required: !virtual,
      shipping_taxable: !virtual && taxStatus !== 'none',
      shipping_class: dto.shipping_class ?? '',
      shipping_class_id: dto.shipping_class_id ?? 0,
      reviews_allowed: dto.reviews_allowed ?? true,
      average_rating: '0.00',
      rating_count: 0,
      upsell_ids: dto.upsell_ids ?? [],
      cross_sell_ids: dto.cross_sell_ids ?? [],
      parent_id: dto.parent_id ?? 0,
      purchase_note: dto.purchase_note ?? '',
      categories: withTaxonomyDetails(dto.categories, taxonomy.categories),
      brands: dto.brands ?? [],
      tags: withTaxonomyDetails(dto.tags, taxonomy.tags),
      images: (dto.images ?? []).map(image => ({ srcset: '', sizes: '', thumbnail: image.src ?? '', ...image })),
      attributes,
      default_attributes: dto.default_attributes ?? [],
      variations: Array.isArray(dto.variations) ? dto.variations.flatMap(variation => variation?.id ? [variation.id] : []) : [],
      grouped_products: dto.grouped_products ?? [],
      menu_order: dto.menu_order ?? 0,
      price_html: price === '' ? '' : `<span class="woocommerce-Price-amount amount">${price}</span>`,
      related_ids: [],
      meta_data: dto.meta_data ?? [],
      has_options: product.productType === 'variable',
      post_password: dto.post_password ?? '',
      permalink_template: '',
      generated_slug: product.slug,
      _links: {
        self: [{ href: `${collection}/${product.id}` }],
        collection: [{ href: collection }],
      },
    };
  }

  // Get products for one store, one page at a time.
  async findAll(storeId: string, page = 1, limit = 10) {
    const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
    const safeLimit = Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 100)
      : 10;
    return this.productRepository.findAll(storeId, safePage, safeLimit);
  }

  // Get product by ID
  async findOne(storeId: string, productId: string) {
    const product = await this.productRepository.findOne(
      storeId,
      productId,
    );

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    return product;
  }

  // Update product
  async update(
    storeId: string,
    productId: string,
    dto: UpdateProductDto,
    updatedBy: string,
  ) {
    const product = await this.productRepository.update(storeId, productId, dto, updatedBy);
    if (!product) throw new NotFoundException('Product not found');
    return this.toProductResponse(product);
  }

  async removeVariation(storeId: string, productId: string, variationId: string, merchantId?: string) {
    if (!(await this.productRepository.deleteVariation(storeId, productId, variationId, merchantId))) {
      throw new NotFoundException('Product variation not found');
    }
    return { success: true, message: 'Product variation deleted successfully' };
  }

  // Delete product (soft delete)
  async remove(storeId: string, productId: string) {
    await this.findOne(storeId, productId);

    await this.productRepository.softDelete(
      storeId,
      productId,
    );

    return {
      message: 'Product deleted successfully',
    };
  }
}


import {
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { ProductEntity } from '../../../entities/product.entity';
import { ProductRepository } from './product.repository';
import {
  BulkUpdateProductsDto,
  CreateProductDto,
  UpdateProductDto,
} from './product.dto';

const productFieldOrder = [
  'id', 'is_variant', 'is_combo', 'in_stock', 'is_veg',
  'name', 'slug', 'permalink', 'date_created', 'date_created_gmt',
  'date_modified', 'date_modified_gmt', 'type', 'status', 'featured',
  'catalog_visibility', 'description', 'short_description', 'sku', 'price',
  'regular_price', 'sale_price', 'date_on_sale_from', 'date_on_sale_from_gmt', 'date_on_sale_to',
  'date_on_sale_to_gmt', 'on_sale', 'purchasable', 'total_sales', 'virtual',
  'downloadable', 'downloads', 'download_limit', 'download_expiry', 'external_url',
  'button_text', 'tax_status', 'tax_class', 'manage_stock', 'stock_quantity',
  'backorders', 'backorders_allowed', 'backordered', 'low_stock_amount', 'sold_individually',
  'weight', 'dimensions', 'shipping_required', 'shipping_taxable', 'shipping_class',
  'shipping_class_id', 'reviews_allowed', 'average_rating', 'rating_count', 'upsell_ids',
  'cross_sell_ids', 'parent_id', 'purchase_note', 'categories', 'brands',
  'tags', 'images', 'attributes', 'default_attributes', 'variations',
  'grouped_products', 'menu_order', 'price_html', 'related_ids', 'meta_data',
  'stock_status', 'has_options', 'post_password', 'global_unique_id', 'customs_commodity_code',
  'customs_country_of_origin', 'customs_description', '_links',
];

function orderProductResponse(payload: Record<string, unknown>, fields = productFieldOrder) {
  const ordered = Object.fromEntries(fields.filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]));
  return { ...ordered, ...payload };
}

@Injectable()
export class ProductService {
  constructor(
    @Inject(ProductRepository)
    private readonly productRepository: ProductRepository,
  ) {}

  // Create product
  async create(storeId: string, dto: CreateProductDto, createdBy: string) {
    const product = await this.productRepository.create(storeId, dto, createdBy, item => this.toProductResponse(item));
    return this.formatProductResponse(product);
  }

  private async formatProductResponse(product: ProductEntity) {
    if (product.productType === 'simple') return orderProductResponse(product.payload);

    const parent = await this.toProductResponse(product);
    if (product.productType !== 'variable') return parent;

    const savedVariations: NonNullable<UpdateProductDto['variations']> = Array.isArray(product.payload.variations)
      ? product.payload.variations
      : [];
    const variationDetails = await Promise.all(savedVariations.filter(variation => variation?.id).map(async variation => {
      const options = (variation.attributes ?? []).map(attribute => attribute.option)
        .filter((option): option is string => typeof option === 'string' && option !== '');
      const name = options.length ? product.name + ' - ' + options.join(' / ') : product.name;
      const slugSuffix = options.join('-').normalize('NFKC').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
      const detail = await this.toProductResponse({
        ...product,
        id: variation.id!,
        name,
        slug: slugSuffix ? (product.slug || '') + '-' + slugSuffix : product.slug,
        productType: 'simple',
        sku: variation.sku ?? null,
        status: product.status.toLowerCase() === 'inactive' ? 'inactive' : (variation.status ?? 'active'),
        regularPrice: variation.regular_price ?? '0',
        salePrice: variation.sale_price ?? null,
        payload: {
          ...variation,
          attributes: [],
          tax_status: variation.useParentTax === false ? (variation.tax_status ?? parent.tax_status) : parent.tax_status,
          tax_class: variation.useParentTax === false ? (variation.tax_class ?? parent.tax_class) : parent.tax_class,
          virtual: parent.virtual,
          images: variation.image ? [variation.image] : [],
        },
      });
      const { is_variant, is_combo, in_stock, is_veg, ...fields } = detail;
      return {
        ...fields,
        parent_id: product.id,
        categories: parent.categories,
        tags: parent.tags,
        _links: { self: [], collection: parent._links.self },
        selected_attributes: variation.attributes ?? [],
        useParentTax: variation.useParentTax !== false,
        useParentSku: variation.useParentSku === true,
        useParentImage: variation.useParentImage === true,
      };
    }));
    const activeVariations = variationDetails.filter(variation => variation.status === 'active');
    const prices = activeVariations.map(variation => variation.price)
      .filter(price => /^\d+(?:\.\d+)?$/.test(price))
      .sort((left, right) => Number(left) - Number(right));
    const price = prices[0] ?? parent.price;
    const highest = prices.at(-1);
    const stockStatus = product.payload.stock_status ?? (
      activeVariations.some(variation => variation.stock_status === 'instock') ? 'instock'
        : activeVariations.some(variation => variation.stock_status === 'onbackorder') ? 'onbackorder' : 'outofstock'
    );
    return orderProductResponse({
      ...parent,
      price,
      price_html: price === '' ? '' : '<span class="woocommerce-Price-amount amount">' + price
        + (highest && Number(highest) !== Number(price) ? ' &ndash; ' + highest : '') + '</span>',
      on_sale: parent.on_sale || activeVariations.some(variation => variation.on_sale),
      purchasable: parent.status === 'active' && price !== '',
      stock_status: stockStatus,
      in_stock: stockStatus === 'outofstock' ? 'No' : 'Yes',
      variation_details: variationDetails.map(variation => orderProductResponse(variation)),
    });
  }

  private async toProductResponse(product: ProductEntity) {
    const dto: UpdateProductDto = product.payload;
    const storeId = product.storeId;
    const taxonomy = dto.categories?.length || dto.tags?.length || dto.attributes?.length
      ? await this.productRepository.getCatalogTaxonomies(storeId, dto)
      : { categories: [], tags: [], attributes: [] };
    const withTaxonomyDetails = (terms: Record<string, unknown>[] = [], saved: Record<string, unknown>[]) => {
      const byId = new Map(saved.map(term => [String(term.id).toLowerCase(), term]));
      return terms.map(term => {
        const match = term.id == null ? undefined : byId.get(String(term.id).toLowerCase());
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
    const stockStatus = dto.stock_status ?? (dto.in_stock === 'No' ? 'outofstock' : 'instock');
    const attributeDetails = withTaxonomyDetails(dto.attributes, taxonomy.attributes);
    const attributes = (dto.attributes ?? []).map((attribute, index) => ({
      id: 0, position: 0, visible: true, variation: false, options: [], ...attribute,
      name: attributeDetails[index].name,
      slug: attributeDetails[index].slug,
    }));

    return {
      id: product.id,
      is_variant: product.productType === 'variable' ? 'Yes' : 'No',
      ...(['simple', 'variable'].includes(product.productType) ? {
        is_combo: dto.is_combo ?? 'No',
        in_stock: stockStatus === 'outofstock' ? 'No' : 'Yes',
        is_veg: dto.is_veg ?? null,
        low_stock_amount: dto.low_stock_amount ?? null,
        customs_commodity_code: dto.customs_commodity_code ?? null,
        customs_country_of_origin: dto.customs_country_of_origin ?? null,
        customs_description: dto.customs_description ?? null,
      } : {}),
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
      stock_status: stockStatus,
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

  // Get a page of products, or the full matching catalog when all=true.
  async findAll(storeId: string, page = 1, limit = 10, all = false, search = '') {
    const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
    const safeLimit = Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 10000)
      : 10;
    return this.productRepository.findAll(storeId, safePage, safeLimit, all, search);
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
  async bulkUpdate(storeId: string, dto: BulkUpdateProductsDto, updatedBy: string) {
    return this.productRepository.bulkUpdate(storeId, dto, updatedBy);
  }

  // Update product
  async update(
    storeId: string,
    productId: string,
    dto: UpdateProductDto,
    updatedBy: string,
  ) {
    const product = await this.productRepository.update(storeId, productId, dto, updatedBy, item => this.toProductResponse(item));
    if (!product) throw new NotFoundException('Product not found');
    return this.formatProductResponse(product);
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

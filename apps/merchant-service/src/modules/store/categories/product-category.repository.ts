import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MerchantRepository } from '../../merchant/merchant.repository';
import { ProductCategoryEntity } from '../../../entities/product-category.entity';
import { toSnakeCase } from '../product-taxonomy-validation.pipe';
import {
  CreateProductCategoryDto,
  UpdateProductCategoryDto,
} from './product-category.dto';

@Injectable()
export class ProductCategoryRepository {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchantRepository: MerchantRepository,
  ) {}

  private get repository() {
    return this.merchantRepository
      .requireDataSource()
      .getRepository(ProductCategoryEntity);
  }

  async create(storeId: string, dto: CreateProductCategoryDto) {
    const category = this.repository.create({
      id: randomUUID(),
      storeId,
      categoryName: dto.categoryName,
      slug: dto.slug ?? null,
      parentCategoryId: dto.parentCategoryId ?? null,

    });

    const response = this.toCatalogPayload(category, toSnakeCase(dto) as Record<string, any>);
    const { id, name, parent, ...payload } = response;
    category.payload = payload;
    await this.repository.save(category);
    return response;
  }

  private toCatalogPayload(category: ProductCategoryEntity, data: Record<string, any>) {
    const image = Object.hasOwn(data, 'category_image') ? data.category_image : data.image;
    // Prefer the canonical request field so a new taxClass value replaces the
    // legacy POS field already stored in the category payload.
    const taxClassValue = data.tax_class ?? data.taxClass ?? data.pos_tax_class ?? data.posTaxClass ?? '';
    const taxClass = taxClassValue && typeof taxClassValue === 'object'
      ? taxClassValue.slug ?? taxClassValue.name ?? taxClassValue.label ?? ''
      : taxClassValue;
    const taxPercentValue = data.tax_percent ?? data.taxPercent ?? data.pos_tax_percent ?? data.posTaxPercent
      ?? (taxClassValue && typeof taxClassValue === 'object'
        ? taxClassValue.rate ?? taxClassValue.percent ?? taxClassValue.taxRate ?? ''
        : '');
    const collection = '/connector/api/v1/stores/' + category.storeId + '/product-categories';
    return {
      id: category.id,
      name: category.categoryName,
      slug: category.slug ?? '',
      parent: category.parentCategoryId ?? 0,
      description: data.description ?? '',
      display: data.display ?? 'default',
      image: image ? {
        id: image.id ?? null,
        date_created: image.date_created ?? null,
        date_created_gmt: image.date_created_gmt ?? null,
        date_modified: image.date_modified ?? null,
        date_modified_gmt: image.date_modified_gmt ?? null,
        src: image.src ?? image.url ?? '',
        name: image.name ?? '',
        alt: image.alt ?? '',
      } : null,
      menu_order: data.menu_order ?? 0,
      count: data.count ?? 0,
      child_count: data.child_count ?? 0,
      pos_tax_class: taxClass === '[object Object]' ? '' : String(taxClass ?? ''),
      pos_tax_percent: String(taxPercentValue ?? ''),
      _links: {
        self: [{
          href: collection + '/' + category.id,
          targetHints: { allow: ['GET', 'PUT', 'DELETE'] },
        }],
        collection: [{ href: collection }],
        ...(category.parentCategoryId ? { up: [{ href: collection + '/' + category.parentCategoryId }] } : {}),
      },
    };
  }

  async findAll(
    storeId: string,
    page = 1,
    limit = 10,
  ) {
    const currentPage = Math.max(1, page);
    const pageSize = Math.min(100, Math.max(1, limit));
    const skip = (currentPage - 1) * pageSize;

    const [categories, total] = await this.repository.findAndCount({
      where: {
        storeId,
        isDeleted: false,
      },
      order: {
        createdAt: 'DESC',
      },
      skip,
      take: pageSize,
    });

    const productCounts: Array<{ category_id: string; product_count: number | string }> = categories.length
      ? await this.merchantRepository.requireDataSource().query(
        `SELECT category.id AS category_id, COUNT(DISTINCT product.id)::int AS product_count
         FROM public.store_product_categories AS category
         LEFT JOIN public.store_product_items AS product
           ON product.store_id = category.store_id
          AND COALESCE(product.is_deleted, false) = false
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(product.payload->'categories') = 'array'
                  THEN product.payload->'categories'
                ELSE '[]'::jsonb
              END
            ) AS assigned_category
            WHERE assigned_category->>'id' = category.id::text
               OR (NULLIF(assigned_category->>'id', '') IS NULL
                   AND LOWER(assigned_category->>'name') = LOWER(category.name))
          )
         WHERE category.store_id = $1::uuid
           AND category.id = ANY($2::uuid[])
           AND COALESCE(category.is_deleted, false) = false
         GROUP BY category.id`,
        [storeId, categories.map(category => category.id)],
      )
      : [];
    const countsByCategoryId = new Map(productCounts.map(row => [row.category_id, Number(row.product_count)]));

    return {
      categories: categories.map(category => {
        const productCount = countsByCategoryId.get(category.id) ?? 0;
        return { ...category, productCount, count: productCount };
      }),
      pagination: {
        page: currentPage,
        limit: pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  async findOne(storeId: string, categoryId: string) {
    return this.repository.findOne({
      where: {
        id: categoryId,
        storeId,
        isDeleted: false,
      },
    });
  }

  async findByName(storeId: string, categoryName: string) {
    return this.repository
      .createQueryBuilder('category')
      .where('category.store_id = :storeId', { storeId })
      .andWhere('LOWER(category.name) = LOWER(:categoryName)', {
        categoryName,
      })
      .andWhere('category.is_deleted = false')
      .getOne();
  }

  async update(
    category: ProductCategoryEntity,
    dto: UpdateProductCategoryDto,
  ) {
    this.applyUpdate(category, dto);
    return this.repository.save(category);
  }

  private applyUpdate(category: ProductCategoryEntity, dto: UpdateProductCategoryDto) {
    if (dto.categoryName !== undefined) {
      category.categoryName = dto.categoryName;
    }

    if (dto.slug !== undefined) {
      category.slug = dto.slug;
    }

    if (dto.parentCategoryId !== undefined) {
      category.parentCategoryId = dto.parentCategoryId;
    }

    // Preserve existing payload properties not supplied in the update.
    const previous = toSnakeCase(category.payload ?? {}) as Record<string, any>;
    const changes = toSnakeCase(dto) as Record<string, any>;
    const { id, name, parent, ...payload } = this.toCatalogPayload(category, { ...previous, ...changes });
    category.payload = payload;
  }

  async softDelete(category: ProductCategoryEntity) {
    return this.merchantRepository.requireDataSource().transaction(async manager => {
      const repository = manager.getRepository(ProductCategoryEntity);
      const current = await repository.findOne({
        where: { id: category.id, storeId: category.storeId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current) {
        throw new NotFoundException('Product category not found');
      }

      // Promote direct children to root categories. Their own children stay attached.
      const children = await repository.find({
        where: { storeId: current.storeId, parentCategoryId: current.id, isDeleted: false },
      });
      for (const child of children) {
        this.applyUpdate(child, { parentCategoryId: null });
      }
      if (children.length) {
        await repository.save(children);
      }
      current.isDeleted = true;
      return repository.save(current);
    });
  }
}

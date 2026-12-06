import { Inject, Injectable } from '@nestjs/common';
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
      .getDataSource()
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

    return {
      categories,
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

    return this.repository.save(category);
  }

  async softDelete(category: ProductCategoryEntity) {
    category.isDeleted = true;

    return this.repository.save(category);
  }
}

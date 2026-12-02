import { Inject, Injectable } from '@nestjs/common';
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
      storeId,
      categoryName: dto.categoryName,
      slug: dto.slug ?? null,
      parentCategoryId: dto.parentCategoryId ?? null,
      payload: toSnakeCase(dto) as Record<string, any>,
    });

    return this.repository.save(category);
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
      .andWhere('LOWER(category.category_name) = LOWER(:categoryName)', {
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
    category.payload = {
      ...(category.payload ?? {}),
      ...dto,
    };
    category.payload = toSnakeCase(category.payload) as Record<string, any>;

    return this.repository.save(category);
  }

  async softDelete(category: ProductCategoryEntity) {
    category.isDeleted = true;

    return this.repository.save(category);
  }
}

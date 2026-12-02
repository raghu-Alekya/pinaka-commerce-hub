import { Inject, Injectable } from '@nestjs/common';
import { MerchantRepository } from '../../merchant/merchant.repository';
import {
  CreateProductTagDto,
  UpdateProductTagDto,
} from './product-tag.dto';
import { ProductTagEntity } from '../../../entities/product-tag.entity';
import { toSnakeCase } from '../product-taxonomy-validation.pipe';

@Injectable()
export class ProductTagRepository {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchantRepository: MerchantRepository,
  ) {}

  private get repository() {
    return this.merchantRepository
      .getDataSource()
      .getRepository(ProductTagEntity);
  }

  async create(storeId: string, dto: CreateProductTagDto) {
    const tag = this.repository.create({
      storeId,
      tagName: dto.tagName,
      slug: dto.slug ?? null,
      payload: toSnakeCase(dto) as Record<string, any>,
    });

    return this.repository.save(tag);
  }

  async findAll(
    storeId: string,
    page = 1,
    limit = 10,
  ) {
    const currentPage = Math.max(1, page);
    const pageSize = Math.min(100, Math.max(1, limit));
    const skip = (currentPage - 1) * pageSize;

    const [tags, total] = await this.repository.findAndCount({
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
      tags,
      pagination: {
        page: currentPage,
        limit: pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  async findOne(storeId: string, tagId: string) {
    return this.repository.findOne({
      where: {
        id: tagId,
        storeId,
        isDeleted: false,
      },
    });
  }

  async findByName(storeId: string, tagName: string) {
    return this.repository
      .createQueryBuilder('tag')
      .where('tag.store_id = :storeId', { storeId })
      .andWhere('LOWER(tag.tag_name) = LOWER(:tagName)', {
        tagName,
      })
      .andWhere('tag.is_deleted = false')
      .getOne();
  }

  async update(
    tag: ProductTagEntity,
    dto: UpdateProductTagDto,
  ) {
    if (dto.tagName !== undefined) {
      tag.tagName = dto.tagName;
    }

    if (dto.slug !== undefined) {
      tag.slug = dto.slug;
    }

    // Preserve existing payload properties not supplied in the update.
    tag.payload = {
      ...(tag.payload ?? {}),
      ...dto,
    };
    tag.payload = toSnakeCase(tag.payload) as Record<string, any>;

    return this.repository.save(tag);
  }

  async softDelete(tag: ProductTagEntity) {
    tag.isDeleted = true;

    return this.repository.save(tag);
  }
}

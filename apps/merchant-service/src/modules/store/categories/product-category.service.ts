
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { ProductCategoryRepository } from './product-category.repository';
import {
  CreateProductCategoryDto,
  UpdateProductCategoryDto,
} from './product-category.dto';

@Injectable()
export class ProductCategoryService {
  constructor(
    @Inject(ProductCategoryRepository)
    private readonly categoryRepository: ProductCategoryRepository,
  ) {}

  async create(storeId: string, dto: CreateProductCategoryDto) {
    const existingCategory = await this.categoryRepository.findByName(
      storeId,
      dto.categoryName,
    );

    if (existingCategory) {
      throw new ConflictException(
        'Category with this name already exists',
      );
    }

    if (dto.parentCategoryId) {
      await this.validateParentCategory(
        storeId,
        dto.parentCategoryId,
      );
    }

    return this.categoryRepository.create(storeId, dto);
  }

  async findAll(
    storeId: string,
    page = 1,
    limit = 10,
  ) {
    return this.categoryRepository.findAll(storeId, page, limit);
  }

  async findOne(storeId: string, categoryId: string) {
    const category = await this.categoryRepository.findOne(
      storeId,
      categoryId,
    );

    if (!category) {
      throw new NotFoundException('Product category not found');
    }

    return category;
  }

  async update(
    storeId: string,
    categoryId: string,
    dto: UpdateProductCategoryDto,
  ) {
    const category = await this.findOne(storeId, categoryId);

    if (
      dto.categoryName &&
      dto.categoryName.toLowerCase() !== category.categoryName.toLowerCase()
    ) {
      const existingCategory = await this.categoryRepository.findByName(
        storeId,
        dto.categoryName,
      );

      if (existingCategory) {
        throw new ConflictException(
          'Category with this name already exists',
        );
      }
    }

    if (dto.parentCategoryId !== undefined) {
      if (dto.parentCategoryId === categoryId) {
        throw new BadRequestException(
          'A category cannot be its own parent',
        );
      }

      if (dto.parentCategoryId !== null) {
        await this.validateParentCategory(
          storeId,
          dto.parentCategoryId,
        );
      }
    }

    return this.categoryRepository.update(category, dto);
  }

  async remove(storeId: string, categoryId: string) {
    const category = await this.findOne(storeId, categoryId);

    return this.categoryRepository.softDelete(category);
  }

  private async validateParentCategory(
    storeId: string,
    parentCategoryId: string,
  ) {
    const parentCategory = await this.categoryRepository.findOne(
      storeId,
      parentCategoryId,
    );

    if (!parentCategory) {
      throw new BadRequestException(
        'Invalid parent category for this store',
      );
    }
  }
}

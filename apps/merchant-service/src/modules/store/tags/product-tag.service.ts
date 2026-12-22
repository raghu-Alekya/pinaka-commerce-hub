
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { ProductTagRepository } from './product-tag.repository';
import {
  CreateProductTagDto,
  UpdateProductTagDto,
} from './product-tag.dto';

@Injectable()
export class ProductTagService {
  constructor(
    @Inject(ProductTagRepository)
    private readonly tagRepository: ProductTagRepository,
  ) {}

  // Create tag
  async create(storeId: string, dto: CreateProductTagDto) {
    const existingTag = await this.tagRepository.findByName(
      storeId,
      dto.tagName,
    );

    if (existingTag) {
      throw new ConflictException(
        'Tag with this name already exists',
      );
    }

    return this.tagRepository.create(storeId, dto);
  }

  // Get all tags with pagination
  async findAll(
    storeId: string,
    page = 1,
    limit = 10,
  ) {
    return this.tagRepository.findAll(storeId, page, limit);
  }

  // Get tag by ID
  async findOne(storeId: string, tagId: string) {
    const tag = await this.tagRepository.findOne(
      storeId,
      tagId,
    );

    if (!tag) {
      throw new NotFoundException('Product tag not found');
    }

    return tag;
  }

  // Update tag
  async update(
    storeId: string,
    tagId: string,
    dto: UpdateProductTagDto,
  ) {
    const tag = await this.findOne(storeId, tagId);

    if (
      dto.tagName !== undefined &&
      dto.tagName.toLowerCase() !== tag.tagName.toLowerCase()
    ) {
      const existingTag = await this.tagRepository.findByName(
        storeId,
        dto.tagName,
      );

      if (existingTag) {
        throw new ConflictException(
          'Tag with this name already exists',
        );
      }
    }

    return this.tagRepository.update(tag, dto);
  }

  // Soft delete tag
  async remove(storeId: string, tagId: string) {
    const tag = await this.findOne(storeId, tagId);

    return this.tagRepository.softDelete(tag);
  }
}

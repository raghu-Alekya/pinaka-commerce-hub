
import {
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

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
  async create(storeId: string, dto: CreateProductDto) {
    return this.productRepository.create(storeId, dto);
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
  ) {
    await this.findOne(storeId, productId);

    return this.productRepository.update(
      storeId,
      productId,
      dto,
    );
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

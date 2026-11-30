
import { Inject, Injectable } from '@nestjs/common';
import { MerchantRepository } from '../../merchant/merchant.repository';
import { ProductEntity } from '../../../entities/product.entity';
import { CreateProductDto, UpdateProductDto } from './product.dto';

@Injectable()
export class ProductRepository {
  constructor(
    @Inject(MerchantRepository) 
    private readonly merchantRepository: MerchantRepository,
  ) {}

  private get repository() {
    return this.merchantRepository
      .getDataSource()
      .getRepository(ProductEntity);
  }

  async create(storeId: string, dto: CreateProductDto) {
    const product = this.repository.create({
      storeId,
      sku: dto.sku ?? null,
      name: dto.name,
      slug: dto.slug ?? null,
      productType: dto.productType ?? 'simple',
      status: dto.status ?? 'active',
      regularPrice: dto.regularPrice?.toString() ?? '0',
      salePrice: dto.salePrice?.toString() ?? null,
      payload: { ...dto },
    });
    return this.repository.save(product);
  }

  async findAll(storeId: string, page: number, limit: number) {
    const [products, total] = await this.repository.findAndCount({
      where: {
        storeId,
        isDeleted: false,
      },
      order: {
        createdAt: 'DESC',
      },
      skip: (page - 1) * limit,
      take: limit,
    });

    return {
      count: total,
      products,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  async findOne(storeId: string, productId: string) {
    return this.repository.findOne({
      where: {
        id: productId,
        storeId,
        isDeleted: false,
      },
    });
  }

  async update(
    storeId: string,
    productId: string,
    dto: UpdateProductDto,
  ) {
    const product = await this.findOne(storeId, productId);

    if (!product) {
      return null;
    }

    if (dto.sku !== undefined) product.sku = dto.sku;
    if (dto.name !== undefined) product.name = dto.name;
    if (dto.slug !== undefined) product.slug = dto.slug;
    if (dto.productType !== undefined) {
      product.productType = dto.productType;
    }
    if (dto.status !== undefined) product.status = dto.status;
    if (dto.regularPrice !== undefined) {
      product.regularPrice = dto.regularPrice.toString();
    }
    if (dto.salePrice !== undefined) {
      product.salePrice = dto.salePrice?.toString() ?? null;
    }
    if (dto.payload !== undefined) product.payload = dto.payload;

    return this.repository.save(product);
  }

  async softDelete(storeId: string, productId: string) {
    const product = await this.findOne(storeId, productId);

    if (!product) {
      return false;
    }

    product.isDeleted = true;
    await this.repository.save(product);

    return true;
  }
}

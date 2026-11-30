
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';

import { ProductService } from './product.service';
import {
  CreateProductDto,
  UpdateProductDto,
} from './product.dto';

@Controller([
  'api/v1/stores/:storeId/products',
  'connector/api/v1/stores/:storeId/products',
  'stores/:storeId/products',
])
export class ProductController {
  constructor(
    @Inject(ProductService)
    private readonly productService: ProductService,
  ) {}

  // Create product
  @Post()
  async create(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body() dto: CreateProductDto,
  ) {
    return this.productService.create(storeId, dto);
  }

  // Get all products with pagination
  @Get()
  async findAll(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10',
  ) {
    return this.productService.findAll(
      storeId,
      Number(page),
      Number(limit),
    );
  }

  // Get product by ID
  @Get(':productId')
  async findOne(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
  ) {
    return this.productService.findOne(storeId, productId);
  }

  // Update product
  @Put(':productId')
  async update(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.productService.update(storeId, productId, dto);
  }

  // Delete product
  @Delete(':productId')
  async remove(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
  ) {
    return this.productService.remove(storeId, productId);
  }
}

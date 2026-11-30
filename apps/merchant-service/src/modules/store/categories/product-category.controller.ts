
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

import { ProductCategoryService } from './product-category.service';
import {
  CreateProductCategoryDto,
  UpdateProductCategoryDto,
} from './product-category.dto';

@Controller([
  'api/v1/stores/:storeId/product-categories',
  'connector/api/v1/stores/:storeId/product-categories',
  'stores/:storeId/product-categories',
])
export class ProductCategoryController {
  constructor(
    @Inject(ProductCategoryService)
    private readonly categoryService: ProductCategoryService,
  ) {}

  // Create category
  @Post()
  async create(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body() dto: CreateProductCategoryDto,
  ) {
    return this.categoryService.create(storeId, dto);
  }

  // Get all categories with pagination
  @Get()
  async findAll(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10',
  ) {
    return this.categoryService.findAll(
      storeId,
      Number(page),
      Number(limit),
    );
  }

  // Get category by ID
  @Get(':categoryId')
  async findOne(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
  ) {
    return this.categoryService.findOne(storeId, categoryId);
  }

  // Update category
  @Put(':categoryId')
  async update(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
    @Body() dto: UpdateProductCategoryDto,
  ) {
    return this.categoryService.update(storeId, categoryId, dto);
  }

  // Soft delete category
  @Delete(':categoryId')
  async remove(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
  ) {
    return this.categoryService.remove(storeId, categoryId);
  }
}

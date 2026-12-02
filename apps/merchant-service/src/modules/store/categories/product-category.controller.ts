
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
  UseInterceptors,
} from '@nestjs/common';

import { ProductTaxonomyResponseInterceptor, ProductTaxonomyValidationPipe } from '../product-taxonomy-validation.pipe';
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
  @UseInterceptors(ProductTaxonomyResponseInterceptor)
  async create(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body(new ProductTaxonomyValidationPipe({ expectedType: CreateProductCategoryDto, transform: true, whitelist: true })) body: unknown,
  ) {
    return this.categoryService.create(storeId, body as CreateProductCategoryDto);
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
  @UseInterceptors(ProductTaxonomyResponseInterceptor)
  async update(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
    @Body(new ProductTaxonomyValidationPipe({ expectedType: UpdateProductCategoryDto, transform: true, whitelist: true })) body: unknown,
  ) {
    return this.categoryService.update(storeId, categoryId, body as UpdateProductCategoryDto);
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

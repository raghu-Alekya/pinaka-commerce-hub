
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
import { ProductTagService } from './product-tag.service';
import {
  CreateProductTagDto,
  UpdateProductTagDto,
} from './product-tag.dto';

@Controller([
  'api/v1/stores/:storeId/product-tags',
  'connector/api/v1/stores/:storeId/product-tags',
  'stores/:storeId/product-tags',
])
export class ProductTagController {
  constructor(
    @Inject(ProductTagService)
    private readonly tagService: ProductTagService,
  ) {}

  // Create tag
  @Post()
  @UseInterceptors(ProductTaxonomyResponseInterceptor)
  async create(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body(new ProductTaxonomyValidationPipe({ expectedType: CreateProductTagDto, transform: true, whitelist: true })) body: unknown,
  ) {
    return this.tagService.create(storeId, body as CreateProductTagDto);
  }

  // Get all tags with pagination
  @Get()
  async findAll(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10',
  ) {
    return this.tagService.findAll(
      storeId,
      Number(page),
      Number(limit),
    );
  }

  // Get tag by ID
  @Get(':tagId')
  async findOne(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('tagId', ParseUUIDPipe) tagId: string,
  ) {
    return this.tagService.findOne(storeId, tagId);
  }

  // Update tag
  @Put(':tagId')
  @UseInterceptors(ProductTaxonomyResponseInterceptor)
  async update(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('tagId', ParseUUIDPipe) tagId: string,
    @Body(new ProductTaxonomyValidationPipe({ expectedType: UpdateProductTagDto, transform: true, whitelist: true })) body: unknown,
  ) {
    return this.tagService.update(storeId, tagId, body as UpdateProductTagDto);
  }

  // Soft delete tag
  @Delete(':tagId')
  async remove(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('tagId', ParseUUIDPipe) tagId: string,
  ) {
    return this.tagService.remove(storeId, tagId);
  }
}

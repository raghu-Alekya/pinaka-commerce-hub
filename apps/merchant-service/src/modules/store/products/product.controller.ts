
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseFilters,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';

import { ProductService } from './product.service';
import { ProductCsvImportService } from './product-csv-import.service';
import { ProductCsvUploadExceptionFilter, productCsvUpload } from './product-csv-upload';
import { relationshipUserId } from '../../shared/relationships.controller';
import type { RelationshipRequest } from '../../shared/relationships.controller';
import { RequireAuth } from '../../shared/session-auth.guard';
import {
  BulkUpdateProductsDto,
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
    @Inject(ProductCsvImportService)
    private readonly csvImport: ProductCsvImportService,
  ) {}

  // Create product
  @Post()
  async create(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body(new ValidationPipe({ expectedType: CreateProductDto, transform: true, whitelist: true })) dto: CreateProductDto,
    @Req() request: RelationshipRequest,
  ) {
    return this.productService.create(storeId, dto, relationshipUserId(request));
  }

  // Accept a CSV on disk. Row parsing is added in the next step.
    @Post('import-csv')
  @UseInterceptors(productCsvUpload)
  @UseFilters(ProductCsvUploadExceptionFilter)
  async importCsv(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() request: RelationshipRequest,
  ) {
    return this.csvImport.receiveUploadedCsv(
      storeId,
      request.user?.merchantId,
      file,
      relationshipUserId(request),
    );
  }

  // Get all products with pagination
  @Get()
  async findAll(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10',
    @Query('all') all?: string,
    @Query('search') search?: string,
  ) {
    return this.productService.findAll(
      storeId,
      Number(page),
      Number(limit),
      all === 'true',
      search,
    );
  }

  // Get product by ID
  @Put('bulk')
  async bulkUpdate(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body(new ValidationPipe({ expectedType: BulkUpdateProductsDto, transform: true, whitelist: true })) dto: BulkUpdateProductsDto,
    @Req() request: RelationshipRequest,
  ) {
    return this.productService.bulkUpdate(storeId, dto, relationshipUserId(request));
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
    @Body(new ValidationPipe({ expectedType: UpdateProductDto, transform: true, whitelist: true })) dto: UpdateProductDto,
    @Req() request: RelationshipRequest,
  ) {
    return this.productService.update(storeId, productId, dto, relationshipUserId(request));
  }

  @Delete(':productId/variations/:variationId')
  @RequireAuth()
  async removeVariation(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
    @Param('variationId', ParseUUIDPipe) variationId: string,
    @Req() request: { user?: { storeId?: string; merchantId?: string } },
  ) {
    if (request.user?.storeId && request.user.storeId !== storeId) {
      throw new ForbiddenException('Store does not match the authenticated session');
    }
    return this.productService.removeVariation(storeId, productId, variationId, request.user?.merchantId);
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

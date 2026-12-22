import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param,
  Patch, Post, Query, Req, ForbiddenException, UsePipes, ValidationPipe,
} from '@nestjs/common';
import { RequireAuth } from '../../shared/session-auth.guard';
import { ProductAttributesService } from './product-attributes.service';
import {
  CreateProductAttributeDto,
  CreateProductAttributeTermDto,
  ProductAttributeQueryDto,
  UpdateProductAttributeDto,
  UpdateProductAttributeTermDto,
} from './product-attributes.dto';

@Controller(['api/v1/merchants/:merchantId/stores/:storeId/product-attributes', 'connector/api/v1/merchants/:merchantId/stores/:storeId/product-attributes'])
@RequireAuth()
@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
export class ProductAttributesController {
  constructor(@Inject(ProductAttributesService) private readonly service: ProductAttributesService) {}

  private actor(req: any) {
    const user = req.user;
    if (!user?.id) throw new ForbiddenException('Authentication is required');
    return user;
  }

  @Get() list(@Param('merchantId') m: string, @Param('storeId') s: string, @Query() q: ProductAttributeQueryDto, @Req() r: any) {
    return this.service.list(m, s, q, this.actor(r));
  }
  @Post() @HttpCode(HttpStatus.CREATED)
  create(@Param('merchantId') m: string, @Param('storeId') s: string, @Body() b: CreateProductAttributeDto, @Req() r: any) {
    return this.service.create(m, s, b, this.actor(r));
  }
  @Get(':attributeId') get(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Req() r: any) {
    return this.service.get(m, s, id, this.actor(r));
  }
  @Patch(':attributeId') patch(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Body() b: UpdateProductAttributeDto, @Req() r: any) {
    return this.service.update(m, s, id, b, this.actor(r));
  }
  @Delete(':attributeId') remove(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Req() r: any) {
    return this.service.remove(m, s, id, this.actor(r));
  }
  @Get(':attributeId/terms') listTerms(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Query() q: ProductAttributeQueryDto, @Req() r: any) {
    return this.service.listTerms(m, s, id, q, this.actor(r));
  }
  @Post(':attributeId/terms') @HttpCode(HttpStatus.CREATED)
  addTerm(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Body() b: CreateProductAttributeTermDto, @Req() r: any) {
    return this.service.addTerm(m, s, id, b, this.actor(r));
  }
  @Patch(':attributeId/terms/:termId') editTerm(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Param('termId') term: string, @Body() b: UpdateProductAttributeTermDto, @Req() r: any) {
    return this.service.updateTerm(m, s, id, term, b, this.actor(r));
  }
  @Delete(':attributeId/terms/:termId') deleteTerm(@Param('merchantId') m: string, @Param('storeId') s: string, @Param('attributeId') id: string, @Param('termId') term: string, @Req() r: any) {
    return this.service.removeTerm(m, s, id, term, this.actor(r));
  }
}

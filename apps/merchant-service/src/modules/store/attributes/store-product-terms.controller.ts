import { Controller, Get, Inject, Param, Query, Req, ForbiddenException, UsePipes, ValidationPipe } from '@nestjs/common';
import { RequireAuth } from '../../shared/session-auth.guard';
import { ProductAttributesService } from './product-attributes.service';
import { ProductAttributeQueryDto } from './product-attributes.dto';

@Controller([
  'api/v1/merchants/:merchant_id/stores/:store_id/terms',
  'connector/api/v1/merchants/:merchant_id/stores/:store_id/terms',
])
@RequireAuth()
@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
export class StoreProductTermsController {
  constructor(@Inject(ProductAttributesService) private readonly service: ProductAttributesService) {}

  @Get()
  list(
    @Param('merchant_id') merchantId: string,
    @Param('store_id') storeId: string,
    @Query() query: ProductAttributeQueryDto,
    @Req() request: { user?: Record<string, any> },
  ) {
    const actor = request.user;
    if (!actor?.id) throw new ForbiddenException('Authentication is required');
    return this.service.listAllTerms(merchantId, storeId, query, actor);
  }
}

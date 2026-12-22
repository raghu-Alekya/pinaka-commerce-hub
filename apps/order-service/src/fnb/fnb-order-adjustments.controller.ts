import { BadRequestException, Body, Controller, ForbiddenException, Headers, HttpCode, HttpStatus, Inject, Param, Post, Put, UnauthorizedException, UseGuards } from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { FnbOrdersService } from './fnb-orders.service';
import { RequiredFnbHeadersGuard } from './fnb-orders.controller';
import { AddFnbDiscountDto, AddFnbTipDto, ApplyFnbCouponDto, FnbOrderIdRevisionDto, RemoveFnbDiscountDto, UpdateFnbServiceChargeDto } from './dto/fnb-adjustment.dto';

@UseGuards(RequiredFnbHeadersGuard)
@Controller('order/api/v1/fnb')
export class FnbOrderAdjustmentsController {
  constructor(@Inject(FnbOrdersService) private readonly fnbOrders: FnbOrdersService) {}

  @Post('orders/update-service-charge')
  @HttpCode(HttpStatus.OK)
  async updateServiceCharge(
    @Body() body: UpdateFnbServiceChargeDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.updateServiceCharge(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
  }

  @Post('orders/delete-service-charge')
  @HttpCode(HttpStatus.OK)
  async deleteServiceCharge(
    @Body() body: FnbOrderIdRevisionDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.deleteServiceCharge(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
  }

  @Post('orders/add-discount')
  @HttpCode(HttpStatus.OK)
  async addDiscount(
    @Body() body: AddFnbDiscountDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.addDiscount(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
  }

  @Post('orders/remove-discount')
  @HttpCode(HttpStatus.OK)
  async removeDiscount(
    @Body() body: RemoveFnbDiscountDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.removeDiscount(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
  }

  @Post('orders/add-tip')
  @HttpCode(HttpStatus.OK)
  async addTip(
    @Body() body: AddFnbTipDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.addTip(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
  }

  @Post('orders/remove-tip')
  @HttpCode(HttpStatus.OK)
  async removeTip(
    @Body() body: FnbOrderIdRevisionDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.removeTip(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
  }

  @Put('orders/:orderId')
  async applyCoupon(
    @Param('orderId') orderId: string,
    @Body() body: ApplyFnbCouponDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.applyCoupon(this.authorizedStore(authorization, storeHeader, merchantHeader), orderId.trim(), body);
  }

  private authorizedStore(authorization?: string, storeHeader?: string, merchantHeader?: string): string {
    const token = verifyAccessToken(extractBearerToken(authorization));
    const storeId = String(storeHeader || '').trim();
    const tokenStoreId = String(token.storeId || '').trim();
    if (!storeId) throw new BadRequestException('x-store-id header is required');
    if (!tokenStoreId) throw new UnauthorizedException('POS employee bearer token must include a storeId claim');
    if (storeId.toLowerCase() !== tokenStoreId.toLowerCase()) {
      throw new ForbiddenException('Bearer token is not authorized for the requested store');
    }
    const requestedMerchantId = String(merchantHeader || '').trim();
    const tokenMerchantId = String(token.merchantId || '').trim();
    if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
    if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
    if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
      throw new ForbiddenException('Requested merchant does not match the bearer token');
    }
    return storeId;
  }
}

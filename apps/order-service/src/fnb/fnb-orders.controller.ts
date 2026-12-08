import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { CreateFnbOrderDto } from './dto/create-fnb-order.dto';
import { FnbOrdersService } from './fnb-orders.service';

@Controller(['api/v1/fnb', 'connector/api/v1/fnb'])
export class FnbOrdersController {
  constructor(@Inject(FnbOrdersService) private readonly fnbOrders: FnbOrdersService) {}

  @Post('orders')
  @HttpCode(HttpStatus.CREATED)
  async createOrder(
    @Body() body: CreateFnbOrderDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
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
    if (requestedMerchantId && tokenMerchantId && requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
      throw new ForbiddenException('Requested merchant does not match the bearer token');
    }

    const created = await this.fnbOrders.createParent({
      body,
      storeId,
      merchantId: tokenMerchantId || requestedMerchantId || null,
    });

    return {
      success: true,
      duplicate: false,
      order_id: created.orderId,
      order_number: created.orderNumber,
      status: created.status,
      order_status: created.orderStatus,
      payment_status: created.paymentStatus,
      order_type: created.orderType,
      table_id: created.tableId,
      zone_id: created.zoneId,
      guest_count: created.guestCount,
    };
  }
}
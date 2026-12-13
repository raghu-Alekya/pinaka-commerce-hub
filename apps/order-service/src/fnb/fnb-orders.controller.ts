import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { CreateFnbOrderDto } from './dto/create-fnb-order.dto';
import { FnbOrdersService } from './fnb-orders.service';
import { UpdateFnbOrderDto } from './dto/update-fnb-order.dto';
import { AddFnbKotDto } from './dto/add-fnb-kot.dto';
import { UpdateFnbKotDto } from './dto/update-fnb-kot.dto';
import { UpdateFnbKotStatusDto } from './dto/update-fnb-kot-status.dto';
import { CancelFnbKotDto } from './dto/cancel-fnb-kot.dto';
import { ServeFnbKotItemsDto } from './dto/serve-fnb-kot-items.dto';
import { AddFnbDiscountDto, AddFnbTipDto, ApplyFnbCouponDto, FnbOrderIdRevisionDto, RemoveFnbDiscountDto, UpdateFnbServiceChargeDto } from './dto/fnb-adjustment.dto';
import { CompleteFnbOrderDto } from './dto/complete-fnb-order.dto';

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
    table_name: created.tableName,
    zone_id: created.zoneId,
    zone_name: created.zoneName,
      guest_count: created.guestCount,
    };
  }

  @Get('orders/:orderId')
    async getOrder(
      @Param('orderId') orderId: string,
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

      return this.fnbOrders.getParent(storeId, orderId.trim());
  }

  @Get('orders')
    async listOrders(
      @Query('status') status?: string,
      @Query('order_type') orderType?: string,
      @Query('table_id') tableId?: string,
      @Query('date') date?: string,
      @Query('page') page?: string,
      @Query('limit') limit?: string,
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

    return this.fnbOrders.listParents(storeId, { status, orderType, tableId, date, page, limit });
  }

  @Patch('orders/:orderId')
    async updateOrder(
      @Param('orderId') orderId: string,
      @Body() body: UpdateFnbOrderDto,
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

      return this.fnbOrders.updateParent(storeId, orderId.trim(), body);
  }

  @Post('orders/:orderId/kots')
    @HttpCode(HttpStatus.CREATED)
    async addKot(
      @Param('orderId') orderId: string,
      @Body() body: AddFnbKotDto,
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
      return this.fnbOrders.addKot(storeId, orderId.trim(), body);
  }

  @Get('orders/:orderId/kots')
    async listKots(
      @Param('orderId') orderId: string,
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

      return this.fnbOrders.listKots(storeId, orderId.trim());
    }

  @Get('orders/:orderId/kots/:kotId')
    async getKot(
      @Param('orderId') orderId: string,
      @Param('kotId') kotId: string,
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

      return this.fnbOrders.getKot(storeId, orderId.trim(), kotId.trim());
    }

    @Patch('orders/:orderId/kots/:kotId')
    @Put('orders/:orderId/kots/:kotId')
    async updateKot(
      @Param('orderId') orderId: string,
      @Param('kotId') kotId: string,
      @Body() body: UpdateFnbKotDto,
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

      return this.fnbOrders.updateKot(storeId, orderId.trim(), kotId.trim(), body);
    }

    @Patch('orders/:orderId/kots/:kotId/status')
    @Put('orders/:orderId/kots/:kotId/status')
    async updateKotStatus(
      @Param('orderId') orderId: string,
      @Param('kotId') kotId: string,
      @Body() body: UpdateFnbKotStatusDto,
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

      return this.fnbOrders.updateKotStatus(storeId, orderId.trim(), kotId.trim(), body);
    }

  @Patch('orders/:orderId/kots/:kotId/cancel')
  @Put('orders/:orderId/kots/:kotId/cancel')
  async cancelKot(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: CancelFnbKotDto,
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

    return this.fnbOrders.cancelKot(storeId, orderId.trim(), kotId.trim(), body ?? {});
  }

  @Patch('orders/:orderId/kots/:kotId/items/served')
  @Put('orders/:orderId/kots/:kotId/items/served')
  async markKotItemsServed(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: ServeFnbKotItemsDto,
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

    return this.fnbOrders.markKotItemsServed(storeId, orderId.trim(), kotId.trim(), body);
  }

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

  @Post('orders/:orderId')
  @HttpCode(HttpStatus.OK)
  async completeOrder(
    @Param('orderId') orderId: string,
    @Body() body: CompleteFnbOrderDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStore(authorization, storeHeader, merchantHeader);
    const flag = body.flag_type?.trim() ?? '';
    if (flag.startsWith('cancel_')) return this.fnbOrders.cancelParent(storeId, orderId.trim(), body);
    return this.fnbOrders.completeParent(storeId, orderId.trim(), body);
  }

  @Put('orders/:orderId')
  async applyCoupon(
    @Param('orderId') orderId: string,
    @Body() body: ApplyFnbCouponDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStore(authorization, storeHeader, merchantHeader);
    const id = orderId.trim();
    const flag = body.flag_type?.trim() ?? '';
    if (flag.startsWith('cancel_')) return this.fnbOrders.cancelParent(storeId, id, body);
    if (flag.startsWith('complete_')) return this.fnbOrders.completeParent(storeId, id, body);
    return this.fnbOrders.applyCoupon(storeId, id, body);
  }

  @Get('kitchen/orders')
  async listKitchen(
    @Query('order_type') orderType?: string,
    @Query('zone_id') zoneId?: string,
    @Query('date') date?: string,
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

    return this.fnbOrders.listKitchen(storeId, { orderType, zoneId, date });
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
    if (requestedMerchantId && tokenMerchantId && requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
      throw new ForbiddenException('Requested merchant does not match the bearer token');
    }
    return storeId;
  }
}
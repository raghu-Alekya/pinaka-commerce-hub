import { AddFnbDiscountDto, AddFnbTipDto, ApplyFnbCouponDto, FnbOrderIdRevisionDto, RemoveFnbDiscountDto, UpdateFnbServiceChargeDto } from './dto/fnb-adjustment.dto';
import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UnauthorizedException,
  UseGuards,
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
import { CompleteFnbOrderDto } from './dto/complete-fnb-order.dto';

@Injectable()
export class RequiredFnbHeadersGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const headers = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>().headers;
    const storeId = headers['x-store-id'];
    const merchantId = headers['x-merchant-id'];
    if (!String(Array.isArray(storeId) ? storeId[0] : storeId ?? '').trim()) {
      throw new BadRequestException('x-store-id header is required');
    }
    if (!String(Array.isArray(merchantId) ? merchantId[0] : merchantId ?? '').trim()) {
      throw new BadRequestException('x-merchant-id header is required');
    }
    return true;
  }
}

@UseGuards(RequiredFnbHeadersGuard)
@Controller(['api/v1/fnb', 'connector/api/v1/fnb', 'order/api/v1/fnb'])
export class FnbOrdersController {
  constructor(@Inject(FnbOrdersService) private readonly fnbOrders: FnbOrdersService) {}

  @Get('orders/kot/get-status-wise-count')
  getStatusWiseCount(
    @Query('restaurant_id') restaurantId: string,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.getStatusWiseCount(storeId, restaurantId);
  }

  @Get('orders/get-parent-kot-orders')
  async getParentKotOrders(
    @Query('parent_order_id') parentOrderId: string,
    @Query('restaurant_id') restaurantId: string,
    @Query('zone_id') zoneId: string,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.getParentKotOrders(storeId, {
      parentOrderId,
      restaurantId,
      zoneId,
    });
  }

  @Get('orders/get-completed-orders')
  async getCompletedOrders(
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Query('restaurant_id') restaurantId?: string,
    @Query('order_id') orderId?: string,
    @Query('order_type') orderType?: string,
    @Query('from_date') fromDate?: string,
    @Query('to_date') toDate?: string,
    @Query('status') status?: string,
    @Query('prep_time') prepTime?: string,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.getCompletedOrders(storeId, {
      page,
      perPage,
      restaurantId,
      orderId,
      orderType,
      fromDate,
      toDate,
      status,
      prepTime,
    });
  }

  @Get('orders/kitchen-display-orders')
  async getKitchenDisplayOrders(
    @Query('restaurant_id') restaurantId?: string,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.getKitchenDisplayOrders(storeId, restaurantId);
  }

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
    if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
    if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
    if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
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

  @Get('orders/discount-reasons')
  discountReasons(
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    this.authorizedStore(authorization, storeHeader, merchantHeader);
    return {
      status: 'success',
      message: 'Discount Reasons list fetched successfully',
      reason_list: ['Corporate Discount', 'Premium Customer', 'Anniversary Discount', 'Special Discount'],
    };
  }

  @Post('orders/discount-calculate')
  @HttpCode(HttpStatus.OK)
  discountCalculate(
    @Body() body: Record<string, unknown>,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    return this.fnbOrders.discountCalculate(this.authorizedStore(authorization, storeHeader, merchantHeader), body);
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
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
        throw new ForbiddenException('Requested merchant does not match the bearer token');
      }

      return this.fnbOrders.getParent(storeId, orderId.trim());
  }

  @Get('orders')
  @Header('Cache-Control', 'no-store')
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
      const storeId = String(token.storeId || storeHeader || '').trim();
      const tokenStoreId = String(token.storeId || '').trim();
      if (!storeId) throw new BadRequestException('x-store-id header is required');
      if (!tokenStoreId) throw new UnauthorizedException('POS employee bearer token must include a storeId claim');
      const requestedMerchantId = String(merchantHeader || '').trim();
      const tokenMerchantId = String(token.merchantId || '').trim();
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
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
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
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
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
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
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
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
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
        throw new ForbiddenException('Requested merchant does not match the bearer token');
      }

      return this.fnbOrders.getKot(storeId, orderId.trim(), kotId.trim());
    }

    @Patch('orders/:orderId/kots/:kotId')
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
      if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
      if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
      if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
        throw new ForbiddenException('Requested merchant does not match the bearer token');
      }

      return this.fnbOrders.updateKot(storeId, orderId.trim(), kotId.trim(), body);
    }

    @Put('orders/:orderId/kots/:kotId')
    async replaceKot(
      @Param('orderId') orderId: string,
      @Param('kotId') kotId: string,
      @Body() body: UpdateFnbKotDto,
      @Headers('authorization') authorization?: string,
      @Headers('x-store-id') storeHeader?: string,
      @Headers('x-merchant-id') merchantHeader?: string,
    ) {
      const storeId = this.authorizedStore(authorization, storeHeader, merchantHeader);
      return this.fnbOrders.updateKot(storeId, orderId.trim(), kotId.trim(), body);
    }

    @Patch('orders/:orderId/kots/:kotId/status')
    async updateKotStatus(
      @Param('orderId') orderId: string,
      @Param('kotId') kotId: string,
      @Body() body: UpdateFnbKotStatusDto,
      @Headers('authorization') authorization?: string,
      @Headers('x-store-id') storeHeader?: string,
      @Headers('x-merchant-id') merchantHeader?: string,
    ) {
      const storeId = await this.authorizedStatusStore(authorization, storeHeader, merchantHeader);
      const token = verifyAccessToken(extractBearerToken(authorization));
      return this.fnbOrders.updateKotOrOnlineStatus(storeId, orderId.trim(), kotId.trim(), body, String(token.sub || 'POS System'));
    }

    @Put('orders/:orderId/kots/:kotId/status')
    async replaceKotStatus(
      @Param('orderId') orderId: string,
      @Param('kotId') kotId: string,
      @Body() body: UpdateFnbKotStatusDto,
      @Headers('authorization') authorization?: string,
      @Headers('x-store-id') storeHeader?: string,
      @Headers('x-merchant-id') merchantHeader?: string,
    ) {
      const storeId = await this.authorizedStatusStore(authorization, storeHeader, merchantHeader);
      const token = verifyAccessToken(extractBearerToken(authorization));
      return this.fnbOrders.updateKotOrOnlineStatus(storeId, orderId.trim(), kotId.trim(), body, String(token.sub || 'POS System'));
    }

  @Patch('orders/:orderId/kots/:kotId/recall')
  async recallKot(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.recallKot(storeId, orderId.trim(), kotId.trim());
  }

  @Patch('orders/:orderId/kots/:kotId/cancel')
  async cancelKot(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: CancelFnbKotDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.cancelKot(storeId, orderId.trim(), kotId.trim(), body ?? {});
  }

  @Put('orders/:orderId/kots/:kotId/cancel')
  async replaceCancelledKot(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: CancelFnbKotDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.cancelKot(storeId, orderId.trim(), kotId.trim(), body ?? {});
  }

  @Patch('orders/:orderId/kots/:kotId/items/served')
  async markKotItemsServed(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: ServeFnbKotItemsDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.markKotItemsServed(storeId, orderId.trim(), kotId.trim(), body);
  }

  @Put('orders/:orderId/kots/:kotId/items/served')
  async replaceKotItemsServed(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: ServeFnbKotItemsDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.markKotItemsServed(storeId, orderId.trim(), kotId.trim(), body);
  }

  @Patch('orders/:orderId/kots/:kotId/items/cancel')
  async cancelKotItems(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: ServeFnbKotItemsDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.cancelKotItems(storeId, orderId.trim(), kotId.trim(), body);
  }

  @Put('orders/:orderId/kots/:kotId/items/cancel')
  async replaceCancelledKotItems(
    @Param('orderId') orderId: string,
    @Param('kotId') kotId: string,
    @Body() body: ServeFnbKotItemsDto,
    @Headers('authorization') authorization?: string,
    @Headers('x-store-id') storeHeader?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
  ) {
    const storeId = this.authorizedStoreAndMerchant(authorization, storeHeader, merchantHeader);
    return this.fnbOrders.cancelKotItems(storeId, orderId.trim(), kotId.trim(), body);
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
    if (flag.startsWith('cancel_')) return this.fnbOrders.cancelParent(storeId, id, body as CompleteFnbOrderDto);
    if (flag.startsWith('complete_')) return this.fnbOrders.completeParent(storeId, id, body as CompleteFnbOrderDto);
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
    if (!requestedMerchantId) throw new BadRequestException('x-merchant-id header is required');
    if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
    if (requestedMerchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
      throw new ForbiddenException('Requested merchant does not match the bearer token');
    }

    return this.fnbOrders.listKitchen(storeId, { orderType, zoneId, date });
  }

  private async authorizedStatusStore(
    authorization?: string, storeHeader?: string, merchantHeader?: string,
  ): Promise<string> {
    const token = verifyAccessToken(extractBearerToken(authorization));
    const storeId = String(storeHeader || '').trim();
    const merchantId = String(merchantHeader || '').trim();
    const tokenMerchantId = String(token.merchantId || '').trim();
    if (!storeId) throw new BadRequestException('x-store-id header is required');
    if (!merchantId) throw new BadRequestException('x-merchant-id header is required');
    if (!tokenMerchantId) throw new UnauthorizedException('Bearer token must include merchantId');
    if (merchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
      throw new ForbiddenException('Requested merchant does not match the bearer token');
    }
    await this.fnbOrders.authorizeStatusStore(storeId, tokenMerchantId);
    return storeId;
  }

  private authorizedStoreAndMerchant(
    authorization?: string,
    storeHeader?: string,
    merchantHeader?: string,
  ): string {
    const token = verifyAccessToken(extractBearerToken(authorization));
    const storeId = String(storeHeader || '').trim();
    const tokenStoreId = String(token.storeId || '').trim();
    const merchantId = String(merchantHeader || '').trim();
    const tokenMerchantId = String(token.merchantId || '').trim();

    if (!storeId) throw new BadRequestException('x-store-id header is required');
    if (!merchantId) throw new BadRequestException('x-merchant-id header is required');
    if (!tokenStoreId) throw new UnauthorizedException('POS employee bearer token must include a storeId claim');
    if (!tokenMerchantId) throw new UnauthorizedException('POS employee bearer token must include a merchantId claim');
    if (storeId.toLowerCase() !== tokenStoreId.toLowerCase()) {
      throw new ForbiddenException('Bearer token is not authorized for the requested store');
    }
    if (merchantId.toLowerCase() !== tokenMerchantId.toLowerCase()) {
      throw new ForbiddenException('Requested merchant does not match the bearer token');
    }
    return storeId;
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

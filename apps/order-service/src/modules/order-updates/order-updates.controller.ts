import { BadRequestException, Body, CanActivate, Controller, ExecutionContext, Headers, HttpCode, Inject, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { AddOrderItemsDto, ApplyDiscountDto, CancelOrderDto, UpdateOrderDto } from './dto/order-update.dto';
import { OrderUpdateService } from './services/order-update.service';

class OrderUpdateAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    verifyAccessToken(extractBearerToken(context.switchToHttp().getRequest().headers.authorization));
    return true;
  }
}

@Controller(['api/v1/orders', 'connector/api/v1/orders'])
@UseGuards(OrderUpdateAuthGuard)
export class OrderUpdatesController {
  constructor(@Inject(OrderUpdateService) private readonly updates: OrderUpdateService) {}

  @Put(':id')
  @HttpCode(200)
  update(
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @Headers('x-store-id') storeId?: string,
    @Headers('x-merchant-id') merchantId?: string,
  ) {
    const keys = Object.keys(body || {});
    const couponOnlyUpdate = Array.isArray(body?.coupon_lines)
      && !Array.isArray(body?.line_items)
      && !Array.isArray(body?.items)
      && keys.every((key) => key === 'coupon_lines' || key === 'status');
    if (couponOnlyUpdate) return this.updates.update(id, body as unknown as UpdateOrderDto);
    return this.updates.replace(id, body, { storeId, merchantId });
  }

  @Patch(':id')
  @HttpCode(200)
  updatePartial(
    @Param('id') id: string,
    @Body() body: UpdateOrderDto,
  ) {
    if (body.coupon_lines !== undefined) {
      throw new BadRequestException('Apply coupons with PUT /api/v1/orders/:id');
    }
    return this.updates.update(id, body);
  }

  @Post(':id/discounts')
  @HttpCode(200)
  applyDiscount(
    @Param('id') id: string,
    @Body() body: ApplyDiscountDto,
  ) {
    return this.updates.applyDiscount(id, body);
  }

  @Post(':id/items')
  @HttpCode(200)
  addItems(
    @Param('id') id: string,
    @Body() body: AddOrderItemsDto,
  ) {
    return this.updates.addItems(id, body);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @Param('id') id: string,
    @Body() body: CancelOrderDto,
  ) {
    return this.updates.cancel(id, body);
  }
}

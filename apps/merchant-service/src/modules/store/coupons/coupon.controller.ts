import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Inject, Param, Post, Put, Query } from '@nestjs/common';
import { IssuingCouponService } from './issuing-coupon.service';
import { parseIssuingCouponRequest } from './issuing-coupons';
import { CouponInputDto, CouponSyncDto } from './coupon.dto';
import { CouponService } from './coupon.service';

@Controller(['api/v1/coupons', 'connector/api/v1/coupons'])
export class CouponController {
  constructor(
    @Inject(CouponService) private readonly coupons: CouponService,
    @Inject(IssuingCouponService) private readonly issuing: IssuingCouponService,
  ) {}
  @Post() async create(@Body() body: CouponInputDto) { return { success: true, coupon: await this.coupons.create(body) }; }
  @Get() async list(@Query() query: any) { return { success: true, ...(await this.coupons.list(query.merchantId, query.storeId, Number(query.page || 1), Number(query.perPage || query.per_page || 25), query.includeDeleted === 'true')) }; }
  @Post('sync') async sync(@Body() body: CouponSyncDto) { return { success: true, ...(await this.coupons.synchronize(body.storeId, body.merchantId)) }; }
  @Get('issuing-coupons')
  @Post('issuing-coupons')
  @HttpCode(HttpStatus.OK)
  async issuingCoupons(
    @Body() body: { line_items?: unknown; store_id?: unknown; storeId?: unknown },
    @Headers('x-store-id') storeHeader?: string,
  ) {
    const request = parseIssuingCouponRequest(body, storeHeader);
    return {
      order_total: request.orderTotal,
      coupons: await this.issuing.findApplicable(request.lineItems, request.orderTotal, request.storeId),
    };
  }
  @Post(':id/retry-sync') async retry(@Param('id') id: string) { return { success: true, coupon: await this.coupons.retry(id) }; }
  @Get(':id') async get(@Param('id') id: string) { return { success: true, coupon: await this.coupons.get(id) }; }
  @Put(':id') async update(@Param('id') id: string, @Body() body: CouponInputDto) { return { success: true, coupon: await this.coupons.update(id, body) }; }
  @Delete(':id') async remove(@Param('id') id: string) { return { success: true, coupon: await this.coupons.remove(id) }; }
}

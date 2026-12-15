import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Inject, Param, Post, Put, Query } from '@nestjs/common';
import { IssuingCouponService } from './issuing-coupon.service';
import { parseIssuingCouponRequest } from './issuing-coupons';
import { CouponInputDto, CouponSyncDto } from './coupon.dto';
import { CouponService } from './coupon.service';

const couponFieldAliases: Record<string, string> = {
  merchant_id: 'merchantId', store_id: 'storeId', discount_type: 'discountType', date_expires: 'dateExpires',
  individual_use: 'individualUse', product_ids: 'productIds', excluded_product_ids: 'excludedProductIds',
  usage_limit: 'usageLimit', usage_limit_per_user: 'usageLimitPerUser', limit_usage_to_x_items: 'limitUsageToXItems',
  free_shipping: 'freeShipping', product_categories: 'productCategories', excluded_product_categories: 'excludedProductCategories',
  exclude_sale_items: 'excludeSaleItems', minimum_amount: 'minimumAmount', maximum_amount: 'maximumAmount',
  email_restrictions: 'emailRestrictions', required_product_ids: 'requiredProductIds', generate_coupon: 'generateCoupon',
  generate_type: 'generateType', generate_limit: 'generateLimit', meta_data: 'meta_data',
};

function normalizeCouponBody(body: CouponInputDto): CouponInputDto {
  const normalized = { ...(body as any) };
  for (const [snake, camel] of Object.entries(couponFieldAliases)) {
    if (normalized[snake] !== undefined) normalized[camel] = normalized[snake];
  }
  return normalized as CouponInputDto;
}

function toSnakeCase(value: any): any {
  if (Array.isArray(value)) return value.map(toSnakeCase);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), toSnakeCase(item),
  ]));
}

@Controller(['api/v1/coupons', 'connector/api/v1/coupons'])
export class CouponController {
  constructor(
    @Inject(CouponService) private readonly coupons: CouponService,
    @Inject(IssuingCouponService) private readonly issuing: IssuingCouponService,
  ) {}
  @Post() async create(@Body() body: CouponInputDto) { return toSnakeCase({ success: true, coupon: await this.coupons.create(normalizeCouponBody(body)) }); }
  @Get() async list(@Query() query: any) { return toSnakeCase({ success: true, ...(await this.coupons.list(query.merchant_id ?? query.merchantId, query.store_id ?? query.storeId, Number(query.page || 1), Number(query.per_page ?? query.perPage ?? 25), (query.include_deleted ?? query.includeDeleted) === 'true')) }); }
  @Post('sync') async sync(@Body() body: CouponSyncDto) { const normalized = normalizeCouponBody(body as any) as any; return { success: true, ...(await this.coupons.synchronize(normalized.storeId, normalized.merchantId)) }; }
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
  @Post(':id/retry-sync') async retry(@Param('id') id: string) { return toSnakeCase({ success: true, coupon: await this.coupons.retry(id) }); }
  @Get(':id') async get(@Param('id') id: string) { return toSnakeCase({ success: true, coupon: await this.coupons.get(id) }); }
  @Put(':id') async update(@Param('id') id: string, @Body() body: CouponInputDto) { return toSnakeCase({ success: true, coupon: await this.coupons.update(id, normalizeCouponBody(body)) }); }
  @Delete(':id') async remove(@Param('id') id: string) { return toSnakeCase({ success: true, coupon: await this.coupons.remove(id) }); }
}

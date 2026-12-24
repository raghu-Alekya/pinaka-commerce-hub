import { Body, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, HttpStatus, Inject, Param, Post, Put, Query, UnauthorizedException } from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pinaka-delivery-hub/auth';
import { IssuingCouponService } from './issuing-coupon.service';
import { parseIssuingCouponRequest } from './issuing-coupons';
import { CouponInputDto, CouponSyncDto } from './coupon.dto';
import { CouponService } from './coupon.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (body.is_issued !== undefined) normalized.generateCoupon = body.is_issued;
  if (body.coupon_generate_type !== undefined) normalized.generateType = body.coupon_generate_type;
  if (body.coupon_usage_limit !== undefined) normalized.generateLimit = body.coupon_usage_limit;
  if (body.issuing_coupon_usage_limit !== undefined) normalized.generateLimit = body.issuing_coupon_usage_limit;
  return normalized as CouponInputDto;
}

function toSnakeCase(value: any): any {
  if (Array.isArray(value)) return value.map(toSnakeCase);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  if (value.id && value.code !== undefined && value.storeId && value.merchantId) {
    const meta: Array<{ key?: unknown; value?: unknown }> = Array.isArray(value.couponMetadata?.meta_data)
      ? value.couponMetadata.meta_data : [];
    const setting = (key: string) => meta.find((entry) => entry?.key === key)?.value;
    const enabled = ['yes', 'true', '1'].includes(String(setting('_pinaka_enable_generate_coupon') ?? '').toLowerCase());
    const limit = Number(setting('_pinaka_generate_coupon_limit'));
    value = {
      ...value,
      isIssued: enabled,
      couponGenerateType: setting('_pinaka_generate_coupon_type') ?? null,
      issuingCouponUsageLimit: Number.isSafeInteger(limit) && limit > 0 ? limit : null,
    };
  }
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
  @Get()
  async list(
    @Query() query: any,
    @Headers('authorization') authorization?: string,
  ) {
    const scope = this.authenticatedScope(authorization);
    const merchantId = query.merchant_id ?? query.merchantId;
    const storeId = query.store_id ?? query.storeId;
    this.assertScope(scope, merchantId, storeId);
    return toSnakeCase({ success: true, ...(await this.coupons.list(String(merchantId), String(storeId), Number(query.page || 1), Number(query.per_page ?? query.perPage ?? 25), (query.include_deleted ?? query.includeDeleted) === 'true')) });
  }
  @Get('get-all-coupons')
  listAll(
    @Query() query: any,
    @Headers('authorization') authorization?: string,
  ) {
    return this.list(query, authorization);
  }
  @Post() async create(@Body() body: CouponInputDto, @Headers('authorization') authorization?: string) { return toSnakeCase({ success: true, coupon: await this.coupons.create(normalizeCouponBody(body), this.auditActor(authorization)) }); }
  @Post('sync') async sync(@Body() body: CouponSyncDto) { const normalized = normalizeCouponBody(body as any) as any; return { success: true, ...(await this.coupons.synchronize(normalized.storeId, normalized.merchantId)) }; }
  @Get('issuing-coupons')
  @Post('issuing-coupons')
  @HttpCode(HttpStatus.OK)
  async issuingCoupons(
    @Body() body: { line_items?: unknown; store_id?: unknown; storeId?: unknown },
    @Headers('x-store-id') storeHeader?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const scope = this.authenticatedScope(authorization);
    const request = parseIssuingCouponRequest(body, storeHeader);
    if (!request.storeId) throw new ForbiddenException('A store-scoped bearer token is required');
    const merchantId = await this.coupons.merchantIdForStore(request.storeId);
    this.assertScope(scope, merchantId, request.storeId);
    return {
      order_total: request.orderTotal,
      coupons: await this.issuing.findApplicable(request.lineItems, request.orderTotal, request.storeId),
    };
  }
  @Post(':id/retry-sync') async retry(@Param('id') id: string) { return toSnakeCase({ success: true, coupon: await this.coupons.retry(id) }); }
  @Get(':id') async get(@Param('id') id: string) { return toSnakeCase({ success: true, coupon: await this.coupons.get(id) }); }
  @Put(':id') async update(@Param('id') id: string, @Body() body: CouponInputDto, @Headers('authorization') authorization?: string) { return toSnakeCase({ success: true, coupon: await this.coupons.update(id, normalizeCouponBody(body), this.auditActor(authorization)) }); }
  @Delete(':id') async remove(@Param('id') id: string, @Headers('authorization') authorization?: string) { return toSnakeCase({ success: true, coupon: await this.coupons.remove(id, this.auditActor(authorization)) }); }

  private auditActor(authorization?: string): string | undefined {
    if (!authorization) return undefined;
    const token = verifyAccessToken(extractBearerToken(authorization));
    const actor = String(token.employeeId || (String(token.accountType || '').toLowerCase() === 'employee' ? token.sub : '') || '').trim();
    return UUID.test(actor) ? actor : undefined;
  }

  private authenticatedScope(authorization?: string): { merchantId: string; storeId: string } {
    const token = verifyAccessToken(extractBearerToken(authorization));
    const merchantId = String(token.merchantId || '').trim();
    const storeId = String(token.storeId || '').trim();
    if (!merchantId && !storeId) {
      const role = String(token.role || '').trim().toUpperCase();
      if (['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(role)) return { merchantId: '', storeId: '' };
      throw new UnauthorizedException('Bearer token must include merchantId and storeId claims');
    }
    if (merchantId && !storeId) return { merchantId, storeId: '' };
    if (!merchantId || !storeId) throw new UnauthorizedException('Bearer token must include merchantId and storeId claims');
    return { merchantId, storeId };
  }

  private assertScope(
    scope: { merchantId: string; storeId: string },
    merchantId: unknown,
    storeId: unknown,
  ): void {
    if (typeof merchantId !== 'string' || typeof storeId !== 'string') {
      throw new ForbiddenException('A merchant and store scope is required');
    }
    if (!scope.merchantId && !scope.storeId) return;
    if ((scope.merchantId && merchantId.trim().toLowerCase() !== scope.merchantId.toLowerCase()) ||
        (scope.storeId && storeId.trim().toLowerCase() !== scope.storeId.toLowerCase())) {
      throw new ForbiddenException('Bearer token is not authorized for the requested merchant and store');
    }
  }
}

import { MerchantRepository } from './merchant.repository';
import { Controller, ForbiddenException, Get, Headers, HttpException, Inject, Param, ParseUUIDPipe, Query, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { MerchantDashboardService } from './merchant-dashboard.service';

type MerchantRequest = { user?: { merchantId?: string; accountType?: string; storeId?: string } };

@Controller('api/v1/merchant-dashboard')
export class MerchantDashboardController {
  constructor(@Inject(MerchantDashboardService) private readonly dashboard: MerchantDashboardService) {}

  @Get('stores')
  stores(@Req() request: MerchantRequest) {
    return this.dashboard.stores(this.merchantId(request));
  }

  @Get('overview')
  overview(
    @Req() request: MerchantRequest,
    @Query('store_id') storeId?: string,
    // Backward compatibility for clients still sending the original camelCase query key.
    @Query('storeId') legacyStoreId?: string,
    @Query('period') period?: string,
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    return this.dashboard.overview(this.merchantId(request), storeId || legacyStoreId, period, startDate, endDate);
  }

  private merchantId(request: MerchantRequest): string {
    const user = request.user;
    if (!user?.merchantId || !['merchant', 'employee'].includes(String(user.accountType).toLowerCase())) {
      throw new UnauthorizedException('A merchant account is required');
    }
    return user.merchantId;
  }
}

type CustomerRequest = {
  user?: { role?: string; accountType?: string; merchantId?: string };
};

@Controller('api/v1/customers')
export class CustomersController {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}

  @Get()
  async list(@Req() request: CustomerRequest, @Query('store_id') storeId?: string) {
    const user = request.user;
    const role = String(user?.role ?? '').toUpperCase();
    const accountType = String(user?.accountType ?? '').toLowerCase();
    const isOwner = ['OWNER', 'ADMIN', 'SUPER_ADMIN', 'ADMINISTRATOR'].includes(role);
    const isMerchant = accountType === 'merchant' && Boolean(user?.merchantId);
    if (!isOwner && !isMerchant) {
      throw new ForbiddenException('An owner or merchant login is required');
    }

    const merchantId = isMerchant ? user!.merchantId! : user?.merchantId ?? null;
    const rows = await this.merchants.requireDataSource().query(`
      SELECT customer.id,
             customer.name,
             customer.mobile AS phone,
             customer.email,
             customer.store_id AS store_id,
             store.store_name AS store_name
        FROM public.store_customers AS customer
        JOIN public.stores AS store ON store.id = customer.store_id
       WHERE ($1::text IS NULL OR store.merchant_id::text = $1)
         AND ($2::text IS NULL OR customer.store_id::text = $2)
       ORDER BY customer.name ASC NULLS LAST, customer.id ASC`,
      [merchantId, storeId?.trim() || null],
    );

    return { success: true, count: rows.length, customers: rows };
  }
}

type ProxyRequest = { originalUrl?: string };

@Controller(['api/v1/stores', 'connector/api/v1/stores'])
export class StoreCustomersProxyController {
  @Get(':storeId/customers')
  async list(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Req() request: ProxyRequest,
    @Headers('authorization') authorization?: string,
    @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-pch-web-console') webConsole?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    const baseUrl = (process.env.ORDER_SERVICE_URL || `http://127.0.0.1:${process.env.ORDER_SERVICE_PORT || '3002'}`)
      .replace(/\/+$/, '');
    const incomingUrl = new URL(request.originalUrl || '/', 'http://localhost');
    const upstreamUrl = new URL(`/api/v1/stores/${encodeURIComponent(storeId)}/customers`, baseUrl);
    upstreamUrl.search = incomingUrl.search;

    try {
      const upstream = await fetch(upstreamUrl, {
        method: 'GET',
        headers: {
          ...(authorization ? { authorization } : {}),
          ...(merchantId ? { 'x-merchant-id': merchantId } : {}),
          ...(webConsole ? { 'x-pch-web-console': webConsole } : {}),
          ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
        },
      });
      const rawBody = await upstream.text();
      let body: unknown = rawBody;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        // Preserve non-JSON upstream responses as text.
      }
      if (!upstream.ok) throw new HttpException(body as string | Record<string, unknown>, upstream.status);
      return body;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Customer service is unavailable');
    }
  }
}

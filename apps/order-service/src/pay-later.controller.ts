import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { OrderRepository } from './order.repository';
import { PayLaterCustomerRepository } from './pay-later-customer.repository';
import { LoyaltyService } from './loyalty/loyalty.service';

@Controller(['api/v1/stores', 'connector/api/v1/stores'])
export class PayLaterController {
  constructor(
    @Inject(OrderRepository) private readonly orders: OrderRepository,
    @Inject(PayLaterCustomerRepository) private readonly payLaterCustomers: PayLaterCustomerRepository,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
  ) {}

  private async authorizeStore(storeId: string, authorization?: string) {
    const session = verifyAccessToken(extractBearerToken(authorization));
    const merchantId = ['merchant', 'employee'].includes(String(session.accountType || '').toLowerCase())
      ? session.merchantId
      : undefined;
    await this.orders.assertPayLaterStoreAccess(storeId, merchantId, session.storeId);
    return session;
  }

  @Get(':storeId/pay-later/customers')
  async customers(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.authorizeStore(storeId, authorization);
    await this.payLaterCustomers.ensure();
    const customers = await this.orders.listPayLaterCustomers(storeId);
    return { success: true, store_id: storeId, count: customers.length, customers };
  }

  @Get(':storeId/customers')
  async storeCustomers(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Headers('authorization') authorization?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
    @Query('store_type_id') storeTypeId?: string,
    @Query('storeTypeId') legacyStoreTypeId?: string,
    @Query('customer_type') customerType?: string,
    @Query('customerType') legacyCustomerType?: string,
    @Query('search') search?: string,
    @Query('points_filter') pointsFilter?: string,
    @Query('pointsFilter') legacyPointsFilter?: string,
    @Query('page') pageValue?: string,
    @Query('page_size') pageSizeValue?: string,
    @Query('pageSize') legacyPageSize?: string,
    @Query('rows_per_page') rowsPerPage?: string,
  ) {
    const session = verifyAccessToken(extractBearerToken(authorization));
    const accountType = String(session.accountType || '').toLowerCase();
    const role = String(session.role || session.roleCode || session.roleName || '').toUpperCase();
    const isMerchant = ['merchant', 'employee'].includes(accountType) && Boolean(session.merchantId);
    let isOwner = accountType !== 'employee' && (
      ['OWNER', 'ADMIN', 'SUPER_ADMIN', 'ADMINISTRATOR'].includes(role)
      || ['owner', 'platform'].includes(accountType)
    );
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    if (!isOwner && !isMerchant && accountType !== 'employee') {
      const userRows = await db.query(`
        SELECT role
          FROM public.users
         WHERE id::text = $1
            OR lower(email) = lower($2)
         LIMIT 1`, [session.sub, session.email || '']);
      const databaseRole = String(userRows[0]?.role || '').trim().toUpperCase();
      isOwner = ['OWNER', 'ADMIN', 'SUPER_ADMIN', 'ADMINISTRATOR'].includes(databaseRole);
    }
    if (!isMerchant && !isOwner) throw new ForbiddenException('An owner or merchant login is required');
    if (isMerchant && merchantHeader && String(session.merchantId).toLowerCase() !== merchantHeader.trim().toLowerCase()) {
      throw new ForbiddenException('x-merchant-id does not match the authenticated merchant');
    }
    if (isMerchant && session.storeId && session.storeId !== storeId) {
      throw new ForbiddenException('The access token is not scoped to this store');
    }

    const merchantId = isMerchant ? String(session.merchantId) : merchantHeader?.trim() || null;
    const stores = await db.query(`
      SELECT s.id, s.merchant_id, s.store_type_id, row_to_json(st) AS store_type_details, st.name AS store_type_name,
             st.store_type_code
        FROM public.stores s
        JOIN public.store_types st ON st.id = s.store_type_id
       WHERE s.id = $1::uuid
         AND ($2::uuid IS NULL OR s.merchant_id = $2::uuid)
       LIMIT 1`, [storeId, merchantId]);
    const store = stores[0];
    if (!store) throw new BadRequestException('Store was not found for this merchant');
    const requestedStoreTypeId = String(storeTypeId || legacyStoreTypeId || '').trim();
    if (!requestedStoreTypeId) throw new BadRequestException('store_type_id is required');
    if (requestedStoreTypeId.toLowerCase() !== String(store.store_type_id).toLowerCase()) {
      throw new BadRequestException('store_type_id does not match this store');
    }

    const grocery = /grocer(?:y|ies)/i.test(`${store.store_type_name || ''} ${store.store_type_code || ''}`.replace(/[_-]+/g, ' '));
    const requestedType = String(customerType || legacyCustomerType || '').trim().toLowerCase();
    const type = grocery ? (requestedType || 'all') : 'loyalty';
    if (!['all', 'customers', 'loyalty', 'paylater', 'pay_later'].includes(type)) {
      throw new BadRequestException('customer_type must be all, customers, loyalty, or paylater');
    }

    await this.payLaterCustomers.ensure();
    const scope = { merchantId: String(store.merchant_id), storeId, actorId: session.sub };
    // In this API, "customers" means the store's regular loyalty customer
    // records. They are maintained by LoyaltyService, not store_customers.
    const loyaltyResult = ['all', 'customers', 'loyalty'].includes(type)
      ? await this.loyalty.allCustomers(scope)
      : null;
    const payLaterRows = ['customers', 'loyalty'].includes(type)
      ? []
      : type === 'paylater' || type === 'pay_later'
        ? await this.orders.listPayLaterCustomers(storeId)
        : grocery
          ? (loyaltyResult?.data || []).filter((customer: Record<string, unknown>) => customer.customer_type === 'paylater')
          : [];
    const regularCustomers = (loyaltyResult?.data || []).filter(
      (customer: Record<string, unknown>) => customer.customer_type === 'loyalty',
    );
    let customers = type === 'customers'
      ? regularCustomers
      : type === 'paylater' || type === 'pay_later'
      ? payLaterRows
      : (loyaltyResult?.data || []).filter((customer: Record<string, unknown>) => customer.customer_type === 'loyalty');
    if (type === 'all' && grocery) customers = [...customers, ...payLaterRows];

    const rawSearch = String(search || '').trim().toLowerCase();
    const searchText = ['undefined', 'null'].includes(rawSearch) ? '' : rawSearch;
    const pointsFilterValue = String(pointsFilter || legacyPointsFilter || '').trim().toLowerCase();
    if (pointsFilterValue && !['available', 'redeemed', 'expired'].includes(pointsFilterValue)) {
      throw new BadRequestException('points_filter must be available, redeemed, or expired');
    }
    const totalBeforeFilters = customers.length;
    if (searchText && type !== 'customers') {
      customers = customers.filter((customer: Record<string, unknown>) =>
      `${customer.customer_name || customer.name || ''} ${customer.contact || customer.phone || customer.mobile || ''} ${customer.id || customer.user_id || ''}`
          .toLowerCase().includes(searchText));
    }
    if (pointsFilterValue && type === 'loyalty') {
      customers = customers.filter((customer: Record<string, unknown>) => Number(customer[pointsFilterValue]) > 0);
    }
    const page = Math.max(1, Number.parseInt(pageValue || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(pageSizeValue || legacyPageSize || rowsPerPage || '100', 10) || 100));
    const total = customers.length;
    const pagedCustomers = customers.slice((page - 1) * pageSize, page * pageSize);
    const responseCustomers = pagedCustomers.map((customer: Record<string, unknown>) =>
      customer.customer_type === 'paylater'
        ? {
            ...customer,
            customer_name: customer.customer_name || customer.name,
            phone: customer.phone || customer.contact || customer.mobile,
            total_orders: Number(customer.total_orders) || 0,
            order_total: Number(customer.order_total) || 0,
            total_paid: Number(customer.total_paid) || 0,
            balance: customer.balance ?? customer.balance_amount,
            balance_amount: customer.balance_amount ?? customer.balance,
          }
        : {
            ...customer,
            customer_name: customer.customer_name || customer.name,
            phone: customer.phone || customer.contact || customer.mobile,
          },
    );
    const counts = {
      customers: regularCustomers.length,
      loyalty: Number(loyaltyResult?.total_loyalty_customers) || 0,
      paylater: Number(loyaltyResult?.total_paylater_customers) || payLaterRows.length,
    };

    return {
      success: true,
      store_id: storeId,
      store_type_id: String(store.store_type_id),
      store_type: grocery ? 'grocery' : 'convenience',
      customer_type: type,
      counts,
      total_customers: totalBeforeFilters,
      page,
      page_size: pageSize,
      total_pages: Math.max(1, Math.ceil(total / pageSize)),
      customers: responseCustomers,
      storeType: store.store_type_details,
      storeTypeId: String(store.store_type_id),
    };
  }

  @Post(':storeId/pay-later/customers')
  async createCustomer(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Body() body: { name?: unknown; email?: unknown; mobile?: unknown; phone?: unknown; enable_paylater?: unknown },
    @Headers('authorization') authorization?: string,
    @Headers('x-merchant-id') merchantHeader?: string,
    @Res({ passthrough: true }) response?: { status: (code: number) => unknown },
  ) {
    const session = await this.authorizeStore(storeId, authorization);
    const merchantId = String(merchantHeader || session.merchantId || '').trim();
    if (!merchantId) throw new BadRequestException('x-merchant-id header is required');
    await this.orders.assertPayLaterStoreAccess(storeId, merchantId, session.storeId);
    const email = String(body?.email ?? '').trim();
    const mobile = String(body?.mobile ?? body?.phone ?? '').trim();
    if (!email && !mobile) throw new BadRequestException('email or mobile is required');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException('email must be valid');
    if (body?.enable_paylater !== undefined && typeof body.enable_paylater !== 'boolean') {
      throw new BadRequestException('enable_paylater must be a boolean');
    }
    const name = String(body?.name ?? '').trim() || email || mobile;
    if (name.length > 150) throw new BadRequestException('name must be 150 characters or fewer');
    const result = await this.payLaterCustomers.create(merchantId, storeId, {
      name,
      email: email || null,
      mobile: mobile || null,
      enablePayLater: body?.enable_paylater === true,
      actorId: String(session.sub),
    });
    const customer = customerResponse(result.customer);
    response?.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return {
      success: true,
      message: result.customer.pay_later_enabled
        ? result.created ? 'Pay Later customer created successfully.' : 'Pay Later customer already exists.'
        : result.created ? 'Customer created; Pay Later is disabled.' : 'Customer already exists; Pay Later is disabled.',
      customer,
      tag: 'paylater',
      enable_paylater: result.customer.pay_later_enabled,
      created: result.created,
    };
  }

  @Get(':storeId/pay-later/customers/:customerId')
  async customerSummary(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('customerId') customerId: string,
    @Query('quick_filter') quickFilter?: string,
    @Query('from_date') fromDateSnake?: string,
    @Query('to_date') toDateSnake?: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.authorizeStore(storeId, authorization);
    return this.orders.getPayLaterCustomerSummary(storeId, customerId, {
      quickFilter,
      fromDate: fromDateSnake,
      toDate: toDateSnake,
    });
  }

  @Get(':storeId/pay-later/customers/:customerId/orders/:orderId')
  async orderDetails(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('customerId') customerId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.authorizeStore(storeId, authorization);
    return this.orders.getPayLaterOrderDetails(storeId, customerId, orderId);
  }

  @Post(':storeId/pay-later/orders/:orderId/payments')
  async receivePayment(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Body() body: { amount?: unknown; payment_method?: unknown },
    @Headers('authorization') authorization?: string,
  ) {
    const session = await this.authorizeStore(storeId, authorization);
    const amount = Number(body?.amount);
    const paymentMethod = String(body?.payment_method ?? '').trim().toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('amount must be greater than zero');
    if (!['cash', 'card', 'bank transfer', 'bank_transfer', 'other'].includes(paymentMethod)) {
      throw new BadRequestException('payment_method must be cash, card, bank transfer, or other');
    }
    const actor = session.sub;
    return this.orders.receivePayLaterPayment(storeId, orderId, amount, paymentMethod, actor);
  }

  @Delete(':storeId/pay-later/orders/:orderId/payments/:paymentId')
  async voidPayment(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Param('paymentId', new ParseUUIDPipe()) paymentId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const session = await this.authorizeStore(storeId, authorization);
    const actor = session.sub;
    return this.orders.voidPayLaterPayment(storeId, orderId, paymentId, actor);
  }
}

@Controller('api/v1/pay-later')
export class PayLaterConnectorController {
  constructor(
    @Inject(OrderRepository) private readonly orders: OrderRepository,
    @Inject(PayLaterCustomerRepository) private readonly payLaterCustomers: PayLaterCustomerRepository,
  ) {}

  @Get('get-all-customers')
  async customers(
    @Headers('authorization') authorization?: string,
    @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string,
  ) {
    const session = verifyAccessToken(extractBearerToken(authorization));
    const merchant = String(merchantId || '').trim();
    const store = String(storeId || '').trim();
    if (!merchant) throw new BadRequestException('x-merchant-id header is required');
    if (!store) throw new BadRequestException('x-store-id header is required');
    await this.orders.assertPayLaterStoreAccess(store, merchant, session.storeId);
    await this.payLaterCustomers.ensure();
    const customers = await this.orders.listPayLaterCustomers(store);
    return { success: true, store_id: store, count: customers.length, customers };
  }
}

function customerResponse(customer: Record<string, unknown>): Record<string, unknown> {
  const response = { ...customer };
  delete response.created_by;
  delete response.updated_by;
  delete response.created_by_name;
  delete response.updated_by_name;
  return response;
}

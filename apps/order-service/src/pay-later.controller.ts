import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { OrderRepository } from './order.repository';
import { PayLaterCustomerRepository } from './pay-later-customer.repository';

@Controller(['api/v1/stores', 'connector/api/v1/stores'])
export class PayLaterController {
  constructor(
    @Inject(OrderRepository) private readonly orders: OrderRepository,
    @Inject(PayLaterCustomerRepository) private readonly payLaterCustomers: PayLaterCustomerRepository,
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

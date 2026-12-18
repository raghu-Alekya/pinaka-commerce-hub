import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { OrderRepository, createDiscountConfirmation, discountRequestHash, readDiscountConfirmation } from './order.repository';
import { HttpException } from '@nestjs/common';
import { OrderStatus, OrderType, PaymentMethod, PaymentStatus } from './entities/order.entity';
import { StoreOrderEntity } from './entities/store-order.entity';

type Update = { sql: string; parameters: unknown[] };

async function allocate(
  payments: Array<{ id: string; payment_method: string; amount: number; refund_amount: number }>,
  amount: number,
) {
  const updates: Update[] = [];
  const manager = {
    query: async (sql: string, parameters: unknown[]) => {
      updates.push({ sql, parameters });
      return [];
    },
  };
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const method = (repository as any).applyRefundToPayments.bind(repository);
  const paymentMethod = await method(manager, payments, amount, {
    refund_id: 'refund-1',
    refund_type: 'partial',
  });
  return { updates, paymentMethod };
}

test('refund updates the existing payment row without inserting a refund row', async () => {
  const result = await allocate([
    { id: 'payment-1', payment_method: 'cash', amount: 80, refund_amount: 0 },
  ], 25);

  assert.equal(result.updates.length, 1);
  assert.match(result.updates[0].sql, /^\s*UPDATE public\.store_pos_payments/);
  assert.doesNotMatch(result.updates[0].sql, /INSERT\s+INTO/i);
  assert.deepEqual(result.updates[0].parameters.slice(0, 2), ['payment-1', 25]);
  assert.equal(result.paymentMethod, 'cash');
});

test('full refund consumes every remaining split-payment balance', async () => {
  const result = await allocate([
    { id: 'cash-payment', payment_method: 'cash', amount: 60, refund_amount: 0 },
    { id: 'card-payment', payment_method: 'card', amount: 40, refund_amount: 0 },
  ], 100);

  assert.deepEqual(result.updates.map(({ parameters }) => parameters.slice(0, 2)), [
    ['cash-payment', 60],
    ['card-payment', 40],
  ]);
});

test('partial refund is distributed over the actual remaining payment capacity', async () => {
  const result = await allocate([
    { id: 'payment-1', payment_method: 'cash', amount: 60, refund_amount: 30 },
    { id: 'payment-2', payment_method: 'card', amount: 40, refund_amount: 0 },
  ], 35);

  assert.deepEqual(result.updates.map(({ parameters }) => parameters.slice(0, 2)), [
    ['payment-1', 15],
    ['payment-2', 20],
  ]);
});

test('refund allocation remains exact to one cent', async () => {
  const result = await allocate([
    { id: 'payment-1', payment_method: 'cash', amount: 1, refund_amount: 0 },
    { id: 'payment-2', payment_method: 'card', amount: 1, refund_amount: 0 },
  ], 0.01);

  assert.equal(result.updates.length, 1);
  assert.deepEqual(result.updates[0].parameters.slice(0, 2), ['payment-1', 0.01]);
});

test('refund exceeding captured payment balance is rejected before any update', async () => {
  await assert.rejects(
    allocate([
      { id: 'payment-1', payment_method: 'cash', amount: 50, refund_amount: 20 },
    ], 30.01),
    BadRequestException,
  );
});

test('full refund uses every remaining captured cent after an earlier partial refund', async () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const remaining = (repository as any).remainingPaymentAmount([
    { amount: 35.90, refund_amount: 8.64 },
  ]);
  assert.equal(remaining, 27.26);

  const result = await allocate([
    { id: 'payment-1', payment_method: 'cash', amount: 35.90, refund_amount: 8.64 },
  ], remaining);
  assert.deepEqual(result.updates[0].parameters.slice(0, 2), ['payment-1', 27.26]);
});

test('refunding the final remaining item quantities marks the order fully refunded', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const fullyRefunded = (repository as any).areAllLineItemsRefunded(
    [
      { id: 'item-1', quantity: 2 },
      { id: 'item-2', quantity: 3 },
    ],
    [{ order_item_id: 'item-1', quantity: 2 }],
    [{ order_item_id: 'item-2', quantity: 3 }],
  );
  assert.equal(fullyRefunded, true);
});

test('canonical item IDs determine completion when the POS snapshot has no IDs', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const storedLines = [
    { name: 'First', product_id: 1, quantity: 1, total: 5 },
    { name: 'Second', product_id: 2, quantity: 1, total: 5 },
  ];
  const canonicalLines = [
    { id: 'item-1', quantity: 1, total: 5 },
    { id: 'item-2', quantity: 1, total: 5 },
  ];
  const completionLines = canonicalLines.length ? canonicalLines : storedLines;

  assert.equal((repository as any).areAllLineItemsRefunded(
    completionLines,
    [{ order_item_id: 'item-1', quantity: 1 }],
    [{ order_item_id: 'item-2', quantity: 1 }],
  ), true);
});

test('an order remains partial while any item quantity is still refundable', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const fullyRefunded = (repository as any).areAllLineItemsRefunded(
    [
      { id: 'item-1', quantity: 2 },
      { id: 'item-2', quantity: 3 },
    ],
    [{ order_item_id: 'item-1', quantity: 1 }],
    [{ order_item_id: 'item-2', quantity: 3 }],
  );
  assert.equal(fullyRefunded, false);
});

test('a refund on a later local date creates a refund tracking row', async () => {
  const queries: Update[] = [];
  const manager = {
    query: async (sql: string, parameters: unknown[]) => {
      queries.push({ sql, parameters });
      return [];
    },
  };
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const previousDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

  await (repository as any).applyRefundToPayments(manager, [{
    id: 'payment-day-1', order_id: 'order-1', merchant_id: 'merchant-1', store_id: 'store-1',
    local_id: 'payment-1', payment_type: 'pos_payment', payment_method: 'cash',
    amount: 50, order_total: 50, remaining: 40, refund_amount: 10, currency: 'USD',
    status: 'partially-refunded', metadata: { refund_history: [{ created_at: previousDate }] },
  }], 5, { refund_id: 'refund-day-2', created_at: new Date().toISOString() }, 'UTC');

  assert.equal(queries.length, 3);
  assert.match(queries[0].sql, /^\s*UPDATE public\.store_pos_payments/);
  assert.deepEqual(queries[0].parameters.slice(0, 2), ['payment-day-1', 5]);
  assert.match(queries[1].sql, /^\s*UPDATE public\.store_pos_payments/);
  assert.match(queries[2].sql, /^\s*INSERT INTO public\.store_pos_payments/);
  assert.match(queries[2].sql, /\$20, 'refund', false/);
  assert.equal(queries[2].parameters[14], 5);
  assert.match(String(queries[2].parameters[18]), /"daily_refund_tracking":true/);
  assert.match(String(queries[2].parameters[18]), /"refund_date":/);
  assert.equal(queries[2].parameters[19], 'partially-refunded');
});

test('a later-date refund creates a row for TypeORM wrapped DML results', async () => {
  const queries: Update[] = [];
  const manager = {
    query: async (sql: string, parameters: unknown[]) => {
      queries.push({ sql, parameters });
      return queries.length === 2 ? [[], 0] : [];
    },
  };
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const previousDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

  await (repository as any).applyRefundToPayments(manager, [{
    id: 'payment-day-1', order_id: 'order-1', merchant_id: 'merchant-1', store_id: 'store-1',
    local_id: 'payment-1', payment_type: 'pos_payment', payment_method: 'cash',
    amount: 50, order_total: 50, remaining: 40, refund_amount: 10, currency: 'USD',
    status: 'partially-refunded', metadata: { refund_history: [{ created_at: previousDate }] },
  }], 5, { refund_id: 'refund-day-2', created_at: new Date().toISOString() }, 'UTC');

  assert.equal(queries.length, 3);
  assert.match(queries[2].sql, /^\s*INSERT INTO public\.store_pos_payments/);
});

test('multiple refunds on the same later local date update one daily refund row', async () => {
  const queries: Update[] = [];
  const manager = {
    query: async (sql: string, parameters: unknown[]) => {
      queries.push({ sql, parameters });
      return queries.length === 2 ? [{ id: 'daily-refund-row' }] : [];
    },
  };
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const today = new Date().toISOString();

  await (repository as any).applyRefundToPayments(manager, [{
    id: 'payment-day-1', order_id: 'order-1', merchant_id: 'merchant-1', store_id: 'store-1',
    local_id: 'payment-1', payment_type: 'pos_payment', payment_method: 'cash',
    amount: 50, order_total: 50, remaining: 35, refund_amount: 15, currency: 'USD',
    status: 'partially-refunded', metadata: { refund_history: [{ created_at: today }] },
  }], 5, { refund_id: 'refund-same-day', created_at: today }, 'UTC');

  assert.equal(queries.length, 2);
  assert.match(queries[0].sql, /^\s*UPDATE public\.store_pos_payments/);
  assert.match(queries[1].sql, /^\s*UPDATE public\.store_pos_payments/);
  assert.match(queries[1].sql, /entry_type = 'refund'/);
  assert.doesNotMatch(queries.map(({ sql }) => sql).join('\n'), /INSERT INTO public\.store_pos_payments/);
  assert.deepEqual(queries[1].parameters.slice(0, 2), ['payment-day-1', 5]);
  assert.equal(queries[1].parameters[5], 'partially-refunded');
});

test('a same-day update recognizes TypeORM wrapped returned rows', async () => {
  const queries: Update[] = [];
  const manager = {
    query: async (sql: string, parameters: unknown[]) => {
      queries.push({ sql, parameters });
      return queries.length === 2 ? [[{ id: 'daily-refund-row' }], 1] : [];
    },
  };
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const previousDate = '2026-10-21T12:00:00.000Z';
  const nextDate = '2026-10-22T12:00:00.000Z';

  await (repository as any).applyRefundToPayments(manager, [{
    id: 'payment-day-1', order_id: 'order-1', merchant_id: 'merchant-1', store_id: 'store-1',
    local_id: 'payment-1', payment_type: 'pos_payment', payment_method: 'cash',
    amount: 50, order_total: 50, remaining: 40, refund_amount: 10, currency: 'USD',
    status: 'partially-refunded', metadata: { refund_history: [{ created_at: previousDate }] },
  }], 5, { refund_id: 'refund-day-2-again', created_at: nextDate }, 'UTC');

  assert.equal(queries.length, 2);
  assert.doesNotMatch(queries.map(({ sql }) => sql).join('\n'), /INSERT INTO public\.store_pos_payments/);
});

test('a later-date final refund marks the daily row refunded', async () => {
  const queries: Update[] = [];
  const manager = {
    query: async (sql: string, parameters: unknown[]) => {
      queries.push({ sql, parameters });
      return [];
    },
  };
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;

  await (repository as any).applyRefundToPayments(manager, [{
    id: 'payment-day-1', order_id: 'order-1', merchant_id: 'merchant-1', store_id: 'store-1',
    local_id: 'payment-1', payment_type: 'pos_payment', payment_method: 'cash',
    amount: 50, order_total: 50, remaining: 5, refund_amount: 45, currency: 'USD',
    status: 'partially-refunded', metadata: { refund_history: [{ created_at: '2026-10-21T12:00:00.000Z' }] },
  }], 5, { refund_id: 'refund-final', created_at: '2026-10-22T12:00:00.000Z' }, 'UTC');

  assert.equal(queries.length, 3);
  assert.equal(queries[1].parameters[5], 'refunded');
  assert.equal(queries[2].parameters[19], 'refunded');
});

test('daily grouping uses the store local date across UTC midnight', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const payment = { metadata: { refund_history: [{ created_at: '2026-10-22T03:30:00.000Z' }] } };

  assert.equal((repository as any).shouldCreateDailyRefundRow(
    payment, 'America/New_York', new Date('2026-10-22T05:00:00.000Z'),
  ), true);
  assert.equal((repository as any).shouldCreateDailyRefundRow(
    payment, 'America/Los_Angeles', new Date('2026-10-22T05:00:00.000Z'),
  ), false);
});

test('an initial refund with no earlier history does not create a separate daily row', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  assert.equal((repository as any).shouldCreateDailyRefundRow(
    { metadata: {} }, 'UTC', new Date('2026-10-22T12:00:00.000Z'),
  ), false);
});

test('final refund audit separates item subtotal and refunded tax', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  assert.deepEqual((repository as any).refundAuditBreakdown(14.53, 11.98, 2.55), {
    items_refund_total: 11.98,
    tax_refund_total: 2.55,
    adjustment_refund_total: 0,
  });
});

test('refund audit keeps non-tax residuals separate from tax', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  assert.deepEqual((repository as any).refundAuditBreakdown(15, 11.98, 2.55), {
    items_refund_total: 11.98,
    tax_refund_total: 2.55,
    adjustment_refund_total: 0.47,
  });
});

test('ordinary partial refund records no tax when only item subtotal was applied', () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  assert.deepEqual((repository as any).refundAuditBreakdown(2.99, 2.99, 2.55), {
    items_refund_total: 2.99,
    tax_refund_total: 0,
    adjustment_refund_total: 0,
  });
});

{
const storeId = '4f5d0b8a-6a55-4a1e-9a1a-0a0a0a0a0a0a';
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function fixture(usageCount: number, failSave = false, couponCount?: number) {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const internals = repository as any;
  let catalog = { auto: [{ id: 'rule-1', code: 'SAVE10', usage_count: usageCount, usage_limit: 1 }] };
  let orders: any[] = [];
  let couponWrites = 0;
  let catalogPrice = 100;
  const statements: string[] = [];
  let queue = Promise.resolve();
  const findOne = async ({ where }: any) => orders.find((order) => order.storeId === where.storeId && order.clientOrderId === where.clientOrderId) || null;
  internals.isDbConnected = true;
  internals.storeOrderRepo = { findOne };
  internals.dataSource = {
    query: async (sql: string) => {
      if (sql.includes('public.stores')) return [{ id: storeId, merchant_id: 'merchant', currency: 'USD', timezone: 'UTC' }];
      if (sql.includes('store_product_items')) return [{ id: 'product-1', product: { price: catalogPrice, tax_status: 'none' } }];
      return [];
    },
    transaction: async (callback: (manager: any) => Promise<unknown>) => {
      const run = queue.then(async () => {
        const stagedCatalog = clone(catalog);
        const stagedOrders = [...orders];
        let stagedCouponWrites = couponWrites;
        const orderRepository = {
          findOne: async (options: any) => stagedOrders.find((order) => options.where.orderId
            ? order.orderId === options.where.orderId
            : order.storeId === options.where.storeId && order.clientOrderId === options.where.clientOrderId) || null,
          create: (value: any) => value,
          save: async (value: any) => { stagedOrders.push(value); return value; },
        };
        const result = await callback({
          getRepository: (entity: unknown) => { assert.equal(entity, StoreOrderEntity); return orderRepository; },
          query: async (sql: string, parameters: any[]) => {
            statements.push(sql);
            if (sql.includes('SELECT to_jsonb(coupon)')) return couponCount === undefined ? [] : [{ coupon: {
              id: 'coupon-1', code: 'SAVE10', usage_count: couponCount, usage_limit: 1,
            } }];
            if (sql.includes('SELECT payload FROM public.store_discounts')) return [{ payload: clone(stagedCatalog) }];
            if (sql.includes('UPDATE public.store_discounts')) stagedCatalog.auto = JSON.parse(parameters[1]).auto;
            if (sql.includes('UPDATE public.store_coupons')) stagedCouponWrites++;
            return [];
          },
        });
        catalog = stagedCatalog;
        orders = stagedOrders;
        couponWrites = stagedCouponWrites;
        return result;
      });
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  internals.saveLineItems = async () => { if (failSave) throw new Error('line save failed'); };
  internals.saveStatusHistory = async () => {};
  internals.saveStoreOrderMeta = async () => {};
  internals.withoutDuplicateCardTenders = async () => [];
  internals.collapseDuplicateCardTenders = async () => {};
  internals.cacheOrder = async () => {};
  internals.notifyLoyaltyCompleted = async () => {};
  internals.getOrderById = async (id: string) => {
    const storeOrder = orders.find((order) => order.orderId === id);
    return storeOrder ? { order: internals.projectOrder(storeOrder), items: [], storeOrder } : null;
  };
  return { repository, setPrice: (price: number) => { catalogPrice = price; }, state: () => ({ catalog, orders, couponWrites, statements }) };
}

function request(paid = false, extra: Record<string, unknown> = {}) {
  return {
    storeId, paymentStatus: paid ? PaymentStatus.PAID : PaymentStatus.PENDING,
    paymentMethod: PaymentMethod.CASH, orderStatus: OrderStatus.CREATED, orderType: OrderType.IN_STORE_POS,
    requestPayload: {
      set_paid: paid, line_items: [{ name: 'Item', quantity: 1, subtotal: '100.00', total: '100.00', price: '100.00' }],
      coupon_lines: [{ code: 'SAVE10', discount: '10.00' }], ...extra,
    },
    clientOrderId: String(extra.clientOrderId || ''),
  };
}

async function responseOf(promise: Promise<unknown>): Promise<any> {
  try { await promise; assert.fail('Expected a response'); }
  catch (error) {
    assert.ok(error instanceof HttpException);
    assert.equal(error.getStatus(), 409);
    return error.getResponse();
  }
}

test('valid discounts retain the existing atomic creation and usage recording', async () => {
  const { repository, state } = fixture(0);
  // A pending payment does not consume usage. Use a paid order for the valid path.
  const input = request(true);
  const result = await repository.createOrder(input);
  assert.equal(Number(result.order.totalAmount), 90);
  assert.equal(state().orders.length, 1);
  assert.equal(state().catalog.auto[0].usage_count, 1);
  assert.equal(state().couponWrites, 1);
  assert.ok(state().statements.some((sql) => sql.includes('FOR UPDATE')));
});

test('payment completion updates the discount snapshot once for the listing', async () => {
  const { repository, state } = fixture(0);
  const order = await repository.createOrder(request());
  assert.equal(state().catalog.auto[0].usage_count, 0);
  await repository.recordPaidDiscountUsage(order.order.id);
  await repository.recordPaidDiscountUsage(order.order.id);
  assert.equal(state().catalog.auto[0].usage_count, 1);
});

test('exceeded limits return revised pricing without persisting or consuming usage', async () => {
  const { repository, state } = fixture(1);
  const response = await responseOf(repository.createOrder(request()));
  assert.equal(response.requiresConfirmation, true);
  assert.equal(response.code, 'DISCOUNT_LIMIT_EXCEEDED');
  assert.equal(response.rejectedDiscount.code, 'save10');
  assert.equal(response.pricing.original.total, 90);
  assert.equal(response.pricing.revised.total, 100);
  assert.equal(state().orders.length, 0);
  assert.equal(state().couponWrites, 0);
  assert.equal(state().catalog.auto[0].usage_count, 1);
  // Cancelling simply leaves the proposal unsubmitted.
  assert.equal(state().orders.length, 0);
});

test('confirmation removes the discount and concurrent retries return one order', async () => {
  const { repository, state } = fixture(1);
  const response = await responseOf(repository.createOrder(request()));
  const makeConfirmation = () => request(false, {
    ...response.revisedOrder,
    clientOrderId: response.clientOrderId, discountConfirmation: response.confirmationReference,
  });
  const results = await Promise.all([repository.createOrder(makeConfirmation()), repository.createOrder(makeConfirmation())]);
  assert.equal(state().orders.length, 1);
  assert.equal(results[0].order.id, results[1].order.id);
  assert.equal(results.filter((result) => result.duplicate).length, 1);
  assert.equal(Number(results[0].order.totalAmount), 100);
  assert.deepEqual(state().orders[0].couponLines, []);
  assert.equal(state().catalog.auto[0].usage_count, 1);
  assert.ok(state().statements.some((sql) => sql.includes('pg_advisory_xact_lock')));
  const retry = await repository.createOrder(makeConfirmation());
  assert.equal(retry.duplicate, true);
  assert.equal(retry.order.id, results[0].order.id);
});

test('store coupon limits are checked under a row lock', async () => {
  const { repository, state } = fixture(0, false, 1);
  const response = await responseOf(repository.createOrder(request()));
  assert.equal(response.rejectedDiscount.group, 'coupon');
  assert.equal(state().orders.length, 0);
  assert.ok(state().statements.some((sql) => sql.includes('ORDER BY coupon.id FOR UPDATE')));
});

test('a discount rule from another store cannot create an order', async () => {
  const { repository, state } = fixture(1);
  const input = request(false, { line_items: [{ name: 'Item', quantity: 4, subtotal: '20.00', total: '15.00',
    meta_data: [{ key: '_pos_discount_type', value: 'multipack' },
      { key: '_pos_discount_rule_id', value: 'MP_93e4b8fe-87ab-4778-81d0-fae58fe16c49' }] }], coupon_lines: [] });
  await assert.rejects(repository.createOrder(input), (error: any) =>
    error.getResponse?.().code === 'DISCOUNT_RULE_NOT_FOUND');
  assert.equal(state().orders.length, 0);
  assert.equal(state().couponWrites, 0);
});

test('tax is recalculated when a rejected coupon is removed', async () => {
  const { repository } = fixture(1);
  const input = request(false, { line_items: [{ name: 'Item', quantity: 1, subtotal: '100.00',
    total: '90.00', price: '100.00', tax_status: 'taxable', taxes: [{ rate_percent: 10, total: '9.00' }] }] });
  const response = await responseOf(repository.createOrder(input));
  assert.equal(response.pricing.original.total, 99);
  assert.equal(response.pricing.revised.tax, 10);
  assert.equal(response.pricing.revised.total, 110);
});

test('concurrent paid orders cannot both consume the last application', async () => {
  const { repository, state } = fixture(0);
  const results = await Promise.allSettled([
    repository.createOrder(request(true, { clientOrderId: 'first' })),
    repository.createOrder(request(true, { clientOrderId: 'second' })),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(state().orders.length, 1);
  assert.equal(state().catalog.auto[0].usage_count, 1);
});

test('a changed catalog price requires a new confirmation', async () => {
  const { repository, setPrice, state } = fixture(1);
  const input = request(false, { line_items: [{ product_id: 'product-1', name: 'Item', quantity: 1,
    subtotal: '100.00', total: '100.00', price: '100.00' }] });
  const first = await responseOf(repository.createOrder(input));
  setPrice(120);
  const second = await responseOf(repository.createOrder(request(false, {
    ...first.revisedOrder, clientOrderId: first.clientOrderId, discountConfirmation: first.confirmationReference,
  })));
  assert.equal(second.pricing.revised.total, 120);
  assert.equal(state().orders.length, 0);
  const result = await repository.createOrder(request(false, {
    ...second.revisedOrder, clientOrderId: second.clientOrderId, discountConfirmation: second.confirmationReference,
  }));
  assert.equal(Number(result.order.totalAmount), 120);
});

test('PCH item requests can confirm without the rejected discount', async () => {
  const { repository, state } = fixture(1);
  const payload = { set_paid: false, items: [{ productId: 'product-1', productName: 'Item', quantity: 1,
    unitPrice: 100, totalPrice: 100 }], meta_data: [{ key: 'discount_code', value: 'SAVE10' }],
    subtotal: 100, discountAmount: 10, taxAmount: 0, total: 90 };
  const makeInput = (body: any) => ({ storeId, paymentStatus: PaymentStatus.PENDING,
    paymentMethod: PaymentMethod.CASH, orderStatus: OrderStatus.CREATED, orderType: OrderType.IN_STORE_POS,
    items: body.items, metadata: body.meta_data, subtotal: body.subtotal, discountAmount: body.discountAmount,
    taxAmount: body.taxAmount, totalAmount: body.total, clientOrderId: body.clientOrderId, requestPayload: body });
  const proposal = await responseOf(repository.createOrder(makeInput(payload)));
  assert.equal(proposal.pricing.revised.total, 100);
  assert.equal(proposal.revisedOrder.line_items, undefined);
  const result = await repository.createOrder(makeInput({ ...proposal.revisedOrder,
    clientOrderId: proposal.clientOrderId, discountConfirmation: proposal.confirmationReference }));
  assert.equal(Number(result.order.totalAmount), 100);
  assert.equal(state().orders.length, 1);
});

test('charged orders require payment adjustment and never create an order', async () => {
  const { repository, state } = fixture(1);
  const response = await responseOf(repository.createOrder(request(true)));
  assert.equal(response.code, 'PAYMENT_ADJUSTMENT_REQUIRED');
  assert.equal(response.requiresConfirmation, false);
  assert.equal(state().orders.length, 0);
  assert.equal(state().couponWrites, 0);
});

test('transaction failures roll back order and discount usage', async () => {
  const { repository, state } = fixture(0, true);
  await assert.rejects(repository.createOrder(request(true)), /line save failed/);
  assert.equal(state().orders.length, 0);
  assert.equal(state().catalog.auto[0].usage_count, 0);
  assert.equal(state().couponWrites, 0);
});

test('confirmation references bind the request, store and client order ID', () => {
  const hash = discountRequestHash({ total: 90, line_items: [] });
  const reference = createDiscountConfirmation({ storeId, clientOrderId: 'client', requestHash: hash,
    discounts: [], revisedTotal: 100 });
  assert.equal(readDiscountConfirmation(reference, storeId, 'client', hash).revisedTotal, 100);
  assert.throws(() => readDiscountConfirmation(reference, storeId, 'other', hash));
  assert.throws(() => readDiscountConfirmation(reference, storeId, 'client', discountRequestHash({ total: 1 })));
});
}

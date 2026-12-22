import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { OrderRepository } from '../order.repository';
import { PaymentGatewayClient } from './payment-gateway.client';
import {
  KICKBACK_SALE_URL,
  chargePayroc,
  continuePayroc,
  payrocIdempotencyKey,
  voidKickback,
  voidPayroc,
  type FetchLike,
  type GatewayOutcome,
} from './payment-gateway';
import { VoidPaymentService } from './void-payment.service';

const orderId = '11111111-1111-4111-8111-111111111111';
const storeId = '33333333-3333-4333-8333-333333333333';
const paymentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const context = { merchantId: '22222222-2222-4222-8222-222222222222', storeId, userId: 'user-1' };

const payrocConfig = {
  cardPayments: [{
    provider: 'Payroc',
    enabled: true,
    secretKey: 'payroc-secret',
    terminalId: 'TERM1',
    payrocEnvironment: 'uat',
    terminalUrls: {
      uatIdentity: 'https://identity.uat.payroc.com/authorize',
      uatApi: 'https://api.uat.payroc.com/v1/devices/ignored/payment-instructions',
      productionIdentity: 'https://identity.payroc.com/authorize',
      productionApi: 'https://api.payroc.com/v1',
    },
  }],
};

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: paymentId,
    amount: '10.00',
    refund_amount: '0',
    is_void: false,
    status: 'completed',
    provider: 'payroc',
    provider_transaction_id: 'PAY1',
    metadata: {},
    payment_method: 'Card',
    ...overrides,
  };
}

function harness(options: {
  payments?: Array<Record<string, unknown>>;
  config?: unknown;
  order?: boolean;
  payroc?: GatewayOutcome;
  kickback?: GatewayOutcome;
  /** Direct order lookup misses. The payment id plus client order id still resolves it. */
  resolveByPayment?: boolean;
} = {}) {
  const payments = options.payments ?? [payment()];
  const calls: Array<Record<string, unknown>> = [];
  const updates: unknown[][] = [];
  const statements: string[] = [];
  const service = new VoidPaymentService({
    database: () => ({
      query: async (sql: string, params: unknown[] = []) => {
        statements.push(sql);
        if (sql.includes('card_payment_settings')) {
          return [{ configuration_value: options.config === undefined ? payrocConfig : options.config }];
        }
        if (sql.includes('UPDATE public.store_pos_payments')) {
          updates.push(params);
          const row = payments.find((item) => item.id === params[0]);
          if (row) {
            row.is_void = params[1];
            row.metadata = JSON.parse(String(params[2]));
            if (params[1] === true) row.status = 'voided';
          }
          return [];
        }
        if (sql.includes('JOIN public.store_orders')) {
          return options.resolveByPayment ? [{ order_id: orderId, store_id: storeId }] : [];
        }
        if (sql.includes('FROM public.store_orders')) {
          if (options.order === false || options.resolveByPayment) return [];
          return [{ order_id: orderId, store_id: storeId }];
        }
        if (sql.includes('FROM public.store_pos_payments')) return payments;
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
  } as unknown as OrderRepository, {
    voidPayroc: async (input: Record<string, unknown>) => {
      calls.push({ gateway: 'payroc', ...input });
      return options.payroc ?? { kind: 'approved', transactionId: 'PAY1', details: { transactionResult: { status: 'reversal' } } };
    },
    voidKickback: async (input: Record<string, unknown>) => {
      calls.push({ gateway: 'kickback', ...input });
      return options.kickback ?? { kind: 'approved', transactionId: 'KB1', details: { response: '1' } };
    },
  } as unknown as PaymentGatewayClient);
  return { service, calls, updates, statements, payments };
}

test('a client order id is resolved through the payment when the order row uses another store id', async () => {
  const { service, calls } = harness({ resolveByPayment: true });
  const result = await service.voidPayment({
    order_id: '263354819',
    transaction_id: 'PAY1',
    amount: 4,
    local_id: 'client-order-void',
  }, context);
  assert.equal(result.status, 'partially_voided');
  assert.equal(result.order_id, orderId);
  assert.equal(calls.length, 1);
});

test('Payroc partial voids stay on the payment and a later void cannot exceed the remainder', async () => {
  const { service, calls, payments, statements } = harness();
  const first = await service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', amount: 4, local_id: 'void-1' }, context);
  assert.equal(first.status, 'partially_voided');
  assert.equal(first.voided_amount, 4);
  assert.equal(first.total_voided, 4);
  assert.equal(first.remaining_voidable, 6);
  assert.equal(calls[0].amount, 4);
  assert.equal(payments[0].is_void, false);
  assert.equal(payments[0].status, 'completed');

  const second = await service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', amount: 3, local_id: 'void-2' }, context);
  assert.equal(second.status, 'partially_voided');
  assert.equal(second.total_voided, 7);
  assert.equal(second.remaining_voidable, 3);
  assert.equal(calls.length, 2);

  await assert.rejects(
    () => service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', amount: 3.01, local_id: 'void-3' }, context),
    (error: unknown) => error instanceof BadRequestException && /exceeds/.test(error.message),
  );
  assert.equal(calls.length, 2);
  const updates = statements.filter((sql) => sql.includes('UPDATE public.store_pos_payments'));
  assert.equal(updates.some((sql) => /SET[\s\S]*refund_amount|payment_gateway_response/.test(sql)), false);
});

test('Payroc full void reverses the open balance and marks the payment voided', async () => {
  const { service, calls, payments } = harness();
  const result = await service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', local_id: 'void-full' }, context);
  assert.equal(result.status, 'voided');
  assert.equal(result.voided_amount, 10);
  assert.equal(result.remaining_voidable, 0);
  assert.equal(calls[0].amount, undefined);
  assert.equal(payments[0].is_void, true);
  assert.equal(payments[0].status, 'voided');
  const replay = await service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', local_id: 'void-full' }, context);
  assert.equal(replay.status, 'voided');
  assert.equal(calls.length, 1);
});

test('the same void request does not call the gateway again', async () => {
  const { service, calls } = harness();
  const first = await service.voidPayment({ order_id: orderId, amount: 4, local_id: 'same-void' }, context);
  const second = await service.voidPayment({ order_id: orderId, amount: 4, local_id: 'same-void' }, context);
  assert.equal(calls.length, 1);
  assert.deepEqual(second, first);
});

test('a declined void is saved and is not sent again for the same request', async () => {
  const { service, calls, payments } = harness({
    payroc: { kind: 'declined', message: 'Payment is not in an open batch', response: { title: 'Bad request' } },
  });
  const result = await service.voidPayment({ order_id: orderId, local_id: 'closed-batch' }, context);
  assert.equal(result.success, false);
  assert.equal(result.status, 'declined');
  assert.equal(result.message, 'Payment is not in an open batch');
  assert.equal(payments[0].is_void, false);
  assert.equal(payments[0].metadata.voided_amount, 0);
  const replay = await service.voidPayment({ order_id: orderId, local_id: 'closed-batch' }, context);
  assert.equal(replay.status, 'declined');
  assert.equal(calls.length, 1);
});

test('an uncertain gateway failure can be retried with the same request', async () => {
  let attempts = 0;
  const { service, calls } = harness({
    payroc: { kind: 'failed', statusCode: 504, message: 'timeout', uncertain: true },
  });
  const first = await service.voidPayment({ order_id: orderId, local_id: 'retry-void' }, context);
  attempts = calls.length;
  assert.equal(first.status, 'failed');
  const second = await service.voidPayment({ order_id: orderId, local_id: 'retry-void' }, context);
  assert.equal(second.status, 'failed');
  assert.equal(calls.length, attempts + 1);
});

test('Kickback accepts a full void and rejects a partial void before calling the gateway', async () => {
  const kickback = payment({ provider: 'kickback', provider_transaction_id: 'KB1' });
  const { service, calls } = harness({
    payments: [kickback],
    config: { cardPayments: [{ provider: 'Kickback', enabled: true, secretKey: 'kb-secret', deviceId: 'poi-1' }] },
  });
  await assert.rejects(
    () => service.voidPayment({ order_id: orderId, amount: 4, local_id: 'kb-partial' }, context),
    (error: unknown) => error instanceof BadRequestException && /full payment/.test(error.message),
  );
  assert.equal(calls.length, 0);
  const result = await service.voidPayment({ order_id: orderId, local_id: 'kb-full' }, context);
  assert.equal(result.status, 'voided');
  assert.equal(calls[0].gateway, 'kickback');
  assert.equal(calls[0].transactionId, 'KB1');
  assert.equal(kickback.is_void, true);
});

test('each payment uses its own gateway', async () => {
  const payroc = payment();
  const kickback = payment({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    provider: 'kickback',
    provider_transaction_id: 'KB9',
    amount: '5.00',
  });
  const { service, calls } = harness({
    payments: [payroc, kickback],
    config: {
      cardPayments: [
        payrocConfig.cardPayments[0],
        { provider: 'Kickback', enabled: true, secretKey: 'kb-secret', deviceId: 'poi-1' },
      ],
    },
  });
  await assert.rejects(
    () => service.voidPayment({ order_id: orderId, local_id: 'missing-payment' }, context),
    (error: unknown) => error instanceof BadRequestException && /transaction_id is required/.test(error.message),
  );
  const partial = await service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', amount: 2, local_id: 'payroc-part' }, context);
  const full = await service.voidPayment({ order_id: orderId, transaction_id: 'KB9', local_id: 'kickback-full' }, context);
  assert.equal(partial.provider, 'payroc');
  assert.equal(full.provider, 'kickback');
  assert.equal(calls[0].gateway, 'payroc');
  assert.equal(calls[1].gateway, 'kickback');
  assert.equal(calls[1].transactionId, 'KB9');
});

test('cash and an already voided payment are rejected before a gateway call', async () => {
  const cash = harness({ payments: [payment({ provider: null, provider_transaction_id: null })] });
  await assert.rejects(
    () => cash.service.voidPayment({ order_id: orderId, local_id: 'cash' }, context),
    /voidable card payment/,
  );
  assert.equal(cash.calls.length, 0);
  const done = harness({ payments: [payment({ is_void: true, status: 'voided' })] });
  await assert.rejects(
    () => done.service.voidPayment({ order_id: orderId, transaction_id: 'PAY1', local_id: 'again' }, context),
    /already voided/,
  );
  assert.equal(done.calls.length, 0);
  const declined = harness({ payments: [payment({ status: 'declined' })] });
  await assert.rejects(
    () => declined.service.voidPayment({ order_id: orderId, local_id: 'declined-sale' }, context),
    /cannot be voided/,
  );
  assert.equal(declined.calls.length, 0);
});

test('Payroc reverse uses the selected environment and sends cents only for a partial void', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('identity')) return Response.json({ access_token: 'token-1' });
    return Response.json({
      paymentId: 'PAY1',
      transactionResult: { status: 'reversal', responseCode: 'A', responseMessage: 'Approved' },
    });
  };
  const cache = new Map<string, { token: string; expiresAt: number }>();
  const partial = await voidPayroc({
    paymentId: 'PAY1',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    idempotencyKey: 'partial-void',
    amount: 4.99,
  }, fetchImpl, cache);
  assert.equal(partial.kind, 'approved');
  const reverse = calls.find((call) => call.url.includes('/reverse'));
  assert.equal(reverse?.url, 'https://api.uat.payroc.com/v1/payments/PAY1/reverse');
  assert.equal(reverse?.init?.body, JSON.stringify({ amount: 499 }));
  const key = new Headers(reverse?.init?.headers).get('Idempotency-Key');
  assert.equal(key, payrocIdempotencyKey('partial-void'));
  assert.match(key || '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(calls.some((call) => call.url.includes('api.payroc.com') || call.url.includes('identity.payroc.com')), false);

  calls.length = 0;
  await voidPayroc({
    paymentId: 'PAY1',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.payroc.com/authorize',
    apiOrigin: 'https://api.payroc.com',
    idempotencyKey: 'full-void',
  }, fetchImpl, new Map());
  const full = calls.find((call) => call.url.includes('/reverse'));
  assert.equal(full?.url, 'https://api.payroc.com/v1/payments/PAY1/reverse');
  assert.equal(full?.init?.body, JSON.stringify({}));
  assert.equal(calls.some((call) => call.url.includes('uat.payroc.com')), false);
});

test('Payroc reports a closed-batch rejection and does not treat it as a void', async () => {
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes('identity')) return Response.json({ access_token: 'token-1' });
    return Response.json({
      title: 'Bad request',
      status: 400,
      errors: [{ message: 'Payment is not in an open batch' }],
    }, { status: 400 });
  };
  const outcome = await voidPayroc({
    paymentId: 'PAY1',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    idempotencyKey: 'closed',
  }, fetchImpl, new Map());
  assert.equal(outcome.kind, 'declined');
  assert.equal(outcome.kind === 'declined' ? outcome.message : '', 'Payment is not in an open batch');
});

test('Kickback void posts a full void and does not send a refund or an amount', async () => {
  let body = '';
  const fetchImpl: FetchLike = async (url, init) => {
    assert.equal(url, KICKBACK_SALE_URL);
    body = String(init?.body);
    return new Response('response=1&responsetext=Approved&transactionid=KB1', { status: 200 });
  };
  const outcome = await voidKickback({ transactionId: 'KB1', secretKey: 'kb-secret' }, fetchImpl);
  const params = new URLSearchParams(body);
  assert.equal(outcome.kind, 'approved');
  assert.equal(params.get('type'), 'void');
  assert.equal(params.get('transactionid'), 'KB1');
  assert.equal(params.get('amount'), null);
  assert.equal(params.get('security_key'), 'kb-secret');
});

test('a completed Payroc instruction reads the payment from its payment link', async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('identity')) return Response.json({ access_token: 'token-1' });
    if (target.endsWith('/payment-instructions')) {
      return Response.json({
        paymentInstructionId: 'f344b63a27ce0b761ec0f7e5a6ded0fe',
        status: 'inProgress',
        link: { rel: 'self', method: 'GET', href: `${target}/f344b63a27ce0b761ec0f7e5a6ded0fe` },
      }, { status: 202 });
    }
    if (target.includes('/payment-instructions/')) {
      return Response.json({
        paymentInstructionId: 'f344b63a27ce0b761ec0f7e5a6ded0fe',
        status: 'completed',
        link: { rel: 'payment', method: 'GET', href: 'https://api.payroc.com/v1/payments/M2MJOG6O2Y' },
      });
    }
    if (target === 'https://api.uat.payroc.com/v1/payments/M2MJOG6O2Y') {
      return Response.json({ status: 404, title: 'Not found', detail: 'Resource not found' }, { status: 404 });
    }
    if (target === 'https://api.payroc.com/v1/payments/M2MJOG6O2Y') {
      return Response.json({
        paymentId: 'M2MJOG6O2Y',
        transactionResult: { status: 'ready', responseCode: 'A', responseMessage: 'Approved' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const outcome = await chargePayroc({
    deviceId: '25AE00000571',
    terminalId: 'TERM1',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    amount: 200,
    orderId: '1745',
    operator: 'cashier',
  }, fetchImpl, new Map());
  assert.equal(outcome.kind, 'approved');
  if (outcome.kind === 'approved') assert.equal(outcome.transactionId, 'M2MJOG6O2Y');
  assert.equal(calls.includes('https://api.payroc.com/v1/payments/M2MJOG6O2Y'), true);
});

test('an in-progress Payroc instruction is read until the payment is approved', async () => {
  let instructionReads = 0;
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    if (target.includes('identity')) return Response.json({ access_token: 'token-1' });
    if (target.endsWith('/payment-instructions')) {
      return Response.json({
        paymentInstructionId: '14b00075fc4b48d1171827cc9e344c01',
        status: 'inProgress',
      }, { status: 202 });
    }
    if (target.includes('/payment-instructions/')) {
      instructionReads += 1;
      if (instructionReads < 3) {
        return Response.json({
          paymentInstructionId: '14b00075fc4b48d1171827cc9e344c01',
          status: 'inProgress',
        });
      }
      return Response.json({
        paymentInstructionId: '14b00075fc4b48d1171827cc9e344c01',
        status: 'completed',
        link: { rel: 'payment', method: 'GET', href: 'https://api.uat.payroc.com/v1/payments/M2MJOG6O2Y' },
      });
    }
    if (target.endsWith('/payments/M2MJOG6O2Y')) {
      return Response.json({
        paymentId: 'M2MJOG6O2Y',
        transactionResult: { status: 'ready', responseCode: 'A', responseMessage: 'Approved' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const outcome = await chargePayroc({
    deviceId: '25AE00000571',
    terminalId: 'TERM1',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    amount: 9.85,
    orderId: '5748',
    operator: 'cashier',
  }, fetchImpl, new Map(), { pollIntervalMs: 0, maxWaitMs: 90_000 });
  assert.equal(instructionReads, 3);
  assert.equal(outcome.kind, 'approved');
  if (outcome.kind === 'approved') assert.equal(outcome.transactionId, 'M2MJOG6O2Y');
});

test('a completed UAT instruction follows the Worldnet payment link', async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('identity')) return Response.json({ access_token: 'token-1' });
    if (target.endsWith('/payment-instructions')) {
      return Response.json({
        paymentInstructionId: 'df6688ea167bbe04938ca3e2c3c27f00',
        status: 'inProgress',
        link: { rel: 'self', method: 'GET', href: 'https://testpayments.worldnettps.com/merchant/api/v2/payment-instructions/df6688ea167bbe04938ca3e2c3c27f00' },
      }, { status: 202 });
    }
    if (target.includes('/payment-instructions/')) {
      return Response.json({
        paymentInstructionId: 'df6688ea167bbe04938ca3e2c3c27f00',
        status: 'completed',
        link: { rel: 'payment', method: 'GET', href: 'https://testpayments.worldnettps.com/merchant/api/v2/payments/CWNXK52YF6' },
      });
    }
    if (target === 'https://api.uat.payroc.com/v1/payments/CWNXK52YF6') {
      return Response.json({
        paymentId: 'CWNXK52YF6',
        transactionResult: { status: 'ready', responseCode: 'A', responseMessage: 'Approved' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const outcome = await chargePayroc({
    deviceId: 'MCK-01a27882-56e5-73f8-8b46-c474ec464932',
    terminalId: '6562001',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    amount: 18.83,
    orderId: '1283',
    operator: 'cashier',
  }, fetchImpl, new Map(), { pollIntervalMs: 0, maxWaitMs: 90_000 });
  assert.equal(outcome.kind, 'approved');
  if (outcome.kind === 'approved') assert.equal(outcome.transactionId, 'CWNXK52YF6');
  assert.equal(calls.includes('https://api.uat.payroc.com/v1/payments/CWNXK52YF6'), true);
  assert.equal(calls.includes('https://testpayments.worldnettps.com/merchant/api/v2/payments/CWNXK52YF6'), false);
});

test('a missing Payroc payment is read from the Worldnet link', async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('identity')) return Response.json({ access_token: 'token-1' });
    if (target.endsWith('/payment-instructions')) {
      return Response.json({
        paymentInstructionId: 'df6688ea167bbe04938ca3e2c3c27f00',
        status: 'inProgress',
      }, { status: 202 });
    }
    if (target.includes('/payment-instructions/')) {
      return Response.json({
        paymentInstructionId: 'df6688ea167bbe04938ca3e2c3c27f00',
        status: 'completed',
        link: { rel: 'payment', method: 'GET', href: 'https://testpayments.worldnettps.com/merchant/api/v2/payments/CWNXK52YF6' },
      });
    }
    if (target === 'https://api.uat.payroc.com/v1/payments/CWNXK52YF6') {
      return Response.json({ status: 404, title: 'Not Found' }, { status: 404 });
    }
    if (target === 'https://testpayments.worldnettps.com/merchant/api/v2/payments/CWNXK52YF6') {
      return Response.json({
        uniqueReference: 'CWNXK52YF6',
        transactionResult: { status: 'ready', responseCode: 'A', responseMessage: 'Approved' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const outcome = await chargePayroc({
    deviceId: 'MCK-01a27882-56e5-73f8-8b46-c474ec464932',
    terminalId: '6562001',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    amount: 18.83,
    orderId: '1283',
    operator: 'cashier',
  }, fetchImpl, new Map(), { pollIntervalMs: 0, maxWaitMs: 90_000 });
  assert.equal(outcome.kind, 'approved');
  if (outcome.kind === 'approved') assert.equal(outcome.transactionId, 'CWNXK52YF6');
  assert.equal(calls.includes('https://api.uat.payroc.com/v1/payments/CWNXK52YF6'), true);
  assert.equal(calls.includes('https://testpayments.worldnettps.com/merchant/api/v2/payments/CWNXK52YF6'), true);
});

test('a terminal that is still in progress is read until the payment is approved', async () => {
  let instructionReads = 0;
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    if (target.includes('identity')) return Response.json({ access_token: 'token-1' });
    if (target.endsWith('/payment-instructions')) {
      return Response.json({
        paymentInstructionId: 'ec0dffa4ee320edf9273ae48a3a26186',
        status: 'failure',
        errorMessage: 'Transaction is currently in progress.',
        link: { rel: 'self', method: 'GET', href: 'https://testpayments.worldnettps.com/merchant/api/v2/payment-instructions/ec0dffa4ee320edf9273ae48a3a26186' },
      }, { status: 202 });
    }
    if (target.includes('/payment-instructions/')) {
      instructionReads += 1;
      if (instructionReads < 2) {
        return Response.json({
          paymentInstructionId: 'ec0dffa4ee320edf9273ae48a3a26186',
          status: 'failure',
          errorMessage: 'Transaction is currently in progress.',
        });
      }
      return Response.json({
        paymentInstructionId: 'ec0dffa4ee320edf9273ae48a3a26186',
        status: 'completed',
        link: { rel: 'payment', method: 'GET', href: 'https://api.uat.payroc.com/v1/payments/CUPS0KWPZS' },
      });
    }
    if (target.endsWith('/payments/CUPS0KWPZS')) {
      return Response.json({
        paymentId: 'CUPS0KWPZS',
        transactionResult: { status: 'ready', responseCode: 'A', responseMessage: 'Approved' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const outcome = await chargePayroc({
    deviceId: 'MCK-01a278f7-d5e5-717e-b60e-7c7debccd63a',
    terminalId: '6562001',
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    amount: 11.74,
    orderId: '8663',
    operator: 'cashier',
  }, fetchImpl, new Map(), { pollIntervalMs: 0, maxWaitMs: 90_000 });
  assert.equal(instructionReads, 2);
  assert.equal(outcome.kind, 'approved');
  if (outcome.kind === 'approved') assert.equal(outcome.transactionId, 'CUPS0KWPZS');
});

test('a finished Payroc instruction is completed when it is read again', async () => {
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    if (target.includes('identity')) return Response.json({ access_token: 'token-1' });
    if (target.includes('/payment-instructions/')) {
      return Response.json({
        paymentInstructionId: '14b00075fc4b48d1171827cc9e344c01',
        status: 'completed',
        link: { rel: 'payment', method: 'GET', href: 'https://api.uat.payroc.com/v1/payments/M2MJOG6O2Y' },
      });
    }
    if (target.endsWith('/payments/M2MJOG6O2Y')) {
      return Response.json({
        paymentId: 'M2MJOG6O2Y',
        transactionResult: { status: 'ready', responseCode: 'A', responseMessage: 'Approved' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  const outcome = await continuePayroc({
    secretKey: 'payroc-secret',
    identityUrl: 'https://identity.uat.payroc.com/authorize',
    apiOrigin: 'https://api.uat.payroc.com',
    instructionId: '14b00075fc4b48d1171827cc9e344c01',
  }, fetchImpl, new Map());
  assert.equal(outcome.kind, 'approved');
  if (outcome.kind === 'approved') assert.equal(outcome.transactionId, 'M2MJOG6O2Y');
});

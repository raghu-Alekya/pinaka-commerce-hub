import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { QueryFailedError } from 'typeorm';
import { OrderRepository } from '../order.repository';
import { PaymentGatewayClient } from './payment-gateway.client';
import {
  payrocEnvironmentEndpoints,
  resolvePaymentGateway,
  sanitizeGatewayPayload,
  type GatewayOutcome,
} from './payment-gateway';

export interface VoidPaymentContext {
  merchantId: string;
  storeId: string;
  userId: string;
  idempotencyKey?: string;
}

export interface VoidPaymentResult {
  success: boolean;
  status: 'voided' | 'partially_voided' | 'declined' | 'failed';
  message: string;
  payment_id: string;
  order_id: string;
  provider: string;
  voided_amount: number;
  total_voided: number;
  remaining_voidable: number;
  transaction_id: string | null;
  response?: unknown;
}

interface PaymentRow {
  id: string;
  amount: string | number;
  refund_amount: string | number | null;
  is_void: boolean;
  status: string | null;
  provider: string | null;
  provider_transaction_id: string | null;
  metadata: unknown;
  payment_method: string | null;
}

interface OrderRow {
  order_id: string;
  store_id: string;
}

@Injectable()
export class VoidPaymentService {
  constructor(
    @Inject(OrderRepository) private readonly orders: OrderRepository,
    @Inject(PaymentGatewayClient) private readonly gateways: PaymentGatewayClient,
  ) {}

  async voidPayment(body: Record<string, unknown>, context: VoidPaymentContext): Promise<VoidPaymentResult> {
    const orderKey = String(body.order_id ?? '').trim();
    if (!orderKey) throw new BadRequestException('Order ID is required');
    const requested = readAmount(body.amount);
    if (requested !== undefined && (Number.isNaN(requested) || requested <= 0)) {
      throw new BadRequestException('Void amount must be greater than zero');
    }
    const localId = attemptLocalId(body, context.idempotencyKey);
    const transactionKey = String(body.transaction_id ?? body.transactionId ?? '').trim();
    const order = await this.findOrder(context.storeId, orderKey, transactionKey);
    if (!order) throw new NotFoundException('Invalid order ID');
    const payments = await this.listPayments(order.order_id);
    const payment = this.selectPayment(payments, transactionKey);
    const provider = String(payment.provider || '').trim().toLowerCase();
    if (provider !== 'payroc' && provider !== 'kickback') {
      throw new BadRequestException('This payment cannot be voided through a card gateway');
    }
    const transactionId = String(payment.provider_transaction_id || '').trim();
    if (!transactionId) throw new BadRequestException('Payment transaction id is missing');

    const metadata = metadataRecord(payment.metadata);
    const replay = replayVoid(metadata, localId);
    if (replay) return this.result(payment, order.order_id, provider, replay);
    const paymentStatus = String(payment.status || '').trim().toLowerCase();
    if (payment.is_void || paymentStatus === 'voided') {
      throw new BadRequestException('Payment is already voided');
    }
    if (!VOIDABLE_STATUSES.has(paymentStatus)) {
      throw new BadRequestException('This payment cannot be voided');
    }

    const captured = money(numberValue(payment.amount));
    const refunded = money(numberValue(payment.refund_amount));
    const alreadyVoided = voidedAmount(metadata);
    const available = money(captured - refunded - alreadyVoided);
    if (payment.is_void || available <= 0) throw new BadRequestException('Payment is already voided');
    const amount = requested === undefined ? available : requested;
    if (amount - available > 0.001) {
      throw new BadRequestException('Void amount exceeds the amount that can still be voided');
    }
    // Kickback void cancels the whole unsettled sale. A local refund is not a gateway refund,
    // so a payment that was already refunded cannot be voided there.
    const entirePayment = refunded === 0 && alreadyVoided === 0 && Math.abs(amount - captured) < 0.001;
    if (provider === 'kickback' && !entirePayment) {
      throw new BadRequestException('Kickback can only void the full payment amount');
    }
    // Omit the Payroc amount only when the reversal covers whatever is still open at the gateway.
    // A local refund still leaves that money on the payment, so the void amount is sent explicitly.
    const reverseOpenBalance = refunded === 0 && Math.abs(amount - available) < 0.001;

    const configuration = await this.gatewayConfiguration(context.storeId);
    const resolved = resolvePaymentGateway(configuration, provider);
    if (!resolved.ok || !('credentials' in resolved) || resolved.gateway !== provider) {
      throw new BadRequestException(resolved.ok ? `${provider} is not configured for this store` : resolved.message);
    }
    const outcome = provider === 'payroc'
      ? await this.voidThroughPayroc(configuration, resolved.credentials.secretKey, transactionId, localId, reverseOpenBalance ? undefined : amount)
      : await this.gateways.voidKickback({ transactionId, secretKey: resolved.credentials.secretKey });

    if (outcome.kind !== 'approved') {
      const unfinished = outcome.kind === 'pending' || (outcome.kind === 'failed' && outcome.uncertain === true);
      const status = outcome.kind === 'declined' ? 'declined' : 'failed';
      if (!unfinished) {
        const recorded = this.record(metadata, localId, 0, status, outcome.message, transactionId, outcomeResponse(outcome), alreadyVoided, available);
        await this.save(payment, metadata, recorded, alreadyVoided, false);
      }
      return this.result(payment, order.order_id, provider, {
        status,
        message: outcome.message,
        amount: 0,
        totalVoided: alreadyVoided,
        remaining: available,
        transactionId,
        response: outcomeResponse(outcome),
      });
    }

    const totalVoided = money(alreadyVoided + amount);
    const remaining = money(available - amount);
    const status = remaining <= 0 ? 'voided' : 'partially_voided';
    const message = remaining <= 0 ? 'Payment voided' : 'Partial payment voided';
    const recorded = this.record(metadata, localId, amount, status, message, outcome.transactionId || transactionId, outcome.details, totalVoided, Math.max(0, remaining));
    await this.save(payment, metadata, recorded, totalVoided, remaining <= 0);
    return this.result(payment, order.order_id, provider, {
      status,
      message,
      amount,
      totalVoided,
      remaining: Math.max(0, remaining),
      transactionId: outcome.transactionId || transactionId,
      response: outcome.details,
    });
  }

  private async voidThroughPayroc(
    configuration: unknown,
    secretKey: string,
    paymentId: string,
    localId: string,
    amount: number | undefined,
  ): Promise<GatewayOutcome> {
    const endpoints = payrocEnvironmentEndpoints(configuration);
    if (!endpoints.ok) throw new BadRequestException(endpoints.message);
    return this.gateways.voidPayroc({
      paymentId,
      secretKey,
      identityUrl: endpoints.identityUrl,
      apiOrigin: endpoints.apiOrigin,
      idempotencyKey: localId,
      ...(amount === undefined ? {} : { amount }),
    });
  }

  private selectPayment(payments: PaymentRow[], requestedTransactionId: string): PaymentRow {
    if (requestedTransactionId) {
      const match = payments.find((row) => String(row.provider_transaction_id || '').trim() === requestedTransactionId);
      if (!match) throw new NotFoundException('Payment was not found');
      return match;
    }
    const eligible = payments.filter((row) => !row.is_void && (row.provider === 'payroc' || row.provider === 'kickback'));
    if (eligible.length === 1) return eligible[0];
    if (eligible.length === 0) throw new BadRequestException('No voidable card payment was found');
    throw new BadRequestException('transaction_id is required when the order has more than one payment');
  }

  private record(
    metadata: Record<string, unknown>,
    localId: string,
    amount: number,
    status: VoidPaymentResult['status'],
    message: string,
    transactionId: string,
    response: unknown,
    totalVoided: number,
    remaining: number,
  ): Record<string, unknown> {
    const history = Array.isArray(metadata.void_history) ? metadata.void_history : [];
    return {
      local_id: localId,
      amount,
      result: status === 'partially_voided' ? 'voided' : status,
      status,
      message,
      transaction_id: transactionId,
      total_voided: totalVoided,
      remaining_voidable: remaining,
      at: new Date().toISOString(),
      response: sanitizeGatewayPayload(response),
      history,
    };
  }

  private async save(
    payment: PaymentRow,
    metadata: Record<string, unknown>,
    recorded: Record<string, unknown>,
    totalVoided: number,
    fullyVoided: boolean,
  ): Promise<void> {
    const { history, ...entry } = recorded;
    const next = sanitizeGatewayPayload({
      ...metadata,
      voided_amount: totalVoided,
      void_history: [...(Array.isArray(history) ? history : []), entry],
    });
    await this.query(
      `UPDATE public.store_pos_payments
          SET is_void = $2,
              status = CASE WHEN $2::boolean THEN 'voided' ELSE status END,
              metadata = $3::jsonb,
              updated_at = now()
        WHERE id = $1::uuid`,
      [payment.id, fullyVoided, JSON.stringify(next)],
    );
  }

  private result(payment: PaymentRow, orderId: string, provider: string, replay: Replay): VoidPaymentResult {
    return {
      success: replay.status === 'voided' || replay.status === 'partially_voided',
      status: replay.status,
      message: replay.message,
      payment_id: payment.id,
      order_id: orderId,
      provider,
      voided_amount: replay.amount,
      total_voided: replay.totalVoided,
      remaining_voidable: replay.remaining,
      transaction_id: replay.transactionId,
      ...(replay.response !== undefined ? { response: replay.response } : {}),
    };
  }

  private async findOrder(storeId: string, orderKey: string, transactionId: string): Promise<OrderRow | null> {
    const params = [storeId, orderKey];
    const rows = await this.query<OrderRow>(
      `SELECT sale.order_id::text AS order_id, sale.store_id::text AS store_id
         FROM public.store_orders AS sale
        WHERE sale.store_id = $1::uuid
          AND (
            sale.order_id::text = $2
            OR sale.id::text = $2
            OR btrim(COALESCE(sale.client_order_id, '')) = $2
            OR btrim(COALESCE(sale.order_number, '')) = $2
            OR btrim(COALESCE(sale.order_number, '')) = '#' || $2
            OR EXISTS (
              SELECT 1
                FROM public.store_pos_payments AS payment
               WHERE payment.order_id = sale.order_id
                 AND payment.deleted_at IS NULL
                 AND btrim(COALESCE(payment.client_order_id, '')) = $2
            )
          )
        ORDER BY sale.created_at DESC
        LIMIT 1`,
      params,
    );
    if (rows[0]) return rows[0];
    // Same client-order fallback used when the payment was created.
    const byClientOrder = await this.query<OrderRow>(
      `SELECT sale.order_id::text AS order_id, sale.store_id::text AS store_id
         FROM public.store_orders AS sale
        WHERE sale.store_id = $1::uuid
          AND (
            EXISTS (
              SELECT 1
                FROM public.store_orders_meta AS meta
               WHERE meta.order_id = sale.order_id
                 AND meta.meta_key = '_pos_client_order_id'
                 AND btrim(COALESCE(meta.meta_value #>> '{}', ''), '"') = $2
            )
            OR EXISTS (
              SELECT 1
                FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(sale.meta_data) = 'array' THEN sale.meta_data ELSE '[]'::jsonb END
                  || CASE WHEN jsonb_typeof(sale.request_payload->'meta_data') = 'array'
                       THEN sale.request_payload->'meta_data' ELSE '[]'::jsonb END
                ) AS entry
               WHERE entry->>'key' = '_pos_client_order_id'
                 AND btrim(COALESCE(entry->>'value', ''), '"') = $2
            )
          )
        ORDER BY sale.created_at DESC
        LIMIT 1`,
      params,
    );
    if (byClientOrder[0]) return byClientOrder[0];
    // The order list returns this gateway transaction id. It identifies the
    // sale even when the client order id is stored apart from the header store.
    if (!transactionId) return null;
    const byTransaction = await this.query<OrderRow>(
      `SELECT sale.order_id::text AS order_id, sale.store_id::text AS store_id
         FROM public.store_pos_payments AS payment
         JOIN public.store_orders AS sale ON sale.order_id = payment.order_id
        WHERE btrim(COALESCE(payment.provider_transaction_id, '')) = $3
          AND payment.deleted_at IS NULL
          AND (
            sale.order_id::text = $2
            OR sale.id::text = $2
            OR btrim(COALESCE(sale.client_order_id, '')) = $2
            OR btrim(COALESCE(payment.client_order_id, '')) = $2
            OR btrim(COALESCE(sale.order_number, '')) IN ($2, '#' || $2)
            OR EXISTS (
              SELECT 1
                FROM public.store_orders_meta AS meta
               WHERE meta.order_id = sale.order_id
                 AND meta.meta_key IN ('_pos_client_order_id', 'woocommerce_order_id')
                 AND btrim(COALESCE(meta.meta_value #>> '{}', ''), '"') = $2
            )
          )
        LIMIT 1`,
      [storeId, orderKey, transactionId],
    );
    return byTransaction[0] ?? null;
  }

  private async listPayments(orderId: string): Promise<PaymentRow[]> {
    return this.query<PaymentRow>(
      `SELECT id::text AS id, amount, refund_amount, is_void, status, provider,
              provider_transaction_id, metadata, payment_method
         FROM public.store_pos_payments
        WHERE order_id = $1::uuid
          AND deleted_at IS NULL
          AND entry_type = 'payment'`,
      [orderId],
    );
  }

  private async gatewayConfiguration(storeId: string): Promise<unknown> {
    const rows = await this.query<{ configuration_value: unknown }>(
      `SELECT configuration_value
         FROM public.store_pos_configurations
        WHERE store_id = $1::uuid
          AND configuration_name = 'card_payment_settings'
        LIMIT 1`,
      [storeId],
    );
    return rows[0]?.configuration_value ?? null;
  }

  private async query<T>(sql: string, params: unknown[]): Promise<T[]> {
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    try {
      const result: unknown = await db.query(sql, params);
      if (Array.isArray(result) && Array.isArray(result[0])) return result[0] as T[];
      return Array.isArray(result) ? result as T[] : [];
    } catch (error: unknown) {
      const driver = error instanceof QueryFailedError
        ? (error as { driverError?: { code?: string } }).driverError
        : undefined;
      if (driver?.code === '22P02') throw new BadRequestException('x-merchant-id and x-store-id must be UUIDs');
      throw error;
    }
  }
}

const VOIDABLE_STATUSES = new Set(['', 'completed', 'paid', 'processing', 'refunded', 'partially-refunded', 'partial-refund']);

interface Replay {
  status: VoidPaymentResult['status'];
  message: string;
  amount: number;
  totalVoided: number;
  remaining: number;
  transactionId: string | null;
  response?: unknown;
}

function replayVoid(metadata: Record<string, unknown>, localId: string): Replay | null {
  const history = Array.isArray(metadata.void_history) ? metadata.void_history : [];
  const entry = history.map((item) => asRecord(item)).find((item) => item && String(item.local_id || '') === localId);
  if (!entry) return null;
  const status = String(entry.status || entry.result || '');
  if (status !== 'voided' && status !== 'partially_voided' && status !== 'declined' && status !== 'failed') return null;
  return {
    status,
    message: String(entry.message || ''),
    amount: status === 'voided' || status === 'partially_voided' ? money(numberValue(entry.amount)) : 0,
    totalVoided: money(numberValue(entry.total_voided ?? metadata.voided_amount)),
    remaining: money(numberValue(entry.remaining_voidable)),
    transactionId: String(entry.transaction_id || '') || null,
    response: entry.response,
  };
}

function voidedAmount(metadata: Record<string, unknown>): number {
  if (typeof metadata.voided_amount === 'number' && Number.isFinite(metadata.voided_amount)) {
    return money(metadata.voided_amount);
  }
  const history = Array.isArray(metadata.void_history) ? metadata.void_history : [];
  return money(history.reduce((sum, item) => {
    const entry = asRecord(item);
    if (!entry || entry.result !== 'voided') return sum;
    return sum + numberValue(entry.amount);
  }, 0));
}

function outcomeResponse(outcome: GatewayOutcome): unknown {
  if (outcome.kind === 'approved' || outcome.kind === 'pending') return outcome.details;
  return outcome.kind === 'declined' ? outcome.response ?? outcome.details : outcome.details;
}

function attemptLocalId(body: Record<string, unknown>, headerKey?: string): string {
  for (const candidate of [body.local_id, body.localId, body.idempotency_key, body.idempotencyKey, headerKey]) {
    const value = String(candidate ?? '').trim();
    if (value) return value.slice(0, 150);
  }
  return `void:${randomUUID()}`;
}

function readAmount(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(numeric)) return Number.NaN;
  return money(numeric);
}

function metadataRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value)) ?? {};
    } catch {
      return {};
    }
  }
  return asRecord(value) ?? {};
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function numberValue(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

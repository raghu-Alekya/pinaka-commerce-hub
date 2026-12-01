export interface OrderPaymentTransaction {
  payment_id: string;
  transaction_id: string | null;
  provider: string | null;
  payment_method: string;
  payment_method_title: string | null;
  amount: number;
  currency: string | null;
  status: string;
  is_void: boolean;
  refund_amount: number;
  refundable_remaining: number;
  voided_amount: number;
  payment_at: string | null;
  gateway: {
    payment_id: string | null;
    response_code: string | null;
    response_message: string | null;
    approval_code: string | null;
    status: string | null;
  } | null;
}

export interface CardPaymentTransactionRow {
  id: string;
  order_id: string;
  provider: string | null;
  provider_transaction_id: string | null;
  payment_method: string;
  payment_method_title: string | null;
  amount: string | number;
  currency: string | null;
  status: string | null;
  is_void: boolean | null;
  refund_amount: string | number | null;
  refundable_remaining: string | number | null;
  payment_at: Date | string | null;
  voided_amount: string | null;
  payment_gateway_response: unknown;
}

export function toOrderPaymentTransaction(row: CardPaymentTransactionRow): OrderPaymentTransaction {
  return {
    payment_id: row.id,
    transaction_id: text(row.provider_transaction_id),
    provider: text(row.provider),
    payment_method: row.payment_method,
    payment_method_title: text(row.payment_method_title),
    amount: money(row.amount),
    currency: text(row.currency),
    status: text(row.status) || 'completed',
    is_void: row.is_void === true,
    refund_amount: money(row.refund_amount),
    refundable_remaining: money(row.refundable_remaining),
    voided_amount: money(row.voided_amount),
    payment_at: row.payment_at ? new Date(row.payment_at).toISOString() : null,
    gateway: gatewaySummary(row.payment_gateway_response),
  };
}

export function groupOrderPaymentTransactions(
  rows: CardPaymentTransactionRow[],
): Map<string, OrderPaymentTransaction[]> {
  const grouped = new Map<string, OrderPaymentTransaction[]>();
  for (const row of rows) {
    const current = grouped.get(row.order_id) ?? [];
    current.push(toOrderPaymentTransaction(row));
    grouped.set(row.order_id, current);
  }
  return grouped;
}

/** One gateway transaction id for the order. Empty when the order has no card sale id. */
export function cardTransactionId(transactions: OrderPaymentTransaction[] | null | undefined): string {
  const ids = (transactions ?? [])
    .map((payment) => String(payment.transaction_id || '').trim())
    .filter((id, index, all) => id.length > 0 && all.indexOf(id) === index);
  return ids[0] ?? '';
}

export function attachPaymentTransactionsToOrder<T extends object>(
  order: T,
  transactions: OrderPaymentTransaction[] | null | undefined,
): T & { payment_transactions: OrderPaymentTransaction[] | null } {
  return {
    ...order,
    payment_transactions: transactions?.length ? transactions : null,
  };
}

export function attachPaymentTransactionsToOrders<T extends { id: string }>(
  orders: T[],
  transactionsByOrderId: Map<string, OrderPaymentTransaction[]>,
): Array<T & { payment_transactions: OrderPaymentTransaction[] | null }> {
  return orders.map((order) => attachPaymentTransactionsToOrder(
    order,
    transactionsByOrderId.get(order.id) ?? null,
  ));
}

function gatewaySummary(value: unknown): OrderPaymentTransaction['gateway'] {
  const root = record(value);
  if (!root) return null;
  const payment = record(root.payment) ?? root;
  const result = record(payment.transactionResult);
  const responseCode = text(result?.responseCode);
  const responseMessage = text(result?.responseMessage) || text(payment.responsetext);
  const approvalCode = text(result?.approvalCode);
  const status = text(result?.status);
  const paymentId = text(payment.paymentId) || text(payment.transactionid);
  if (!paymentId && !responseCode && !responseMessage && !approvalCode && !status) return null;
  return {
    payment_id: paymentId,
    response_code: responseCode,
    response_message: responseMessage,
    approval_code: approvalCode,
    status,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  const trimmed = String(value ?? '').trim();
  return trimmed || null;
}

function money(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round((numeric + Number.EPSILON) * 100) / 100;
}
import {
  FNB_SCHEMA_VERSION,
  FnbValidationError,
  includeKotInTotals,
  type FnbCouponLine,
  type FnbKot,
  type FnbKotStatus,
  type FnbLineItem,
  type FnbMerchantDiscount,
  type FnbMetaEntry,
  type FnbOrderDocument,
  type FnbOrderType,
  type FnbServiceCharge,
  type FnbSummary,
} from './fnb-order.document';
import { randomUUID } from 'crypto';


const KOT_STATUS_ALIASES: Record<string, FnbKotStatus> = {
  received: 'received',
  pending: 'pending',
  'yet-to-prepare': 'pending',
  yet_to_prepare: 'pending',
  preparing: 'preparing',
  ready: 'ready',
  served: 'served',
  completed: 'completed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  recalled: 'recalled',
};

/** Statuses a newly submitted KOT may start in. Completion and cancellation are later actions. */
const CREATABLE_KOT_STATUSES = new Set<FnbKotStatus>(['received', 'pending', 'preparing', 'ready', 'served', 'recalled']);

export interface NormalizeFnbKotOptions {
  kotNumber: number;
  actor?: string | null;
  at?: string;
}

/**
 * Builds the parent document from a create-order body.
 * A body with no `kots` is a table check waiting for its first ticket.
 * A body with `kots` stores that initial ticket and does not change its amounts.
 */
export function normalizeFnbCreateOrder(body: unknown, at = new Date().toISOString()): FnbOrderDocument {
  const source = requireObject(body, 'body');
  const original = clonePayload(source);
  const orderType = readOrderType(source);
  const createdVia = readText(source.created_via ?? source.createdVia) ?? 'pinaka_pos';
  const tableId = readId(source.table_id ?? source.tableId, 'table_id',
    orderType === 'dine_in' && createdVia.toLowerCase() !== 'kioskapp');
  const zoneId = readId(source.zone_id ?? source.zoneId, 'zone_id',
    orderType === 'dine_in' && createdVia.toLowerCase() !== 'kioskapp');
  const captainId = readId(source.captain_id ?? source.captainId, 'captain_id', false);
  const kots = readKots(source.kots, captainId, at);

  return {
    schema_version: FNB_SCHEMA_VERSION,
    order_vertical: 'fnb',
    order_type: orderType,
    created_via: createdVia,
    client_order_id: readText(source.client_order_id ?? source.clientOrderId),
    order_datetime: readText(source.order_datetime ?? source.orderDatetime),
    table_id: tableId,
    table_name: readText(source.table_name ?? source.tableName),
    zone_id: zoneId,
    zone_name: readText(source.zone_name ?? source.zoneName),
    guest_count: readGuestCount(source.guest_count ?? source.guestCount),
    captain_id: captainId,
    reservation_id: readId(source.reservation_id ?? source.reservationId, 'reservation_id', false),
    customer_name: readText(source.customer_name ?? source.customerName),
    customer_note: readText(source.customer_note ?? source.customerNote),
    currency: readText(source.currency),
    coupon_lines: readCouponLines(source.coupon_lines ?? source.couponLines),
    merchant_discount: readMerchantDiscount(source.merchant_discount ?? source.merchantDiscount),
    service_charge: readServiceCharge(source.service_charge ?? source.serviceCharge),
    tip: readMoney(source.tip, 'tip', false),
    round_off: readMoney(source.round_off ?? source.roundOff, 'round_off', false),
    summary: readSummary(source.summary),
    kots,
    original_payload: original,
    revisions: [
      { revision: 1, action: 'create_parent', kot_id: null, at, actor: captainId },
      ...kots.map((kot) => ({
        revision: 1,
        action: 'create_kot' as const,
        kot_id: kot.kot_id,
        at,
        actor: captainId,
      })),
    ],
  };
  
}

export function normalizeFnbKotStatus(value: unknown): FnbKotStatus {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new FnbValidationError('status', 'status is required');
  }
  const key = String(value).trim().toLowerCase().replace(/[\s_]+/g, '-');
  const status = KOT_STATUS_ALIASES[key];
  if (!status) throw new FnbValidationError('status', `Unknown KOT status '${String(value)}'`);
  return status;
}

/**
 * Normalizes one child KOT. Create uses this for the initial ticket.
 * The later add-KOT endpoint can call it without going through parent creation.
 */
export function normalizeFnbKot(value: unknown, options: NormalizeFnbKotOptions): FnbKot {
  const source = requireObject(value, 'kot');
  const kotId = readId(source.kot_id ?? source.kotId, 'kot_id', false) ?? randomUUID();
  readCreatableKotStatus(source.status);
  const status: FnbKotStatus = 'received';
  const at = options.at ?? new Date().toISOString();
  const actor = options.actor ?? null;
  const kotNumber = options.kotNumber;
  return {
    kot_id: kotId,
    kot_number: kotNumber,
    kot_label: `KOT#${String(kotNumber).padStart(4, '0')}`,
    revision: 1,
    status,
    include_in_totals: includeKotInTotals(status),
    kot_total: readMoney(source.kot_total ?? source.kotTotal ?? source.total, 'kot_total', false),
    kot_created_time: readText(source.kot_created_time ?? source.kotCreatedTime),
    note: readText(source.note ?? source.customer_note),
    line_items: readLineItems(source.line_items ?? source.lineItems),
    status_history: [{ from: 'none', to: status, at, actor, reason: 'KOT created' }],
  };
}

function readKots(value: unknown, actor: string | null, at: string): FnbKot[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new FnbValidationError('kots', 'kots must be an array');
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const kot = normalizeFnbKot(entry, { kotNumber: index + 1, actor, at });
    const key = kot.kot_id.toLowerCase();
    if (seen.has(key)) {
      throw new FnbValidationError('kot_id', `Duplicate kot_id '${kot.kot_id}'`);
    }
    seen.add(key);
    return kot;
  });
}

function readLineItems(value: unknown): FnbLineItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new FnbValidationError('line_items', 'A KOT requires at least one line item');
  }
  return value.map((entry, index) => readLineItem(entry, index));
}

function readLineItem(value: unknown, index: number): FnbLineItem {
  const source = requireObject(value, `line_items[${index}]`);
  const field = (name: string) => `line_items[${index}].${name}`;
  const veg = source.is_veg ?? source.isVeg;
  const isVeg = veg === true || veg === 1 || veg === '1' || veg === 'true';
  const variationId = readId(source.variation_id ?? source.variationId, field('variation_id'), false);
  const productId = readId(source.product_id ?? source.productId, field('product_id'), false) ?? variationId;
  const name = readText(source.name ?? source.product_name ?? source.productName ?? source.item_name) ?? (productId ? `Item ${productId}` : null);
  if (!productId) {
    throw new FnbValidationError(field('product_id'), 'product_id or variation_id is required');
  }
  if (!name) {
    throw new FnbValidationError(field('name'), 'name is required');
  }
  return {
    item_id: readId(source.item_id ?? source.itemId ?? source.id, field('item_id'), false),
    product_id: productId,
    variation_id: variationId,
    name,
    is_veg: isVeg,
    quantity: readQuantity(source.quantity, field('quantity')),
    product_price: readMoney(source.product_price ?? source.productPrice ?? source.price, field('product_price'), false),
    subtotal: readMoney(source.subtotal, field('subtotal'), false),
    total: readMoney(source.total, field('total'), false),
    subtotal_tax: readMoney(source.subtotal_tax ?? source.subtotalTax, field('subtotal_tax'), false),
    total_tax: readMoney(source.total_tax ?? source.totalTax, field('total_tax'), false),
    tax_class: readText(source.tax_class ?? source.taxClass),
    meta_data: readMetaData(source.meta_data ?? source.metaData, field('meta_data')),
  };

  
}

function readOrderType(source: Record<string, unknown>): FnbOrderType {
  const explicit = readText(source.order_type ?? source.orderType)?.toLowerCase().replace(/[\s-]+/g, '_');
  if (explicit === 'dine_in' || explicit === 'takeaway' || explicit === 'online') return explicit;
  if (explicit) {
    throw new FnbValidationError('order_type', "order_type must be dine_in, takeaway, or online");
  }
  const createdVia = readText(source.created_via ?? source.createdVia)?.toLowerCase();
  if (createdVia === 'takeaway') return 'takeaway';
  if (createdVia === 'online') return 'online';
  const flag = readText(source.flag_type ?? source.flagType)?.toLowerCase();
  if (flag === 'parent_takeaway_order') return 'takeaway';
  if (flag === 'parent_online_order') return 'online';
  if (flag === 'parent_order') return 'dine_in';
  return 'dine_in';
}

function readCreatableKotStatus(value: unknown): FnbKotStatus {
  const status = readKotStatus(value);
  if (!CREATABLE_KOT_STATUSES.has(status)) {
    throw new FnbValidationError(
      'status',
      `A new KOT cannot start as '${status}'.`,
    );
  }
  return status;
}

function readKotStatus(value: unknown): FnbKotStatus {
  if (value === undefined || value === null || value === '') return 'pending';
  const key = String(value).trim().toLowerCase().replace(/[\s_]+/g, '-');
  const status = KOT_STATUS_ALIASES[key];
  if (!status) {
    throw new FnbValidationError('status', `Unknown KOT status '${String(value)}'`);
  }
  return status;
}

function readCouponLines(value: unknown): FnbCouponLine[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new FnbValidationError('coupon_lines', 'coupon_lines must be an array');
  }
  return value.map((entry, index) => {
    const source = requireObject(entry, `coupon_lines[${index}]`);
    const code = readText(source.code);
    if (!code) {
      throw new FnbValidationError(`coupon_lines[${index}].code`, 'Coupon code is required');
    }
    return {
      code,
      value: readMoney(source.value, `coupon_lines[${index}].value`, false),
      discount: readMoney(source.discount ?? source.discount_amount, `coupon_lines[${index}].discount`, false),
      discount_tax: readMoney(source.discount_tax ?? source.discountTax, `coupon_lines[${index}].discount_tax`, false),
      discount_type: readText(source.discount_type ?? source.discountType),
    };
  });
}

function readMerchantDiscount(value: unknown): FnbMerchantDiscount | null {
  if (value === undefined || value === null) return null;
  const source = requireObject(value, 'merchant_discount');
  const typeText = readText(source.type ?? source.discount_type)?.toLowerCase() ?? null;
  if (typeText && typeText !== 'fixed' && typeText !== 'percentage') {
    throw new FnbValidationError('merchant_discount.type', "merchant_discount.type must be fixed or percentage");
  }
  const isNc = source.is_nc ?? source.isNc;
  return {
    type: typeText,
    amount: readMoney(source.amount, 'merchant_discount.amount', false),
    value: readMoney(source.value, 'merchant_discount.value', false),
    reason: readText(source.reason),
    is_nc: isNc === true || isNc === 'yes' || isNc === 1 || isNc === '1',
  };
}

function readServiceCharge(value: unknown): FnbServiceCharge | null {
  if (value === undefined || value === null) return null;
  const source = requireObject(value, 'service_charge');
  return {
    percentage: readMoney(source.percentage ?? source.service_charge_percentage, 'service_charge.percentage', false),
    amount: readMoney(source.amount ?? source.service_charge_value ?? source.total, 'service_charge.amount', false),
  };
}

function readSummary(value: unknown): FnbSummary {
  const source = value === undefined || value === null ? {} : requireObject(value, 'summary');
  return {
    gross_total: readMoney(source.gross_total ?? source.grossTotal, 'summary.gross_total', false),
    item_tax: readMoney(source.item_tax ?? source.itemTax ?? source.tax, 'summary.item_tax', false),
    coupon_total: readMoney(source.coupon_total ?? source.couponTotal, 'summary.coupon_total', false),
    merchant_discount: readMoney(source.merchant_discount ?? source.merchantDiscount, 'summary.merchant_discount', false),
    service_charge: readMoney(source.service_charge ?? source.serviceCharge, 'summary.service_charge', false),
    tip: readMoney(source.tip, 'summary.tip', false),
    round_off: readMoney(source.round_off ?? source.roundOff, 'summary.round_off', false),
    net_total: readMoney(source.net_total ?? source.netTotal, 'summary.net_total', false),
  };
}

function readMetaData(value: unknown, field: string): FnbMetaEntry[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new FnbValidationError(field, 'meta_data must be an array');
  }
  return value.map((entry, index) => {
    const source = requireObject(entry, `${field}[${index}]`);
    const key = readText(source.key);
    if (!key) {
      throw new FnbValidationError(`${field}[${index}].key`, 'meta_data key is required');
    }
    return { key, value: source.value === undefined ? null : cloneValue(source.value) };
  });
}

function readGuestCount(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const numeric = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new FnbValidationError('guest_count', 'guest_count must be a positive integer');
  }
  return numeric;
}

function readQuantity(value: unknown, field: string): number {
  const numeric = readMoney(value, field, true);
  if (numeric === null || numeric <= 0) {
    throw new FnbValidationError(field, `${field} must be greater than 0`);
  }
  return numeric;
}

/** Copies a POS amount. Missing values stay null and are never derived from another field. */
function readMoney(value: unknown, field: string, required: boolean): number | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new FnbValidationError(field, `${field} is required`);
    return null;
  }
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(numeric)) {
    throw new FnbValidationError(field, `${field} must be a number`);
  }
  return numeric;
}

function readId(value: unknown, field: string, required: boolean): string | null {
  const text = readText(value);
  if (!text) {
    if (required) throw new FnbValidationError(field, `${field} is required`);
    return null;
  }
  return text;
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text ? text : null;
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FnbValidationError(field, `${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function clonePayload(value: Record<string, unknown>): Record<string, unknown> {
  return cloneValue(value) as Record<string, unknown>;
}

function cloneValue(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    throw new FnbValidationError('body', 'Request payload could not be copied');
  }
}

export const FNB_SCHEMA_VERSION = 1;

/** Kitchen statuses. `yet-to-prepare` from the POS is stored as `pending`. */
export const FNB_KOT_STATUSES = [
  'received',
  'pending',
  'preparing',
  'ready',
  'served',
  'completed',
  'cancelled',
  'recalled',
] as const;

export type FnbKotStatus = (typeof FNB_KOT_STATUSES)[number];

/** Item edits are accepted only while the KOT is still in the kitchen queue. */
export const FNB_EDITABLE_KOT_STATUSES = ['received', 'pending', 'preparing', 'ready'] as const;

export type FnbEditableKotStatus = (typeof FNB_EDITABLE_KOT_STATUSES)[number];

export const FNB_ORDER_TYPES = ['dine_in', 'takeaway', 'online'] as const;

export type FnbOrderType = (typeof FNB_ORDER_TYPES)[number];

export class FnbValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'FnbValidationError';
    this.field = field;
  }
}

export function isEditableKotStatus(status: FnbKotStatus): status is FnbEditableKotStatus {
  return status === 'received' || status === 'pending' || status === 'preparing' || status === 'ready';
}

/**
 * Rejects item changes once the KOT has left the editable kitchen states.
 * `served`, `completed`, and `cancelled` stay distinct and all fail this check.
 */
export function assertKotEditable(status: FnbKotStatus): void {
  if (isEditableKotStatus(status)) return;
  throw new FnbValidationError(
    'status',
    `KOT status '${status}' cannot be updated. Editable statuses are received, pending, preparing, and ready.`,
  );
}

/** Cancelled KOTs stay on the check and are left out of later parent aggregation. */
export function includeKotInTotals(status: FnbKotStatus): boolean {
  return status !== 'cancelled';
}

/** WooCommerce order item meta entry. `value` is preserved as the POS sent it. */
export interface FnbMetaEntry {
  key: string;
  value: unknown;
}

export interface FnbCouponLine {
  code: string;
  /** Raw percent, or the fixed amount per cart or per product. The computed money is stored in `discount`. */
  value?: number | null;
  /** Product ids for a `fixed_product` coupon. An empty list applies to every billable line. */
  product_ids?: string[];
  discount: number | null;
  discount_tax: number | null;
  discount_type: string | null;
}

/** Parent-level merchant discount. `amount` is the POS money snapshot, not a computed percent. */
export interface FnbMerchantDiscount {
  type: 'fixed' | 'percentage' | null;
  amount: number | null;
  value: number | null;
  reason: string | null;
  is_nc: boolean;
}

/** Parent-level service charge. `amount` is stored separately from `percentage`. */
export interface FnbServiceCharge {
  percentage: number | null;
  amount: number | null;
}

export interface FnbSummary {
  gross_total: number | null;
  item_tax: number | null;
  coupon_total: number | null;
  merchant_discount: number | null;
  service_charge: number | null;
  tip: number | null;
  round_off: number | null;
  net_total: number | null;
}

export interface FnbLineItem {
  item_id: string | null;
  product_id: string;
  variation_id: string | null;
  name: string;
  is_veg: boolean;
  quantity: number;
  product_price: number | null;
  subtotal: number | null;
  total: number | null;
  subtotal_tax: number | null;
  total_tax: number | null;
  tax_class: string | null;
  tax_rate?: number;
  priced_at?: string;
  meta_data: FnbMetaEntry[];
  item_status?: 'served' | 'cancelled' | null;
}

export interface FnbKotStatusEvent {
  from: string;
  to: FnbKotStatus;
  at: string;
  actor: string | null;
  reason: string | null;
}

/** One child KOT. Money fields are the POS snapshot for this KOT only. */
export interface FnbKot {
  kot_id: string;
  kot_number: number;
  kot_label: string;
  revision: number;
  status: FnbKotStatus;
  include_in_totals: boolean;
  kot_subtotal?: number | null;
  kot_tax_total?: number | null;
  kot_total: number | null;
  kot_created_time: string | null;
  note: string | null;
  line_items: FnbLineItem[];
  status_history: FnbKotStatusEvent[];
}

export interface FnbRevision {
  revision: number;
  action: 'create_parent' | 'update_parent' | 'create_kot' | 'update_kot' | 'update_kot_status' | 'serve_kot_item' | 'cancel_kot_item' | 'complete_parent' | 'cancel_parent';
  kot_id: string | null;
  item_ids?: string[];
  at: string;
  actor: string | null;
  previous_kot_subtotal?: number | null;
  previous_kot_tax_total?: number | null;
  previous_kot_total?: number | null;
}

/**
 * Parent F&B check stored in `store_orders_meta`.
 * `kots` is empty when the POS opens a table before the first ticket.
 */
export interface FnbOrderDocument {
  schema_version: typeof FNB_SCHEMA_VERSION;
  order_vertical: 'fnb';
  order_type: FnbOrderType;
  created_via: string;
  client_order_id: string | null;
  order_datetime: string | null;
  table_id: string | null;
  table_name: string | null;
  zone_id: string | null;
  zone_name: string | null;
  modifiers_taxable?: boolean;
  guest_count: number | null;
  captain_id: string | null;
  reservation_id: string | null;
  customer_name: string | null;
  customer_note: string | null;
  currency: string | null;
  coupon_lines: FnbCouponLine[];
  merchant_discount: FnbMerchantDiscount | null;
  service_charge: FnbServiceCharge | null;
  tip: number | null;
  round_off: number | null;
  summary: FnbSummary;
  kots: FnbKot[];
  original_payload: Record<string, unknown>;
  revisions: FnbRevision[];
}

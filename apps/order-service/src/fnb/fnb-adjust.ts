import { FnbValidationError, type FnbCouponLine, type FnbMerchantDiscount, type FnbOrderDocument } from './fnb-order.document';

const MONEY = /^\d+(?:\.\d{1,2})?$/;

export interface FnbStoredCoupon {
  code: string;
  discountType: string;
  amount: number;
  productIds: string[];
  dateExpires: Date | null;
  minimumAmount: number;
  maximumAmount: number;
  usageLimit: number | null;
  usageCount: number;
  excludeSaleItems: boolean;
}

/** A parent can close only when every ticket is completed or cancelled. Served stays open. */
export function fnbParentCompleteBlocker(document: FnbOrderDocument): string | null {
  const open = document.kots.some((kot) => kot.status !== 'completed' && kot.status !== 'cancelled');
  return open ? 'Cannot complete parent order. All KOT Orders not completed' : null;
}

/** A dine-in check can be cancelled only after every ticket is already cancelled. */
export function fnbParentCancelBlocker(document: FnbOrderDocument): string | null {
  const open = document.kots.some((kot) => kot.status !== 'cancelled');
  return open ? 'This Order contains KOT child orders and cannot be canceled.' : null;
}

export function fnbHasBillableLines(document: FnbOrderDocument): boolean {
  return document.kots.some((kot) => kot.include_in_totals && kot.line_items.length > 0);
}

/** Service charge is accepted only from 1 to 5, matching the POS request. */
export function readServiceChargePercentage(value: unknown): number {
  const percentage = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  const hundredths = Math.round(percentage * 100);
  if (!Number.isFinite(percentage) || Math.abs(percentage * 100 - hundredths) > 1e-6 || hundredths < 100 || hundredths > 500) {
    throw new FnbValidationError('service_charge_percentage', 'Service charge must be between 1 and 5');
  }
  return hundredths / 100;
}

export function readTipAmount(value: unknown): number {
  const text = String(value ?? '').trim();
  if (!MONEY.test(text) || Number(text) <= 0) {
    throw new FnbValidationError('amount', 'Tip amount must be greater than 0');
  }
  return Number(text);
}

export function readIsNc(value: unknown): boolean {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'yes' || text === 'true' || text === '1';
}

/**
 * Flutter sends `amount` as money or as a percent string such as `10%`.
 * `type` and `value` are accepted when the caller already split them.
 */
export function readMerchantDiscountInput(input: {
  amount?: unknown;
  type?: unknown;
  value?: unknown;
  isNc?: unknown;
  reason?: unknown;
}): FnbMerchantDiscount {
  const isNc = readIsNc(input.isNc);
  const reason = text(input.reason);
  if (isNc) {
    if (!reason) throw new FnbValidationError('reason', 'Please mention the discount reason.');
    return { type: null, amount: null, value: null, reason, is_nc: true };
  }
  if ((input.amount === undefined || input.amount === null || String(input.amount).trim() === '')
    && (input.value === undefined || input.value === null || String(input.value).trim() === '')) {
    throw new FnbValidationError('amount', 'discount percentage (or) amount is required.');
  }
  const explicit = text(input.type)?.toLowerCase() ?? null;
  const raw = text(input.value) ?? text(input.amount) ?? '';
  const percent = raw.endsWith('%');
  const numeric = percent ? raw.slice(0, -1).trim() : raw;
  if (!MONEY.test(numeric)) {
    throw new FnbValidationError('amount', 'Invalid discount amount.');
  }
  const type = explicit === 'percentage' || (!explicit && percent) ? 'percentage' : explicit === 'fixed' || !explicit ? 'fixed' : null;
  if (!type) throw new FnbValidationError('type', 'merchant_discount.type must be fixed or percentage');
  const value = Number(numeric);
  if (type === 'percentage' && (value <= 0 || value > 100)) {
    throw new FnbValidationError('amount', 'Invalid discount percentage.');
  }
  if (type === 'fixed' && value <= 0) {
    throw new FnbValidationError('amount', 'Invalid discount amount.');
  }
  return { type, amount: null, value, reason, is_nc: false };
}

export function assertFnbCouponApplicable(input: {
  coupon: FnbStoredCoupon;
  gross: number;
  now: Date;
  hasSaleItem: boolean;
  matchesProduct: boolean;
}): void {
  if (!(input.coupon.amount > 0)) {
    throw new FnbValidationError('coupon_lines', 'The coupon code is invalid.');
  }
  if (input.coupon.dateExpires && input.coupon.dateExpires.getTime() <= input.now.getTime()) {
    throw new FnbValidationError('coupon_lines', 'This coupon has expired.');
  }
  if (input.coupon.usageLimit != null && input.coupon.usageCount >= input.coupon.usageLimit) {
    throw new FnbValidationError('coupon_lines', 'This coupon has reached its usage limit.');
  }
  if (input.coupon.minimumAmount > 0 && input.gross < input.coupon.minimumAmount) {
    throw new FnbValidationError('coupon_lines', 'The minimum order amount required for this coupon has not been met.');
  }
  if (input.coupon.maximumAmount > 0 && input.gross > input.coupon.maximumAmount) {
    throw new FnbValidationError('coupon_lines', 'This coupon cannot be applied because the order exceeds the allowed amount.');
  }
  if (input.coupon.excludeSaleItems && input.hasSaleItem) {
    throw new FnbValidationError('coupon_lines', 'This coupon cannot be applied to sale items.');
  }
  if (!input.matchesProduct) {
    throw new FnbValidationError('coupon_lines', 'This coupon is not applicable to this order.');
  }
}

export function couponMatchesBill(document: FnbOrderDocument, coupon: FnbStoredCoupon): boolean {
  const type = coupon.discountType.trim().toLowerCase();
  if (type !== 'fixed_product') return true;
  if (!coupon.productIds.length) return fnbHasBillableLines(document);
  const ids = new Set(coupon.productIds.map((id) => id.toLowerCase()));
  return document.kots.some((kot) => kot.include_in_totals && kot.line_items.some((line) => {
    if (line.item_status === 'cancelled') return false;
    const productId = line.product_id.trim().toLowerCase();
    const variationId = line.variation_id?.trim().toLowerCase() ?? '';
    return ids.has(productId) || ids.has(variationId);
  }));
}

export function couponLineFromRule(coupon: FnbStoredCoupon): FnbCouponLine {
  return {
    code: coupon.code,
    value: coupon.amount,
    product_ids: coupon.productIds,
    discount: null,
    discount_tax: null,
    discount_type: coupon.discountType,
  };
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

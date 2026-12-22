import type { FnbCouponLine, FnbLineItem, FnbOrderDocument } from './fnb-order.document';
import { priceFnbTaxAmounts, type FnbTaxConfiguration } from './fnb-pricing';

const MONEY_TOLERANCE_CENTS = 1;

export interface FnbParentSnapshotCheck {
  ok: boolean;
  checked: boolean;
  field: string;
  actual: number | null;
  expected: number | null;
  message: string;
}

/**
 * Parent payable from the parent snapshot.
 * `summary.gross_total` is pre-tax, so `summary.item_tax` is added once.
 * When gross is absent, billable `kot_total` values are used and tax is not added again.
 * Cancelled KOTs are omitted. This does not read line items and does not write the document.
 */
export function expectedParentNet(document: FnbOrderDocument): number | null {
  if (document.merchant_discount?.is_nc) {
    return document.summary.tip ?? document.tip ?? 0;
  }
  const base = parentBase(document);
  if (!base) return null;
  const coupon = singleAmount('summary.coupon_total', document.summary.coupon_total, couponDiscount(document.coupon_lines));
  const merchant = singleAmount('summary.merchant_discount', document.summary.merchant_discount, document.merchant_discount?.amount ?? null);
  const service = singleAmount('summary.service_charge', document.summary.service_charge, document.service_charge?.amount ?? null);
  const tip = singleAmount('summary.tip', document.summary.tip, document.tip);
  const roundOff = singleAmount('summary.round_off', document.summary.round_off, document.round_off);
  if (coupon instanceof Conflict || merchant instanceof Conflict || service instanceof Conflict || tip instanceof Conflict || roundOff instanceof Conflict) {
    return null;
  }
  const tax = base.source === 'gross' ? (document.summary.item_tax ?? 0) : 0;
  const cents = toCents(base.amount)
    - toCents(coupon)
    + toCents(tax)
    + toCents(merchant)
    + toCents(service)
    + toCents(tip)
    + toCents(roundOff);
  return fromCents(cents);
}

/** Compares `summary.net_total` with the parent snapshot. A mismatch is reported and not written back. */
export function validateParentSnapshot(document: FnbOrderDocument): FnbParentSnapshotCheck {
  const conflict = firstConflict(document);
  if (conflict) {
    return {
      ok: false,
      checked: true,
      field: conflict.field,
      actual: conflict.actual,
      expected: conflict.expected,
      message: conflict.message,
    };
  }
  const actual = document.summary.net_total;
  const expected = expectedParentNet(document);
  if (actual === null || expected === null) {
    return {
      ok: true,
      checked: false,
      field: 'summary.net_total',
      actual,
      expected,
      message: 'Parent net total was not compared because the POS snapshot is incomplete',
    };
  }
  const matches = Math.abs(toCents(actual) - toCents(expected)) <= MONEY_TOLERANCE_CENTS;
  return {
    ok: matches,
    checked: true,
    field: 'summary.net_total',
    actual,
    expected,
    message: matches
      ? 'Parent net total matches the parent snapshot'
      : `Parent net total ${actual} does not match the parent snapshot ${expected}`,
  };
}

function parentBase(document: FnbOrderDocument): { amount: number; source: 'gross' | 'kots' } | null {
  if (document.summary.gross_total !== null) {
    return { amount: document.summary.gross_total, source: 'gross' };
  }
  const billable = document.kots.filter((kot) => kot.include_in_totals);
  if (billable.some((kot) => kot.kot_total === null)) return null;
  const amount = billable.reduce((sum, kot) => sum + toCents(kot.kot_total ?? 0), 0);
  return { amount: fromCents(amount), source: 'kots' };
}

function couponDiscount(lines: FnbCouponLine[]): number | null {
  if (!lines.length) return null;
  if (lines.some((line) => line.discount === null)) return null;
  return fromCents(lines.reduce((sum, line) => sum + toCents(line.discount ?? 0), 0));
}

class Conflict {
  constructor(
    readonly field: string,
    readonly actual: number,
    readonly expected: number,
    readonly message: string,
  ) {}
}

/** Uses the summary amount when both copies agree. A difference is a conflict, not a second charge. */
function singleAmount(field: string, summaryAmount: number | null, detailAmount: number | null): number | Conflict {
  if (summaryAmount === null) return detailAmount ?? 0;
  if (detailAmount === null) return summaryAmount;
  if (Math.abs(toCents(summaryAmount) - toCents(detailAmount)) <= MONEY_TOLERANCE_CENTS) return summaryAmount;
  return new Conflict(
    field,
    detailAmount,
    summaryAmount,
    `${field} ${summaryAmount} does not match the parent detail amount ${detailAmount}`,
  );
}

function firstConflict(document: FnbOrderDocument): Conflict | null {
  const amounts = [
    singleAmount('summary.coupon_total', document.summary.coupon_total, couponDiscount(document.coupon_lines)),
    singleAmount('summary.merchant_discount', document.summary.merchant_discount, document.merchant_discount?.amount ?? null),
    singleAmount('summary.service_charge', document.summary.service_charge, document.service_charge?.amount ?? null),
    singleAmount('summary.tip', document.summary.tip, document.tip),
    singleAmount('summary.round_off', document.summary.round_off, document.round_off),
  ];
  return amounts.find((amount): amount is Conflict => amount instanceof Conflict) ?? null;
}

/** Present older no-charge orders whose stored discount predates the NC calculation. */
export function presentFnbParentSummary(document: FnbOrderDocument): FnbOrderDocument['summary'] {
  const summary = document.summary;
  if (!document.merchant_discount?.is_nc || (summary.merchant_discount ?? 0) !== 0 || summary.gross_total === null) return summary;
  const waived = Math.max(0, toCents(summary.gross_total) + toCents(summary.item_tax ?? 0) - toCents(summary.coupon_total ?? 0));
  return { ...summary, merchant_discount: fromCents(waived) };
}

export interface FnbParentBill {
  grossTotal: number;
  itemTax: number;
  couponTotal: number;
  couponTax: number;
  merchantDiscount: number;
  serviceCharge: number;
  tip: number;
  roundOff: number;
  netTotal: number;
}

/**
 * Rebuilds the parent payable from frozen KOT lines.
 * KOT tax is not added again. Coupon, merchant discount, service charge, and tip
 * are reapplied from the values already stored on the check.
 */
export function calculateFnbParentBill(input: {
  document: FnbOrderDocument;
  configuration: FnbTaxConfiguration;
}): FnbParentBill {
  const places = input.configuration.decimalPlaces;
  const parts = billableParts(input.document, places);
  const grossMinor = parts.reduce((sum, part) => sum + part.minor, 0);
  const couponMinor = couponMinorOf(input.document, grossMinor, places);
  const shares = spreadAmount(parts.map((part) => part.minor), couponMinor);
  const taxableMinor = parts.map((part, index) => part.rate > 0 ? Math.max(0, part.minor - shares[index]) : 0);
  const rates = parts.map((part) => part.rate);
  const taxBefore = priceFnbTaxAmounts({
    taxableMinor: parts.map((part) => (part.rate > 0 ? part.minor : 0)),
    rates,
    taxCalculation: input.configuration.taxCalculation,
  });
  const taxAfter = priceFnbTaxAmounts({
    taxableMinor,
    rates,
    taxCalculation: input.configuration.taxCalculation,
  });
  const itemTaxMinor = taxAfter.reduce((sum, tax) => sum + tax, 0);
  const couponTaxMinor = taxBefore.reduce((sum, tax) => sum + tax, 0) - itemTaxMinor;
  const isNc = input.document.merchant_discount?.is_nc === true;
  const afterTaxMinor = grossMinor - couponMinor + itemTaxMinor;
  let merchantMinor = isNc ? Math.max(0, afterTaxMinor) : merchantMinorOf(input.document, grossMinor, places);
  if (merchantMinor > afterTaxMinor) merchantMinor = Math.max(0, afterTaxMinor);
  const serviceMinor = isNc || input.document.order_type === 'takeaway'
    ? 0
    : percentMinor(grossMinor, input.document.service_charge?.percentage);
  const tipMinor = Math.max(0, minor(input.document.tip ?? input.document.summary.tip ?? 0, places));
  let payableMinor = isNc ? tipMinor : afterTaxMinor - merchantMinor + serviceMinor + tipMinor;
  let roundOffMinor = 0;
  if (!isNc) {
    const rounded = roundMinor(payableMinor, places, input.configuration.rounding);
    roundOffMinor = rounded - payableMinor;
    payableMinor = rounded;
  }
  if (payableMinor < 0) payableMinor = 0;
  return {
    grossTotal: major(grossMinor, places),
    itemTax: major(itemTaxMinor, places),
    couponTotal: major(couponMinor, places),
    couponTax: major(couponTaxMinor, places),
    merchantDiscount: major(merchantMinor, places),
    serviceCharge: major(serviceMinor, places),
    tip: major(tipMinor, places),
    roundOff: major(roundOffMinor, places),
    netTotal: major(payableMinor, places),
  };
}

function billableParts(document: FnbOrderDocument, places: number): Array<{ minor: number; rate: number }> {
  const modifiersTaxable = document.modifiers_taxable === true;
  const parts: Array<{ minor: number; rate: number }> = [];
  for (const kot of document.kots) {
    if (!kot.include_in_totals) continue;
    for (const line of kot.line_items) {
      if (line.item_status === 'cancelled') continue;
      const product = Math.max(0, minor(line.subtotal ?? line.total ?? 0, places));
      const modifier = Math.max(0, modifierAmount(line, places));
      const rate = line.tax_rate ?? 0;
      const taxable = rate > 0 ? product + (modifiersTaxable ? modifier : 0) : 0;
      const nonTaxable = product + modifier - taxable;
      if (taxable > 0) parts.push({ minor: taxable, rate });
      if (nonTaxable > 0) parts.push({ minor: nonTaxable, rate: 0 });
    }
  }
  return parts;
}

function modifierAmount(line: FnbLineItem, places: number): number {
  const entry = line.meta_data.find((item) => item.key === '_extra_modifier_amount');
  return typeof entry?.value === 'number' || typeof entry?.value === 'string' ? minor(Number(entry.value), places) : 0;
}

function couponMinorOf(document: FnbOrderDocument, grossMinor: number, places: number): number {
  const coupon = document.coupon_lines[0];
  if (!coupon || grossMinor <= 0) return 0;
  const type = (coupon.discount_type ?? 'fixed_cart').trim().toLowerCase();
  if ((type === 'percent' || type === 'percentage') && coupon.value != null) {
    return Math.min(grossMinor, Math.max(0, Math.round(grossMinor * coupon.value / 100)));
  }
  if (type === 'fixed_product' && coupon.value != null) {
    return Math.min(grossMinor, Math.max(0, fixedProductMinor(document, coupon, places)));
  }
  return Math.min(grossMinor, Math.max(0, minor(coupon.value ?? coupon.discount ?? 0, places)));
}

function fixedProductMinor(document: FnbOrderDocument, coupon: FnbCouponLine, places: number): number {
  const unit = Math.max(0, minor(coupon.value ?? 0, places));
  const ids = new Set((coupon.product_ids ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean));
  let quantityHundredths = 0;
  for (const kot of document.kots) {
    if (!kot.include_in_totals) continue;
    for (const line of kot.line_items) {
      if (line.item_status === 'cancelled') continue;
      const productId = line.product_id.trim().toLowerCase();
      const variationId = line.variation_id?.trim().toLowerCase() ?? '';
      if (ids.size && !ids.has(productId) && !ids.has(variationId)) continue;
      quantityHundredths += Math.round((Number(line.quantity) || 0) * 100);
    }
  }
  return Math.round(unit * quantityHundredths / 100);
}

function merchantMinorOf(document: FnbOrderDocument, grossMinor: number, places: number): number {
  const merchant = document.merchant_discount;
  if (!merchant) return 0;
  const raw = merchant.value ?? merchant.amount ?? 0;
  if (merchant.type === 'percentage') return percentMinor(grossMinor, raw);
  return Math.max(0, minor(raw, places));
}

function percentMinor(baseMinor: number, percent: number | null | undefined): number {
  if (percent == null || !Number.isFinite(percent) || percent <= 0 || baseMinor <= 0) return 0;
  return Math.max(0, Math.round(baseMinor * percent / 100));
}

function spreadAmount(parts: number[], amount: number): number[] {
  const base = parts.reduce((sum, part) => sum + part, 0);
  const capped = Math.min(Math.max(0, amount), base);
  let used = 0;
  return parts.map((part, index) => {
    if (index === parts.length - 1) return Math.min(part, Math.max(0, capped - used));
    const share = Math.min(part, capped - used, Math.round(base ? capped * part / base : 0));
    used += share;
    return share;
  });
}

function roundMinor(payableMinor: number, places: number, rounding: FnbTaxConfiguration['rounding']): number {
  if (rounding === 'nearest-cent') return payableMinor;
  const factor = 10 ** places;
  const majorUnits = payableMinor / factor;
  const rounded = rounding === 'down'
    ? Math.trunc(majorUnits)
    : rounding === 'up'
      ? (majorUnits >= 0 ? Math.ceil(majorUnits) : Math.floor(majorUnits))
      : Math.round(majorUnits);
  return rounded * factor;
}

function minor(value: number, places: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10 ** places);
}

function major(value: number, places: number): number {
  return Number((value / 10 ** places).toFixed(places));
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

function fromCents(cents: number): number {
  return cents / 100;
}

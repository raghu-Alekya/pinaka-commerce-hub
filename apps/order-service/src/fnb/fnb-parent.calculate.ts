import type { FnbCouponLine, FnbOrderDocument } from './fnb-order.document';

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

function toCents(value: number): number {
  return Math.round(value * 100);
}

function fromCents(cents: number): number {
  return cents / 100;
}

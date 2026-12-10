import type { FnbKot, FnbLineItem, FnbMetaEntry } from './fnb-order.document';

const MONEY_TOLERANCE_CENTS = 1;

export interface FnbKotSnapshotCheck {
  ok: boolean;
  checked: boolean;
  kot_id: string;
  field: 'kot_total';
  actual: number | null;
  expected: number | null;
  message: string;
}

/**
 * Reads one KOT snapshot. Line `total` is tax-exclusive.
 * Tax and modifier amounts are added once. The KOT object is not changed.
 * Returns null when a line has no `total` or `subtotal`, because the POS snapshot is incomplete.
 */
export function expectedKotTotal(kot: FnbKot): number | null {
  if (!kot.line_items.length) return null;
  let cents = 0;
  for (const line of kot.line_items) {
    const merchandise = line.total ?? line.subtotal;
    if (merchandise === null) return null;
    cents += toCents(merchandise) + toCents(lineTax(line)) + toCents(modifierAmount(line));
  }
  return fromCents(cents);
}

/** Compares `kot_total` with the line snapshot. A mismatch is reported and not written back. */
export function validateKotSnapshot(kot: FnbKot): FnbKotSnapshotCheck {
  const expected = kot.kot_total === null ? null : expectedKotTotal(kot);
  if (kot.kot_total === null || expected === null) {
    return {
      ok: true,
      checked: false,
      kot_id: kot.kot_id,
      field: 'kot_total',
      actual: kot.kot_total,
      expected,
      message: 'KOT total was not compared because the POS snapshot is incomplete',
    };
  }
  const matches = Math.abs(toCents(kot.kot_total) - toCents(expected)) <= MONEY_TOLERANCE_CENTS;
  return {
    ok: matches,
    checked: true,
    kot_id: kot.kot_id,
    field: 'kot_total',
    actual: kot.kot_total,
    expected,
    message: matches
      ? 'KOT total matches the line snapshot'
      : `KOT total ${kot.kot_total} does not match the line snapshot ${expected}`,
  };
}

function lineTax(line: FnbLineItem): number {
  return line.total_tax ?? line.subtotal_tax ?? 0;
}

/** `_extra_modifier_amount` wins. Addon rows are used only when that meta entry is absent. */
function modifierAmount(line: FnbLineItem): number {
  const recorded = metaNumber(line.meta_data, '_extra_modifier_amount');
  if (recorded !== null) return recorded;
  return addonTotal(line.meta_data, '_addons') + addonTotal(line.meta_data, '_modifiers');
}

function addonTotal(meta: FnbMetaEntry[], key: string): number {
  const entry = meta.find((item) => item.key === key);
  if (!Array.isArray(entry?.value)) return 0;
  return entry.value.reduce((sum, row) => {
    if (!row || typeof row !== 'object') return sum;
    const total = (row as { total?: unknown }).total;
    return sum + (typeof total === 'number' && Number.isFinite(total) ? total : 0);
  }, 0);
}

function metaNumber(meta: FnbMetaEntry[], key: string): number | null {
  const entry = meta.find((item) => item.key === key);
  return typeof entry?.value === 'number' && Number.isFinite(entry.value) ? entry.value : null;
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

function fromCents(cents: number): number {
  return cents / 100;
}

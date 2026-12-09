import assert from 'node:assert/strict';
import test from 'node:test';
import type { FnbKot, FnbOrderDocument } from './fnb-order.document';
import { expectedParentNet, validateParentSnapshot } from './fnb-parent.calculate';

test('the parent net uses gross, tax, coupon, discount, service, tip, and round-off once', () => {
  const order = parent({
    summary: {
      gross_total: 21,
      item_tax: 1,
      coupon_total: 2,
      merchant_discount: -5,
      service_charge: 1.05,
      tip: 10,
      round_off: -0.05,
      net_total: 26,
    },
    coupon_lines: [{ code: 'SAVE2', discount: 2, discount_tax: null, discount_type: 'fixed_cart' }],
    tip: 10,
  });

  const check = validateParentSnapshot(order);

  assert.equal(check.ok, true);
  assert.equal(check.expected, 26);
  assert.equal(order.summary.net_total, 26);
});

test('a mismatched parent net is reported and the POS value stays in place', () => {
  const order = parent({
    summary: {
      gross_total: 21,
      item_tax: 1,
      coupon_total: null,
      merchant_discount: null,
      service_charge: null,
      tip: null,
      round_off: null,
      net_total: 99,
    },
  });

  const check = validateParentSnapshot(order);

  assert.equal(check.ok, false);
  assert.equal(check.expected, 22);
  assert.equal(check.actual, 99);
  assert.equal(order.summary.net_total, 99);
});

test('billable KOT totals are the parent base when gross is absent, without adding tax again', () => {
  const order = parent({
    summary: emptySummary(14),
    kots: [
      kot('kot-1', 10, true, 'served'),
      kot('kot-2', 4, true, 'completed'),
      kot('kot-3', 100, false, 'cancelled'),
    ],
  });
  order.summary.item_tax = 5;

  assert.equal(expectedParentNet(order), 14);
  assert.equal(validateParentSnapshot(order).ok, true);
});

test('the same coupon amount on the summary and the coupon line is counted once', () => {
  const order = parent({
    summary: {
      ...emptySummary(19),
      gross_total: 21,
      coupon_total: 2,
    },
    coupon_lines: [{ code: 'SAVE2', discount: 2, discount_tax: null, discount_type: 'fixed_cart' }],
  });

  assert.equal(expectedParentNet(order), 19);
});

test('different coupon copies are a conflict and are not added together', () => {
  const order = parent({
    summary: { ...emptySummary(19), gross_total: 21, coupon_total: 2 },
    coupon_lines: [{ code: 'SAVE5', discount: 5, discount_tax: null, discount_type: 'fixed_cart' }],
  });

  const check = validateParentSnapshot(order);

  assert.equal(check.ok, false);
  assert.equal(check.field, 'summary.coupon_total');
  assert.equal(order.summary.net_total, 19);
});

test('a no-charge parent net is the tip snapshot', () => {
  const order = parent({
    summary: { ...emptySummary(10), gross_total: 21, tip: 10 },
    merchant_discount: { type: null, amount: null, value: null, reason: 'Staff', is_nc: true },
    tip: 10,
  });

  assert.equal(expectedParentNet(order), 10);
  assert.equal(validateParentSnapshot(order).ok, true);
});

test('an open table without a net total is left unchecked', () => {
  const order = parent({ summary: emptySummary(null), kots: [] });

  const check = validateParentSnapshot(order);

  assert.equal(check.ok, true);
  assert.equal(check.checked, false);
});

function emptySummary(net: number | null): FnbOrderDocument['summary'] {
  return {
    gross_total: null,
    item_tax: null,
    coupon_total: null,
    merchant_discount: null,
    service_charge: null,
    tip: null,
    round_off: null,
    net_total: net,
  };
}

function parent(overrides: Partial<FnbOrderDocument> & { summary: FnbOrderDocument['summary'] }): FnbOrderDocument {
  return {
    schema_version: 1,
    order_vertical: 'fnb',
    order_type: 'dine_in',
    created_via: 'pinaka_pos',
    client_order_id: null,
    order_datetime: null,
    table_id: 'table-4',
    table_name: null,
    zone_id: 'zone-1',
    zone_name: null,
    guest_count: 4,
    captain_id: null,
    reservation_id: null,
    customer_name: null,
    customer_note: null,
    currency: 'USD',
    coupon_lines: [],
    merchant_discount: null,
    service_charge: null,
    tip: null,
    round_off: null,
    kots: [],
    original_payload: {},
    revisions: [],
    ...overrides,
  };
}

function kot(id: string, total: number, include: boolean, status: FnbKot['status']): FnbKot {
  return {
    kot_id: id,
    kot_number: 1,
    kot_label: 'KOT#0001',
    revision: 1,
    status,
    include_in_totals: include,
    kot_total: total,
    kot_created_time: null,
    note: null,
    line_items: [],
    status_history: [],
  };
}

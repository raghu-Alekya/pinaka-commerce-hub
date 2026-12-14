import assert from 'node:assert/strict';
import test from 'node:test';
import type { FnbKot, FnbLineItem, FnbOrderDocument } from './fnb-order.document';
import { calculateFnbParentBill, expectedParentNet, validateParentSnapshot } from './fnb-parent.calculate';
import type { FnbTaxConfiguration } from './fnb-pricing';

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

test('a priced ticket becomes the parent bill without adding the ticket tax a second time', () => {
  const line = pricedLine(200, 20, 5, 10);
  const order = parent({
    summary: emptySummary(null),
    kots: [ticket('kot-1', true, 'preparing', [line], 10, 230)],
  });

  const bill = calculateFnbParentBill({ document: order, configuration: taxSettings('nearest-cent') });

  assert.equal(bill.grossTotal, 220);
  assert.equal(bill.itemTax, 10);
  assert.equal(bill.netTotal, 230);
  assert.equal(line.total_tax, 10);
});

test('coupon, merchant discount, service charge, tip, and round-off follow the saved tickets', () => {
  const first = pricedLine(100, 20, 5, 5);
  const second = pricedLine(50, 0, 5, 2.5);
  const cancelled = pricedLine(80, 0, 5, 4);
  const order = parent({
    summary: emptySummary(null),
    coupon_lines: [{ code: 'SAVE10', value: 10, discount: null, discount_tax: null, discount_type: 'percent' }],
    merchant_discount: { type: 'fixed', amount: null, value: 10, reason: 'manager', is_nc: false },
    service_charge: { percentage: 5, amount: null },
    tip: 20,
    kots: [
      ticket('kot-1', true, 'served', [first], 5, 125),
      ticket('kot-2', true, 'completed', [second], 2.5, 52.5),
      ticket('kot-3', false, 'cancelled', [cancelled], 4, 84),
    ],
  });

  const nearest = calculateFnbParentBill({ document: order, configuration: taxSettings('nearest-cent') });
  assert.equal(nearest.grossTotal, 170);
  assert.equal(nearest.couponTotal, 17);
  assert.equal(nearest.itemTax, 6.75);
  assert.equal(nearest.merchantDiscount, 10);
  assert.equal(nearest.serviceCharge, 8.5);
  assert.equal(nearest.tip, 20);
  assert.equal(nearest.roundOff, 0);
  assert.equal(nearest.netTotal, 178.25);
  assert.equal(first.total_tax, 5);
  assert.equal(second.total_tax, 2.5);

  const dollars = calculateFnbParentBill({ document: order, configuration: taxSettings('nearest-dollar') });
  assert.equal(dollars.netTotal, 178);
  assert.equal(dollars.roundOff, -0.25);
});

test('a complimentary check charges the tip only and takeaway drops the service charge', () => {
  const order = parent({
    summary: emptySummary(null),
    merchant_discount: { type: 'fixed', amount: 10, value: 10, reason: 'nc', is_nc: true },
    service_charge: { percentage: 5, amount: 99 },
    tip: 20,
    kots: [ticket('kot-1', true, 'served', [pricedLine(100, 20, 5, 5)], 5, 125)],
  });

  const complimentary = calculateFnbParentBill({ document: order, configuration: taxSettings('nearest-cent') });
  assert.equal(complimentary.grossTotal, 120);
  assert.equal(complimentary.serviceCharge, 0);
  assert.equal(complimentary.roundOff, 0);
  assert.equal(complimentary.netTotal, 20);

  order.order_type = 'takeaway';
  order.merchant_discount = { type: 'fixed', amount: null, value: 0, reason: null, is_nc: false };
  const takeaway = calculateFnbParentBill({ document: order, configuration: taxSettings('nearest-cent') });
  assert.equal(takeaway.serviceCharge, 0);
  assert.equal(takeaway.netTotal, 145);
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

function taxSettings(rounding: FnbTaxConfiguration['rounding']): FnbTaxConfiguration {
  return {
    taxEnabled: true,
    defaultTaxRate: 0,
    decimalPlaces: 2,
    taxCalculation: 'item-price',
    rounding,
    currency: 'USD',
    taxClasses: [],
  };
}

function pricedLine(subtotal: number, modifier: number, rate: number, tax: number): FnbLineItem {
  return {
    item_id: null,
    product_id: '11111111-1111-1111-1111-111111111111',
    variation_id: null,
    name: 'Dosa',
    is_veg: true,
    quantity: 1,
    product_price: subtotal,
    subtotal,
    total: subtotal,
    subtotal_tax: tax,
    total_tax: tax,
    tax_class: 'standard',
    tax_rate: rate,
    meta_data: modifier > 0 ? [{ key: '_extra_modifier_amount', value: modifier }] : [],
  };
}

function ticket(
  id: string,
  include: boolean,
  status: FnbKot['status'],
  lines: FnbLineItem[],
  tax: number,
  total: number,
): FnbKot {
  return {
    ...kot(id, total, include, status),
    kot_subtotal: lines.reduce((sum, line) => sum + (line.subtotal ?? 0), 0),
    kot_tax_total: tax,
    line_items: lines,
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

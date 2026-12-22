import assert from 'node:assert/strict';
import test from 'node:test';
import type { FnbKot, FnbLineItem } from './fnb-order.document';
import { expectedKotTotal, validateKotSnapshot } from './fnb-kot.calculate';

test('a KOT total matches tax-exclusive lines plus tax and the modifier once', () => {
  const kot = ticket({
    kot_total: 22,
    line_items: [line({ total: 20, total_tax: 1, modifier: 1 })],
  });

  const check = validateKotSnapshot(kot);

  assert.equal(check.ok, true);
  assert.equal(check.checked, true);
  assert.equal(check.expected, 22);
  assert.equal(kot.kot_total, 22);
});

test('two lines are summed inside the KOT and not changed', () => {
  const kot = ticket({
    kot_total: 14.5,
    line_items: [
      line({ total: 10, total_tax: 0.5 }),
      line({ total: 4, total_tax: 0 }),
    ],
  });

  assert.equal(expectedKotTotal(kot), 14.5);
  assert.equal(validateKotSnapshot(kot).ok, true);
});

test('a mismatched KOT total is reported and the POS value stays in place', () => {
  const kot = ticket({
    kot_total: 99,
    line_items: [line({ total: 20, total_tax: 1 })],
  });

  const check = validateKotSnapshot(kot);

  assert.equal(check.ok, false);
  assert.equal(check.expected, 21);
  assert.equal(check.actual, 99);
  assert.equal(kot.kot_total, 99);
  assert.equal(kot.line_items[0].total, 20);
});

test('addon prices are not added again when the modifier amount is already recorded', () => {
  const kot = ticket({
    kot_total: 22,
    line_items: [line({ total: 20, total_tax: 1, modifier: 1, addonTotal: 1 })],
  });

  assert.equal(expectedKotTotal(kot), 22);
});

test('an incomplete KOT snapshot is left unchecked', () => {
  const missingTotal = ticket({
    kot_total: null,
    line_items: [line({ total: 20, total_tax: 1 })],
  });
  const missingLineAmount = ticket({
    kot_total: 20,
    line_items: [line({ total: null, subtotal: null, total_tax: 0 })],
  });

  assert.equal(validateKotSnapshot(missingTotal).checked, false);
  assert.equal(validateKotSnapshot(missingTotal).ok, true);
  assert.equal(validateKotSnapshot(missingLineAmount).checked, false);
  assert.equal(missingLineAmount.kot_total, 20);
});

function ticket(input: { kot_total: number | null; line_items: FnbLineItem[] }): FnbKot {
  return {
    kot_id: 'kot-1',
    kot_number: 1,
    kot_label: 'KOT#0001',
    revision: 1,
    status: 'pending',
    include_in_totals: true,
    kot_total: input.kot_total,
    kot_created_time: null,
    note: null,
    line_items: input.line_items,
    status_history: [],
  };
}

function line(input: {
  total: number | null;
  subtotal?: number | null;
  total_tax: number | null;
  modifier?: number;
  addonTotal?: number;
}): FnbLineItem {
  const meta = [];
  if (input.modifier !== undefined) meta.push({ key: '_extra_modifier_amount', value: input.modifier });
  if (input.addonTotal !== undefined) {
    meta.push({ key: '_addons', value: [{ name: 'Extra ghee', total: input.addonTotal }] });
  }
  return {
    item_id: 'item-1',
    product_id: '101',
    variation_id: null,
    name: 'Masala Dosa',
    is_veg: false,
    quantity: 1,
    product_price: input.total,
    subtotal: input.subtotal === undefined ? input.total : input.subtotal,
    total: input.total,
    subtotal_tax: null,
    total_tax: input.total_tax,
    tax_class: null,
    meta_data: meta,
  };
}

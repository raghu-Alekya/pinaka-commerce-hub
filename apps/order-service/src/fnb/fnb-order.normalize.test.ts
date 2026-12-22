import assert from 'node:assert/strict';
import test from 'node:test';
import { assertKotEditable, FnbValidationError, includeKotInTotals } from './fnb-order.document';
import { normalizeFnbCreateOrder, normalizeFnbKot } from './fnb-order.normalize';

const at = '2026-12-08T08:40:00.000Z';

test('a dine-in parent can be opened with a table and no KOT', () => {
  const body = {
    order_type: 'dine_in',
    table_id: 'table-4',
    zone_id: 'zone-1',
    guest_count: 4,
    captain_id: 'captain-7',
    summary: { net_total: 0 },
  };

  const document = normalizeFnbCreateOrder(body, at);

  assert.equal(document.order_vertical, 'fnb');
  assert.equal(document.order_type, 'dine_in');
  assert.equal(document.table_id, 'table-4');
  assert.equal(document.zone_id, 'zone-1');
  assert.equal(document.guest_count, 4);
  assert.deepEqual(document.kots, []);
  assert.equal(document.summary.net_total, 0);
  assert.equal(document.summary.gross_total, null);
  assert.deepEqual(document.original_payload, body);
  assert.deepEqual(document.revisions.map((entry) => entry.action), ['create_parent']);
});

test('a parent and its initial KOT keep the POS amounts and WooCommerce meta_data', () => {
  const document = normalizeFnbCreateOrder({
    client_order_id: 'pos-chk-1001',
    table_id: 'table-4',
    zone_id: 'zone-1',
    coupon_lines: [{ code: 'SAVE2', discount: '2.00', discount_type: 'fixed_cart' }],
    merchant_discount: { type: 'fixed', amount: -5, reason: 'Manager', is_nc: 'no' },
    service_charge: { percentage: 5, amount: '1.05' },
    tip: '10.00',
    round_off: -0.05,
    summary: { gross_total: 21, item_tax: 1, net_total: 99 },
    kots: [{
      kot_id: 'kot-1',
      status: 'yet-to-prepare',
      kot_total: '22.00',
      line_items: [{
        item_id: 'item-1',
        product_id: 101,
        product_name: 'Masala Dosa',
        quantity: 2,
        product_price: '10.00',
        subtotal: '15.00',
        total: '15.00',
        total_tax: '1.00',
        meta_data: [
          { key: '_addons', value: [{ name: 'Extra ghee', price: 1, quantity: 1, total: 1, modifier_id: 55 }] },
          { key: '_extra_modifier_amount', value: 1 },
          { key: '_modifier_notes', value: '' },
        ],
      }],
    }],
  }, at);

  const kot = document.kots[0];
  const line = kot.line_items[0];
  assert.equal(kot.status, 'pending');
  assert.equal(kot.kot_number, 1);
  assert.equal(kot.kot_label, 'KOT#0001');
  assert.equal(kot.revision, 1);
  assert.equal(kot.include_in_totals, true);
  assert.equal(kot.kot_total, 22);
  assert.equal(line.product_id, '101');
  assert.equal(line.name, 'Masala Dosa');
  assert.equal(line.quantity, 2);
  assert.equal(line.product_price, 10);
  assert.equal(line.subtotal, 15);
  assert.equal(line.total, 15);
  assert.equal(line.total_tax, 1);
  assert.deepEqual(line.meta_data[0].value, [{ name: 'Extra ghee', price: 1, quantity: 1, total: 1, modifier_id: 55 }]);
  assert.equal(document.coupon_lines[0].discount, 2);
  assert.equal(document.merchant_discount?.amount, -5);
  assert.equal(document.service_charge?.amount, 1.05);
  assert.equal(document.tip, 10);
  assert.equal(document.summary.net_total, 99);
  assert.equal(document.summary.gross_total, 21);
});

test('multiple initial KOTs keep independent totals and numbers', () => {
  const document = normalizeFnbCreateOrder({
    table_id: 'table-4',
    zone_id: 'zone-1',
    kots: [
      { kot_id: 'kot-1', kot_total: 10, line_items: [item('101')] },
      { kot_id: 'kot-2', kot_total: 4, line_items: [item('202')] },
    ],
  }, at);

  assert.deepEqual(document.kots.map((kot) => [kot.kot_number, kot.kot_label, kot.kot_total]), [
    [1, 'KOT#0001', 10],
    [2, 'KOT#0002', 4],
  ]);
});

test('the original POS payload is not affected by later document edits', () => {
  const body = {
    table_id: 'table-4',
    zone_id: 'zone-1',
    kots: [{ kot_id: 'kot-1', kot_total: 10, line_items: [item('101')] }],
  };
  const document = normalizeFnbCreateOrder(body, at);
  document.kots[0].line_items[0].total = 999;
  document.summary.net_total = 999;

  assert.equal((body.kots[0] as { kot_total: number }).kot_total, 10);
  assert.equal((document.original_payload.kots as Array<{ kot_total: number }>)[0].kot_total, 10);
});

test('takeaway does not require a table', () => {
  const document = normalizeFnbCreateOrder({ order_type: 'takeaway', guest_count: 1 }, at);
  assert.equal(document.order_type, 'takeaway');
  assert.equal(document.table_id, null);
  assert.equal(document.zone_id, null);
});

test('created_via takeaway selects the takeaway parent when order_type is omitted', () => {
  const document = normalizeFnbCreateOrder({ created_via: 'takeaway' }, at);
  assert.equal(document.order_type, 'takeaway');
  assert.equal(document.created_via, 'takeaway');
});

test('flag_type parent_takeaway_order selects takeaway when order_type and created_via are omitted', () => {
  const document = normalizeFnbCreateOrder({ flag_type: 'parent_takeaway_order' }, at);
  assert.equal(document.order_type, 'takeaway');
  assert.equal(document.table_id, null);
  assert.equal(document.zone_id, null);
});

test('dine-in requires table_id and zone_id', () => {
  assert.throws(
    () => normalizeFnbCreateOrder({ zone_id: 'zone-1' }, at),
    (error: unknown) => error instanceof FnbValidationError && error.field === 'table_id',
  );
  assert.throws(
    () => normalizeFnbCreateOrder({ table_id: 'table-4' }, at),
    (error: unknown) => error instanceof FnbValidationError && error.field === 'zone_id',
  );
});

test('a KOT without items or a product id is rejected', () => {
  assert.throws(
    () => normalizeFnbKot({ kot_id: 'kot-1', line_items: [] }, { kotNumber: 1, at }),
    (error: unknown) => error instanceof FnbValidationError && error.field === 'line_items',
  );
  assert.throws(
    () => normalizeFnbKot({ kot_id: 'kot-1', line_items: [{ name: 'Dosa', quantity: 1 }] }, { kotNumber: 1, at }),
    (error: unknown) => error instanceof FnbValidationError && error.field === 'line_items[0].product_id',
  );
});

test('duplicate kot ids in one request are rejected', () => {
  assert.throws(
    () => normalizeFnbCreateOrder({
      table_id: 'table-4',
      zone_id: 'zone-1',
      kots: [
        { kot_id: 'kot-1', line_items: [item('101')] },
        { kot_id: 'KOT-1', line_items: [item('202')] },
      ],
    }, at),
    (error: unknown) => error instanceof FnbValidationError && error.field === 'kot_id',
  );
});

test('a new KOT cannot start completed or cancelled', () => {
  for (const status of ['completed', 'cancelled']) {
    assert.throws(
      () => normalizeFnbKot({ kot_id: 'kot-1', status, line_items: [item('101')] }, { kotNumber: 1, at }),
      (error: unknown) => error instanceof FnbValidationError && error.field === 'status',
    );
  }
});

test('served, completed, and cancelled are distinct and cannot be edited', () => {
  assert.equal(includeKotInTotals('served'), true);
  assert.equal(includeKotInTotals('completed'), true);
  assert.equal(includeKotInTotals('cancelled'), false);
  for (const status of ['pending', 'preparing', 'ready'] as const) {
    assert.doesNotThrow(() => assertKotEditable(status));
  }
  for (const status of ['served', 'completed', 'cancelled'] as const) {
    assert.throws(
      () => assertKotEditable(status),
      (error: unknown) => error instanceof FnbValidationError && error.message.includes(status),
    );
  }
});

function item(productId: string) {
  return { product_id: productId, name: 'Item', quantity: 1, product_price: 10, subtotal: 10, total: 10 };
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { FnbValidationError, type FnbOrderDocument } from './fnb-order.document';
import {
  assertFnbCouponApplicable,
  fnbParentCancelBlocker,
  fnbParentCompleteBlocker,
  readMerchantDiscountInput,
  readServiceChargePercentage,
  type FnbStoredCoupon,
} from './fnb-adjust';
import { calculateFnbParentBill } from './fnb-parent.calculate';
import type { FnbTaxConfiguration } from './fnb-pricing';

test('a percent string is a percentage discount and a plain amount is fixed', () => {
  const percent = readMerchantDiscountInput({ amount: '10%', isNc: 'no', reason: 'manager' });
  assert.equal(percent.type, 'percentage');
  assert.equal(percent.value, 10);
  assert.equal(percent.is_nc, false);

  const fixed = readMerchantDiscountInput({ amount: '15.50', isNc: 'no' });
  assert.equal(fixed.type, 'fixed');
  assert.equal(fixed.value, 15.5);
});

test('a complimentary discount requires a reason and ignores the amount', () => {
  const discount = readMerchantDiscountInput({ amount: '10', isNc: 'yes', reason: 'guest' });
  assert.equal(discount.is_nc, true);
  assert.equal(discount.value, null);
  assert.equal(discount.reason, 'guest');
  assert.throws(
    () => readMerchantDiscountInput({ isNc: 'yes' }),
    (error: unknown) => error instanceof FnbValidationError && error.message.includes('reason'),
  );
});

test('service charge is accepted from 1 through 5', () => {
  assert.equal(readServiceChargePercentage(1), 1);
  assert.equal(readServiceChargePercentage('5'), 5);
  assert.throws(
    () => readServiceChargePercentage(0),
    (error: unknown) => error instanceof FnbValidationError,
  );
  assert.throws(
    () => readServiceChargePercentage(6),
    (error: unknown) => error instanceof FnbValidationError,
  );
});

test('an expired, too-small, or sale-item coupon is rejected', () => {
  const coupon = storedCoupon({ amount: 10, discountType: 'percent' });
  assert.throws(
    () => assertFnbCouponApplicable({
      coupon: { ...coupon, dateExpires: new Date('2020-01-01T00:00:00.000Z') },
      gross: 100,
      now: new Date('2026-12-10T00:00:00.000Z'),
      hasSaleItem: false,
      matchesProduct: true,
    }),
    (error: unknown) => error instanceof FnbValidationError && /expired/i.test(error.message),
  );
  assert.throws(
    () => assertFnbCouponApplicable({
      coupon: { ...coupon, minimumAmount: 200 },
      gross: 100,
      now: new Date('2026-12-10T00:00:00.000Z'),
      hasSaleItem: false,
      matchesProduct: true,
    }),
    (error: unknown) => error instanceof FnbValidationError && /minimum order amount/i.test(error.message),
  );
  assert.throws(
    () => assertFnbCouponApplicable({
      coupon: { ...coupon, excludeSaleItems: true },
      gross: 100,
      now: new Date('2026-12-10T00:00:00.000Z'),
      hasSaleItem: true,
      matchesProduct: true,
    }),
    (error: unknown) => error instanceof FnbValidationError && /sale items/i.test(error.message),
  );
});

test('a parent completes only when every ticket is completed or cancelled', () => {
  const order = document();
  order.kots[0].status = 'served';
  assert.equal(fnbParentCompleteBlocker(order), 'Cannot complete parent order. All KOT Orders not completed');
  order.kots[0].status = 'completed';
  assert.equal(fnbParentCompleteBlocker(order), null);
  order.kots.push({ ...order.kots[0], kot_id: 'kot-2', status: 'cancelled' });
  assert.equal(fnbParentCompleteBlocker(order), null);
});

test('a dine-in check cancels only when every ticket is already cancelled', () => {
  const order = document();
  order.kots[0].status = 'preparing';
  assert.equal(fnbParentCancelBlocker(order), 'This Order contains KOT child orders and cannot be canceled.');
  order.kots[0].status = 'cancelled';
  assert.equal(fnbParentCancelBlocker(order), null);
});

test('a fixed product coupon multiplies the stored amount by the matching quantity', () => {
  const order = document();
  order.coupon_lines = [{
    code: 'SIDE5',
    value: 5,
    product_ids: ['11111111-1111-1111-1111-111111111111'],
    discount: null,
    discount_tax: null,
    discount_type: 'fixed_product',
  }];
  order.kots[0].line_items[0].quantity = 3;

  const bill = calculateFnbParentBill({ document: order, configuration: taxSettings() });

  assert.equal(bill.grossTotal, 120);
  assert.equal(bill.couponTotal, 15);
});

function storedCoupon(overrides: Partial<FnbStoredCoupon>): FnbStoredCoupon {
  return {
    code: 'SAVE10',
    discountType: 'percent',
    amount: 10,
    productIds: [],
    dateExpires: null,
    minimumAmount: 0,
    maximumAmount: 0,
    usageLimit: null,
    usageCount: 0,
    excludeSaleItems: false,
    ...overrides,
  };
}

function taxSettings(): FnbTaxConfiguration {
  return {
    taxEnabled: true,
    defaultTaxRate: 0,
    decimalPlaces: 2,
    taxCalculation: 'item-price',
    rounding: 'nearest-cent',
    currency: 'USD',
    taxClasses: [],
  };
}

function document(): FnbOrderDocument {
  return {
    schema_version: 1,
    order_vertical: 'fnb',
    order_type: 'dine_in',
    created_via: 'pinaka_pos',
    client_order_id: null,
    order_datetime: null,
    table_id: 'table-1',
    table_name: null,
    zone_id: 'zone-1',
    zone_name: null,
    guest_count: 2,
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
    summary: {
      gross_total: null,
      item_tax: null,
      coupon_total: null,
      merchant_discount: null,
      service_charge: null,
      tip: null,
      round_off: null,
      net_total: null,
    },
    kots: [{
      kot_id: 'kot-1',
      kot_number: 1,
      kot_label: 'KOT#0001',
      revision: 1,
      status: 'served',
      include_in_totals: true,
      kot_total: 125,
      kot_created_time: null,
      note: null,
      status_history: [],
      line_items: [{
        item_id: null,
        product_id: '11111111-1111-1111-1111-111111111111',
        variation_id: null,
        name: 'Dosa',
        is_veg: true,
        quantity: 1,
        product_price: 100,
        subtotal: 100,
        total: 100,
        subtotal_tax: 5,
        total_tax: 5,
        tax_class: 'standard',
        tax_rate: 5,
        meta_data: [{ key: '_extra_modifier_amount', value: 20 }],
      }],
    }],
    original_payload: {},
    revisions: [],
  };
}

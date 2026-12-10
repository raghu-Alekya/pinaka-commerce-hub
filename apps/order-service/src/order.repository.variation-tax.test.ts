import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderRepository } from './order.repository';
import { cashChangeReturned } from './calculations/order-change';

const parentId = '420a1674-6582-4841-b9a6-5250ff55548b';
const variationId = '72635d85-08f1-4878-9186-705ae98e0693';
const storeId = '4f5d0b8a-6a55-4a1e-9a1a-0a0a0a0a0a0a';

const taxSetting = {
  taxEnabled: true,
  defaultTaxRate: 9.1,
  decimalPlaces: 2,
  taxClasses: [
    { name: 'standard', rate: 8 },
    { name: 'zero', rate: 0 },
  ],
};

function repositoryFor(product: Record<string, unknown>) {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  (repository as unknown as { dataSource: { query: (sql: string) => Promise<unknown[]> } }).dataSource = {
    query: async (sql: string) => {
      if (sql.includes('store_product_items')) return [{ id: product.id, product }];
      if (sql.includes('currency_taxes')) return [{ configuration_value: taxSetting }];
      return [];
    },
  };
  return repository;
}

async function enrich(product: Record<string, unknown>, line: Record<string, unknown>) {
  const repository = repositoryFor(product);
  const sourcePayload = { line_items: [line], fee_lines: [], coupon_lines: [], tax_lines: [] };
  const orderData: { storeId: string; totalAmount?: number; taxAmount?: number } = { storeId };
  await (repository as unknown as {
    enrichWooCommerceCreateOrder: (order: typeof orderData, payload: typeof sourcePayload) => Promise<void>;
  }).enrichWooCommerceCreateOrder(orderData, sourcePayload);
  return { line: sourcePayload.line_items[0], payload: sourcePayload, orderData };
}

test('a normal taxable product keeps the parent tax class', async () => {
  const saved = await enrich({
    id: 'simple-taxable',
    name: 'Water',
    price: '10.00',
    tax_status: 'taxable',
    tax_class: 'standard',
  }, {
    product_id: 'simple-taxable',
    quantity: 1,
    subtotal: '10.00',
    total: '10.00',
    tax_status: 'taxable',
  });
  assert.equal(saved.line.total_tax, '0.80');
  assert.equal(saved.payload.total_tax, '0.80');
  assert.equal(saved.orderData.totalAmount, 10.8);
});

test('a normal non-taxable product stays untaxed', async () => {
  const saved = await enrich({
    id: 'simple-none',
    name: 'Stamp',
    price: '10.00',
    tax_status: 'none',
    tax_class: 'zero',
  }, {
    product_id: 'simple-none',
    quantity: 1,
    subtotal: '10.00',
    total: '10.00',
    tax_status: 'taxable',
    total_tax: '0.91',
    taxes: [{ total: '0.91', subtotal: '0.91' }],
  });
  assert.equal(saved.line.total_tax, '0.00');
  assert.deepEqual(saved.line.taxes, []);
  assert.equal(saved.payload.total_tax, '0.00');
  assert.equal(saved.orderData.totalAmount, 10);
});

test('a variation with its own taxable class ignores the non-taxable parent', async () => {
  const saved = await enrich({
    id: parentId,
    name: 'Pepsi Mini',
    price: '6.00',
    tax_status: 'none',
    tax_class: 'zero',
    variations: [{
      id: variationId,
      useParentTax: false,
      tax_status: 'taxable',
      tax_class: 'standard',
    }],
  }, {
    name: 'Pepsi Mini 12pk',
    product_id: parentId,
    variation_id: variationId,
    quantity: 1,
    subtotal: '10.00',
    total: '10.00',
    tax_status: 'none',
    tax_class: '',
  });
  assert.equal(saved.line.total_tax, '0.80');
  assert.equal(saved.line.tax_class, '');
  assert.equal(saved.orderData.totalAmount, 10.8);
});

test('a variation with its own non-taxable setting removes the POS tax', async () => {
  const saved = await enrich({
    id: parentId,
    name: 'Pepsi Mini',
    tax_status: 'taxable',
    tax_class: 'standard',
    variations: [{
      id: variationId,
      useParentTax: false,
      tax_status: 'none',
      tax_class: 'zero',
    }],
  }, {
    product_id: parentId,
    variation_id: variationId,
    quantity: 1,
    subtotal: '6.00',
    total: '6.00',
    tax_status: 'taxable',
    tax_class: 'standard',
    total_tax: '0.55',
    taxes: [{ total: '0.55', subtotal: '0.55' }],
  });
  assert.equal(saved.line.total_tax, '0.00');
  assert.deepEqual(saved.line.taxes, []);
  assert.equal(saved.orderData.totalAmount, 6);
});

test('a variation without its own settings uses the POS line tax class', async () => {
  const saved = await enrich({
    id: parentId,
    name: 'Pepsi Mini',
    tax_status: 'none',
    tax_class: 'zero',
    variations: [{ id: variationId, useParentTax: true }],
  }, {
    product_id: parentId,
    variation_id: variationId,
    quantity: 1,
    subtotal: '10.00',
    total: '10.00',
    tax_status: 'taxable',
    tax_class: 'standard',
  });
  assert.equal(saved.line.total_tax, '0.80');
  assert.equal(saved.orderData.totalAmount, 10.8);
});

test('a taxable variation with an empty tax class uses the store default rate', async () => {
  const saved = await enrich({
    id: parentId,
    name: 'Pepsi Mini',
    tax_status: 'none',
    tax_class: 'zero',
    variations: [{ id: variationId }],
  }, {
    product_id: parentId,
    variation_id: variationId,
    quantity: 1,
    subtotal: '6.00',
    total: '6.00',
    tax_status: 'taxable',
    tax_class: '',
    total_tax: '0.55',
  });
  assert.equal(saved.line.tax_class, '');
  assert.equal(saved.line.total_tax, '0.55');
  assert.equal(saved.payload.total, '6.55');
  assert.equal(saved.orderData.totalAmount, 6.55);
});

test('Pepsi Mini 12pk keeps the variation tax and does not record it as change', async () => {
  const saved = await enrich({
    id: parentId,
    name: 'Pepsi Mini',
    price: '6',
    tax_status: 'none',
    tax_class: 'zero',
    variations: [{
      id: variationId,
      regular_price: '6',
    }],
  }, {
    name: 'Pepsi Mini - Pepsi Mini 12pk',
    product_id: parentId,
    variation_id: variationId,
    quantity: 1,
    subtotal: '6.00',
    total: '6.00',
    tax_status: 'taxable',
    tax_class: '',
    total_tax: '0.55',
    subtotal_tax: '0.55',
    taxes: [{ total: '0.55', rate_id: 0, subtotal: '0.55' }],
  });
  assert.equal(saved.line.subtotal, '6.00');
  assert.equal(saved.line.total, '6.00');
  assert.equal(saved.line.total_tax, '0.55');
  assert.equal(saved.line.subtotal_tax, '0.55');
  assert.equal(saved.payload.total_tax, '0.55');
  assert.equal(saved.payload.total, '6.55');
  assert.equal(saved.orderData.totalAmount, 6.55);
  const change = cashChangeReturned({
    orderTotal: saved.orderData.totalAmount,
    payments: [{ method: 'Cash', amount: 6.55, status: 'completed' }],
    cashPaid: '6.00',
  });
  assert.equal(change.change, 0);
});

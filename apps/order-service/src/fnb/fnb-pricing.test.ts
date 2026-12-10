import assert from 'node:assert/strict';
import test from 'node:test';
import { FnbValidationError, type FnbKot } from './fnb-order.document';
import { validateKotSnapshot } from './fnb-kot.calculate';
import {
  buildPricedFnbKot,
  calculateFnbKotTax,
  normalizeFnbModifierRequests,
  readFnbPricingLine,
  readFnbTaxConfiguration,
  resolveFnbCatalogProduct,
  resolveFnbModifiers,
  type FnbCatalogModifierRow,
  type FnbCatalogProductRow,
  type FnbModifierRequest,
  type FnbTaxConfiguration,
  type FnbTaxLineInput,
} from './fnb-pricing';

const STORE_ID = '16e191c1-1cee-4fa0-beba-a7653dd75d28';
const PRODUCT_ID = '6f1c2a40-7b1e-4c1a-9c1e-0d4a2b6e8f10';
const VARIATION_ID = 'a1b2c3d4-e5f6-4789-a012-3456789abcde';
const MODIFIER_ID = 'c3d4e5f6-a7b8-4c9d-8e0f-123456789abc';
const NOW = new Date('2026-12-10T09:00:00.000Z');

test('a simple product uses the open sale price', () => {
  const selected = resolveFnbCatalogProduct({
    storeId: STORE_ID,
    productId: PRODUCT_ID,
    product: product(),
    now: NOW,
  });

  assert.deepEqual(selected, {
    productId: PRODUCT_ID,
    variationId: null,
    name: 'Masala Dosa',
    isVeg: true,
    unitPrice: '80.00',
    onSale: true,
    taxStatus: 'taxable',
    taxClass: 'standard',
    useParentTax: true,
  });
});

test('a closed sale window keeps the regular price', () => {
  const selected = resolveFnbCatalogProduct({
    storeId: STORE_ID,
    productId: PRODUCT_ID,
    product: product({
      payload: {
        regular_price: '100.00',
        sale_price: '80.00',
        date_on_sale_to: '2026-12-01',
        tax_class: 'standard',
        is_veg: true,
      },
    }),
    now: NOW,
  });

  assert.equal(selected.unitPrice, '100.00');
});

test('a regular price of zero is a valid unit price', () => {
  const selected = resolveFnbCatalogProduct({
    storeId: STORE_ID,
    productId: PRODUCT_ID,
    product: product({ regularPrice: '0.00', payload: { tax_class: 'standard' } }),
    now: NOW,
  });

  assert.equal(selected.unitPrice, '0.00');
  assert.equal(selected.isVeg, false);
});

test('an inactive product is rejected', () => {
  const error = rejectProduct({ product: product({ status: 'draft' }) });
  assert.equal(error.field, 'product_id');
  assert.equal(error.message, `Product '${PRODUCT_ID}' is inactive`);
});

test('a missing product is rejected', () => {
  const error = rejectProduct({ product: null });
  assert.equal(error.field, 'product_id');
  assert.match(error.message, /was not found/);
});

test('a product from another store is rejected as not found', () => {
  const error = rejectProduct({ storeId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(error.field, 'product_id');
  assert.match(error.message, /was not found/);
});

test('a deleted product is rejected as not found', () => {
  const error = rejectProduct({ product: product({ isDeleted: true }) });
  assert.match(error.message, /was not found/);
});

test('a WooCommerce integer product id is rejected', () => {
  const error = rejectProduct({ productId: '55', product: null });
  assert.equal(error.field, 'product_id');
  assert.equal(error.message, 'product_id must be a PCH UUID');
});

test('a variable product requires a variation id', () => {
  const error = rejectProduct({ product: product({ productType: 'variable' }) });
  assert.equal(error.field, 'variation_id');
  assert.equal(error.message, 'A variation id is required');
});

test('a simple product rejects a variation id', () => {
  const error = rejectProduct({ variationId: VARIATION_ID });
  assert.equal(error.field, 'variation_id');
  assert.equal(error.message, 'This product has no variations');
});

test('a variation uses its own price and ignores the parent price', () => {
  const selected = resolveFnbCatalogProduct({
    storeId: STORE_ID,
    productId: PRODUCT_ID,
    variationId: VARIATION_ID,
    product: variableProduct(),
    now: NOW,
  });

  assert.equal(selected.variationId, VARIATION_ID);
  assert.equal(selected.unitPrice, '120.00');
  assert.equal(selected.name, 'Masala Dosa - Large');
  assert.equal(selected.taxClass, 'standard');
  assert.equal(selected.useParentTax, true);
});

test('a variation with its own tax class does not inherit the parent class', () => {
  const selected = resolveFnbCatalogProduct({
    storeId: STORE_ID,
    productId: PRODUCT_ID,
    variationId: VARIATION_ID,
    product: variableProduct({
      useParentTax: false,
      tax_status: 'none',
      tax_class: 'zero',
    }),
    now: NOW,
  });

  assert.equal(selected.taxStatus, 'none');
  assert.equal(selected.taxClass, 'zero');
  assert.equal(selected.useParentTax, false);
});

test('a missing variation is rejected', () => {
  const error = rejectProduct({
    variationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    product: variableProduct(),
  });
  assert.equal(error.field, 'variation_id');
  assert.match(error.message, /was not found/);
});

test('an inactive variation is rejected', () => {
  const error = rejectProduct({
    variationId: VARIATION_ID,
    product: variableProduct({ status: 'inactive' }),
  });
  assert.equal(error.field, 'variation_id');
  assert.match(error.message, /inactive/);
});

test('a blank regular price is rejected', () => {
  const error = rejectProduct({
    product: product({ regularPrice: null, payload: { sale_price: '10.00' } }),
  });
  assert.equal(error.field, 'product_id');
  assert.equal(error.message, 'Product price is not configured');
});

test('a modifier uses the catalog price for its quantity', () => {
  const [modifier] = priceModifiers([{ modifierId: MODIFIER_ID, quantity: 2 }]);

  assert.equal(modifier.name, 'Cheese');
  assert.equal(modifier.unitPrice, '20.00');
  assert.equal(modifier.quantity, '2.00');
  assert.equal(modifier.lineAmount, '40.00');
});

test('a fractional modifier quantity extends the catalog price', () => {
  const [modifier] = priceModifiers([{ modifierId: MODIFIER_ID, quantity: '1.50' }]);
  assert.equal(modifier.lineAmount, '30.00');
});

test('a line with no modifiers is valid', () => {
  assert.deepEqual(normalizeFnbModifierRequests([]), []);
});

test('an unavailable modifier is rejected', () => {
  const error = rejectModifier(
    [{ modifierId: MODIFIER_ID, quantity: 1 }],
    [modifierRow({ jsonData: { name: 'Cheese', price: '20.00', is_available: false } })],
  );
  assert.equal(error.field, 'modifier_id');
  assert.match(error.message, /unavailable/);
});

test('a missing modifier is rejected', () => {
  const error = rejectModifier([{ modifierId: MODIFIER_ID, quantity: 1 }], []);
  assert.match(error.message, /was not found/);
});

test('a modifier from another store is rejected as not found', () => {
  const error = rejectModifier(
    [{ modifierId: MODIFIER_ID, quantity: 1 }],
    [modifierRow({ storeId: '11111111-1111-4111-8111-111111111111' })],
  );
  assert.match(error.message, /was not found/);
});

test('a deleted modifier is rejected as not found', () => {
  const error = rejectModifier([{ modifierId: MODIFIER_ID, quantity: 1 }], [modifierRow({ isDeleted: true })]);
  assert.match(error.message, /was not found/);
});

test('a modifier name is rejected when it is not a UUID', () => {
  const error = rejectModifier([{ modifierId: 'cheese', quantity: 1 }]);
  assert.equal(error.field, 'modifier_id');
  assert.equal(error.message, 'modifier_id must be a PCH UUID');
});

test('a zero modifier quantity is rejected', () => {
  const error = rejectModifier([{ modifierId: MODIFIER_ID, quantity: 0 }]);
  assert.equal(error.field, 'quantity');
});

test('item-price rounds each line before adding the tax', () => {
  const priced = calculateFnbKotTax({
    lines: [taxLine('10.05'), taxLine('10.05')],
    configuration: taxSettings('item-price'),
    modifiersTaxable: false,
  });

  assert.equal(priced.lines[0].tax, '0.50');
  assert.equal(priced.lines[1].tax, '0.50');
  assert.equal(priced.kotTaxTotal, '1.00');
  assert.equal(priced.kotTotal, '21.10');
});

test('subtotal rounds a tax rate once across the KOT', () => {
  const priced = calculateFnbKotTax({
    lines: [taxLine('10.05'), taxLine('10.05')],
    configuration: taxSettings('subtotal'),
    modifiersTaxable: false,
  });

  assert.equal(priced.lines[0].tax, '0.51');
  assert.equal(priced.lines[1].tax, '0.50');
  assert.equal(priced.kotTaxTotal, '1.01');
});

test('a blank tax calculation uses item-price', () => {
  const configuration = readFnbTaxConfiguration({
    taxClasses: [{ name: 'Standard', rate: 5 }],
  });

  assert.equal(configuration.taxCalculation, 'item-price');
  assert.equal(configuration.rounding, 'nearest-cent');
});

test('missing tax settings are rejected', () => {
  assert.throws(
    () => readFnbTaxConfiguration(null),
    (error: unknown) => error instanceof FnbValidationError && error.message === 'Store tax settings are not configured',
  );
});

test('an unknown tax calculation is rejected', () => {
  assert.throws(
    () => readFnbTaxConfiguration({ taxCalculation: 'weekly', taxClasses: [] }),
    (error: unknown) => error instanceof FnbValidationError && /Unknown tax calculation/.test(error.message),
  );
});

test('disabled tax stores zero', () => {
  const priced = calculateFnbKotTax({
    lines: [taxLine('100.00')],
    configuration: { ...taxSettings('item-price'), taxEnabled: false },
    modifiersTaxable: false,
  });

  assert.equal(priced.kotTaxTotal, '0.00');
  assert.equal(priced.kotTotal, '100.00');
});

test('a named tax class is used and an empty class uses the default rate', () => {
  const priced = calculateFnbKotTax({
    lines: [taxLine('100.00', 'standard'), taxLine('50.00', '')],
    configuration: taxSettings('item-price', 12),
    modifiersTaxable: false,
  });

  assert.equal(priced.lines[0].taxRate, 5);
  assert.equal(priced.lines[0].tax, '5.00');
  assert.equal(priced.lines[1].taxRate, 12);
  assert.equal(priced.lines[1].tax, '6.00');
});

test('a non-taxable line stores zero tax', () => {
  const priced = calculateFnbKotTax({
    lines: [taxLine('100.00', 'standard', 'none')],
    configuration: taxSettings('item-price'),
    modifiersTaxable: true,
  });

  assert.equal(priced.lines[0].tax, '0.00');
});

test('modifiers are taxed only when the parent check says so', () => {
  const line = taxLine('100.00', 'standard', 'taxable', '20.00');
  const excluded = calculateFnbKotTax({
    lines: [line],
    configuration: taxSettings('item-price'),
    modifiersTaxable: false,
  });
  const included = calculateFnbKotTax({
    lines: [line],
    configuration: taxSettings('item-price'),
    modifiersTaxable: true,
  });

  assert.equal(excluded.kotSubtotal, '120.00');
  assert.equal(excluded.kotTaxTotal, '5.00');
  assert.equal(excluded.kotTotal, '125.00');
  assert.equal(included.kotTaxTotal, '6.00');
  assert.equal(included.kotTotal, '126.00');
});

test('a priced line stores the catalog price, modifier, and tax once', () => {
  const priced = buildPricedFnbKot({
    modifiersTaxable: false,
    configuration: taxSettings('item-price'),
    pricedAt: '2026-12-10T09:00:00.000Z',
    lines: [{
      itemId: null,
      quantity: '2.00',
      product: {
        productId: PRODUCT_ID,
        variationId: null,
        name: 'Masala Dosa',
        isVeg: true,
        unitPrice: '100.00',
        onSale: false,
        taxStatus: 'taxable',
        taxClass: 'standard',
        useParentTax: true,
      },
      modifiers: [{
        modifierId: MODIFIER_ID,
        name: 'Cheese',
        unitPrice: '20.00',
        quantity: '1.00',
        lineAmount: '20.00',
      }],
    }],
  });

  assert.equal(priced.lineItems[0].name, 'Masala Dosa');
  assert.equal(priced.lineItems[0].product_price, 100);
  assert.equal(priced.lineItems[0].subtotal, 200);
  assert.equal(priced.lineItems[0].total, 200);
  assert.equal(priced.lineItems[0].total_tax, 10);
  assert.equal(priced.kotSubtotal, 220);
  assert.equal(priced.kotTaxTotal, 10);
  assert.equal(priced.kotTotal, 230);
  const extra = priced.lineItems[0].meta_data.find((entry) => entry.key === '_extra_modifier_amount');
  assert.equal(extra?.value, 20);
  const kot: FnbKot = {
    kot_id: 'kot-1',
    kot_number: 1,
    kot_label: 'KOT#0001',
    revision: 1,
    status: 'preparing',
    include_in_totals: true,
    kot_total: priced.kotTotal,
    kot_created_time: null,
    note: null,
    line_items: priced.lineItems,
    status_history: [],
  };
  assert.equal(validateKotSnapshot(kot).ok, true);
  assert.equal(validateKotSnapshot(kot).expected, 230);
});

test('a submitted line requires a product or variation id', () => {
  assert.throws(
    () => readFnbPricingLine({ quantity: 1 }, 0),
    (error: unknown) => error instanceof FnbValidationError && error.field === 'line_items[0].product_id',
  );
});

test('the same modifier cannot be selected twice', () => {
  const error = rejectModifier([
    { modifierId: MODIFIER_ID, quantity: 1 },
    { modifierId: MODIFIER_ID, quantity: 1 },
  ]);
  assert.match(error.message, /more than once/);
});

function taxLine(
  unitPrice: string,
  taxClass = 'standard',
  taxStatus = 'taxable',
  modifierAmount = '0.00',
): FnbTaxLineInput {
  return { unitPrice, quantity: '1.00', taxStatus, taxClass, modifierAmount };
}

function taxSettings(taxCalculation: FnbTaxConfiguration['taxCalculation'], defaultTaxRate = 5): FnbTaxConfiguration {
  return {
    taxEnabled: true,
    defaultTaxRate,
    decimalPlaces: 2,
    taxCalculation,
    rounding: 'nearest-cent',
    currency: 'INR',
    taxClasses: [{ name: 'Standard', rate: 5 }],
  };
}

function priceModifiers(requests: FnbModifierRequest[], rows = [modifierRow()]) {
  return resolveFnbModifiers({
    storeId: STORE_ID,
    requests: normalizeFnbModifierRequests(requests),
    rows,
  });
}

function rejectModifier(requests: FnbModifierRequest[], rows: FnbCatalogModifierRow[] = [modifierRow()]): FnbValidationError {
  try {
    priceModifiers(requests, rows);
  } catch (error) {
    assert.ok(error instanceof FnbValidationError);
    return error;
  }
  assert.fail('expected a validation error');
}

function modifierRow(overrides: Partial<FnbCatalogModifierRow> = {}): FnbCatalogModifierRow {
  return {
    id: MODIFIER_ID,
    storeId: STORE_ID,
    isDeleted: false,
    jsonData: { name: 'Cheese', price: '20.00', is_available: true },
    ...overrides,
  };
}

function rejectProduct(overrides: {
  storeId?: string;
  productId?: string;
  variationId?: string | null;
  product?: FnbCatalogProductRow | null;
}): FnbValidationError {
  try {
    resolveFnbCatalogProduct({
      storeId: overrides.storeId ?? STORE_ID,
      productId: overrides.productId ?? PRODUCT_ID,
      variationId: overrides.variationId,
      product: overrides.product === undefined ? product() : overrides.product,
      now: NOW,
    });
  } catch (error) {
    assert.ok(error instanceof FnbValidationError);
    return error;
  }
  assert.fail('expected a validation error');
}

function product(overrides: Partial<FnbCatalogProductRow> = {}): FnbCatalogProductRow {
  return {
    id: PRODUCT_ID,
    storeId: STORE_ID,
    name: 'Masala Dosa',
    productType: 'simple',
    status: 'active',
    regularPrice: '100.00',
    salePrice: '80.00',
    isDeleted: false,
    payload: {
      regular_price: '100.00',
      sale_price: '80.00',
      date_on_sale_from: '2026-12-01',
      date_on_sale_to: '2026-12-31',
      tax_status: 'taxable',
      tax_class: 'standard',
      is_veg: true,
    },
    ...overrides,
  };
}

function variableProduct(variationOverrides: Record<string, unknown> = {}): FnbCatalogProductRow {
  return product({
    productType: 'variable',
    regularPrice: '100.00',
    salePrice: null,
    payload: {
      tax_status: 'taxable',
      tax_class: 'standard',
      is_veg: true,
      variations: [
        {
          id: VARIATION_ID,
          regular_price: '120.00',
          status: 'active',
          useParentTax: true,
          attributes: [{ option: 'Large' }],
          ...variationOverrides,
        },
      ],
    },
  });
}

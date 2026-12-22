import { FnbValidationError, type FnbLineItem } from './fnb-order.document';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;

export interface FnbCatalogProductRow {
  id: string;
  storeId: string;
  name: string;
  productType: string;
  status: string;
  regularPrice: string | null;
  salePrice: string | null;
  isDeleted: boolean;
  payload: Record<string, unknown>;
}

export interface FnbCatalogSelection {
  productId: string;
  variationId: string | null;
  name: string;
  isVeg: boolean;
  unitPrice: string;
  /** True when the unit price is the active sale price. */
  onSale: boolean;
  taxStatus: string;
  taxClass: string;
  useParentTax: boolean;
}

export interface ResolveFnbCatalogProductInput {
  storeId: string;
  productId: string;
  variationId?: string | null;
  product: FnbCatalogProductRow | null;
  now?: Date;
}

export interface FnbModifierRequest {
  modifierId?: string | null;
  quantity?: unknown;
}

export interface FnbCatalogModifierRow {
  id: string;
  storeId: string;
  isDeleted: boolean;
  jsonData: Record<string, unknown>;
}

export interface FnbNormalizedModifierRequest {
  modifierId: string;
  quantity: string;
}

export interface FnbCatalogModifier {
  modifierId: string;
  name: string;
  unitPrice: string;
  quantity: string;
  lineAmount: string;
}

export const FNB_TAX_CALCULATIONS = ['item-price', 'subtotal', 'total'] as const;
export type FnbTaxCalculation = (typeof FNB_TAX_CALCULATIONS)[number];
export const FNB_ROUNDING_MODES = ['nearest-cent', 'nearest-dollar', 'down', 'up'] as const;
export type FnbRoundingMode = (typeof FNB_ROUNDING_MODES)[number];

export interface FnbTaxClassRate {
  name: string;
  rate: number;
}

export interface FnbTaxConfiguration {
  taxEnabled: boolean;
  defaultTaxRate: number;
  decimalPlaces: number;
  taxCalculation: FnbTaxCalculation;
  rounding: FnbRoundingMode;
  currency: string;
  taxClasses: FnbTaxClassRate[];
}

export interface FnbTaxLineInput {
  unitPrice: string;
  quantity: string;
  taxStatus: string;
  taxClass: string;
  modifierAmount: string;
}

export interface FnbTaxedLine {
  subtotal: string;
  modifierAmount: string;
  taxableAmount: string;
  taxClass: string;
  taxRate: number;
  tax: string;
}

export interface FnbKotTaxResult {
  lines: FnbTaxedLine[];
  kotSubtotal: string;
  kotTaxTotal: string;
  kotTotal: string;
}

/**
 * Resolves one catalog product or variation from a row already loaded for this store.
 * The unit price is tax-exclusive. Tax is not calculated here.
 */
export function resolveFnbCatalogProduct(input: ResolveFnbCatalogProductInput): FnbCatalogSelection {
  const productId = requireUuid(input.productId, 'product_id', 'product_id must be a PCH UUID');
  const variationId = optionalUuid(input.variationId);
  const product = input.product;
  if (!product || product.isDeleted || product.storeId.toLowerCase() !== input.storeId.toLowerCase() || product.id.toLowerCase() !== productId) {
    throw new FnbValidationError('product_id', `Product '${input.productId}' was not found`);
  }
  if (!isActiveStatus(product.status)) {
    throw new FnbValidationError('product_id', `Product '${productId}' is inactive`);
  }

  const payload = record(product.payload) ?? {};
  const variation = resolveVariation(product, variationId);
  const priceSource = variation ?? payload;
  const priced = activeUnitPrice(
    priceSource,
    variation ? null : product.regularPrice,
    variation ? null : product.salePrice,
    input.now ?? new Date(),
  );
  const parentTaxStatus = taxStatus(payload.tax_status);
  const parentTaxClass = text(payload.tax_class);
  const ownTax = variation?.useParentTax === false;

  return {
    productId,
    variationId: variation ? text(variation.id).toLowerCase() : null,
    name: variation ? variationName(product.name, variation) : product.name,
    isVeg: payload.is_veg === true,
    unitPrice: priced.price,
    onSale: priced.onSale,
    taxStatus: ownTax ? taxStatus(variation?.tax_status ?? payload.tax_status) : parentTaxStatus,
    taxClass: ownTax ? text(variation?.tax_class ?? payload.tax_class) : parentTaxClass,
    useParentTax: !ownTax,
  };
}

function resolveVariation(product: FnbCatalogProductRow, variationId: string | null): Record<string, unknown> | null {
  const variable = product.productType.trim().toLowerCase() === 'variable';
  if (!variationId) {
    if (variable) throw new FnbValidationError('variation_id', 'A variation id is required');
    return null;
  }
  if (!variable) throw new FnbValidationError('variation_id', 'This product has no variations');

  const variations = Array.isArray(product.payload.variations) ? product.payload.variations : [];
  const variation = variations.find((entry) => {
    const row = record(entry);
    return row !== null && text(row.id).toLowerCase() === variationId;
  });
  if (!variation || typeof variation !== 'object') {
    throw new FnbValidationError('variation_id', `Variation '${variationId}' was not found`);
  }
  const selected = variation as Record<string, unknown>;
  if (text(selected.status).toLowerCase() === 'inactive') {
    throw new FnbValidationError('variation_id', `Variation '${variationId}' is inactive`);
  }
  return selected;
}

function activeUnitPrice(
  source: Record<string, unknown>,
  columnRegular: string | null,
  columnSale: string | null,
  now: Date,
): { price: string; onSale: boolean } {
  const regular = decimalString(source.regular_price) ?? decimalString(columnRegular);
  if (regular === null) throw new FnbValidationError('product_id', 'Product price is not configured');
  const sale = decimalString(source.sale_price) ?? decimalString(columnSale);
  if (sale === null || !(Number(sale) < Number(regular))) return { price: regular, onSale: false };
  const moment = now.getTime();
  const from = saleBound(source, true);
  const to = saleBound(source, false);
  if (from && !(Date.parse(from) <= moment)) return { price: regular, onSale: false };
  if (to && !(Date.parse(to) >= moment)) return { price: regular, onSale: false };
  return { price: sale, onSale: true };
}

function saleBound(source: Record<string, unknown>, start: boolean): string | null {
  const keys = start
    ? ['date_on_sale_from_gmt', 'date_on_sale_from']
    : ['date_on_sale_to_gmt', 'date_on_sale_to'];
  for (const key of keys) {
    const value = text(source[key]);
    if (value) return value;
  }
  return null;
}

function decimalString(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    const cents = Math.round(value * 100);
    if (Math.abs(value * 100 - cents) > 1e-6) return null;
    return (cents / 100).toFixed(2);
  }
  if (typeof value !== 'string') return null;
  const textValue = value.trim();
  return DECIMAL_PATTERN.test(textValue) ? textValue : null;
}

/**
 * Checks modifier ids and quantities before the catalog is read.
 * An empty selection is valid. The same modifier cannot be selected twice.
 */
export function normalizeFnbModifierRequests(modifiers: FnbModifierRequest[]): FnbNormalizedModifierRequest[] {
  const seen = new Set<string>();
  return modifiers.map((modifier) => {
    const modifierId = requireUuid(text(modifier.modifierId), 'modifier_id', 'modifier_id must be a PCH UUID');
    if (seen.has(modifierId)) {
      throw new FnbValidationError('modifier_id', `Modifier '${modifierId}' is selected more than once`);
    }
    seen.add(modifierId);
    const quantity = quantityString(modifier.quantity);
    if (quantity === null) throw new FnbValidationError('quantity', 'quantity must be greater than 0');
    return { modifierId, quantity };
  });
}

/**
 * Prices selected modifiers from catalog rows. A client price is not accepted.
 * Tax is not calculated here.
 */
export function resolveFnbModifiers(input: {
  storeId: string;
  requests: FnbNormalizedModifierRequest[];
  rows: FnbCatalogModifierRow[];
}): FnbCatalogModifier[] {
  const rows = new Map(input.rows.map((row) => [row.id.toLowerCase(), row]));
  return input.requests.map((request) => {
    const row = rows.get(request.modifierId);
    if (!row || row.isDeleted || row.storeId.toLowerCase() !== input.storeId.toLowerCase()) {
      throw new FnbValidationError('modifier_id', `Modifier '${request.modifierId}' was not found`);
    }
    const data = row.jsonData;
    if (data.is_available === false) {
      throw new FnbValidationError('modifier_id', `Modifier '${request.modifierId}' is unavailable`);
    }
    const unitPrice = decimalString(data.price);
    if (unitPrice === null) {
      throw new FnbValidationError('modifier_id', `Modifier '${request.modifierId}' has no catalog price`);
    }
    const name = text(data.name);
    if (!name) throw new FnbValidationError('modifier_id', `Modifier '${request.modifierId}' has no name`);
    return {
      modifierId: request.modifierId,
      name,
      unitPrice,
      quantity: request.quantity,
      lineAmount: multiplyMoney(unitPrice, request.quantity),
    };
  });
}

/**
 * Reads the store `currency_taxes` document.
 * A missing document is rejected. A blank tax calculation uses `item-price`.
 */
export function readFnbTaxConfiguration(value: unknown): FnbTaxConfiguration {
  const source = record(value);
  if (!source) throw new FnbValidationError('tax', 'Store tax settings are not configured');
  const mode = text(source.taxCalculation);
  if (mode && !isTaxCalculation(mode)) {
    throw new FnbValidationError('tax', `Unknown tax calculation '${mode}'`);
  }
  const rounding = text(source.rounding);
  if (rounding && !isRoundingMode(rounding)) {
    throw new FnbValidationError('tax', `Unknown rounding '${rounding}'`);
  }
  return {
    taxEnabled: source.taxEnabled !== false,
    defaultTaxRate: source.defaultTaxRate === undefined || source.defaultTaxRate === null || source.defaultTaxRate === ''
      ? 0
      : requiredRate(source.defaultTaxRate, 'default tax rate'),
    decimalPlaces: decimalPlaces(source.decimalPlaces),
    taxCalculation: mode as FnbTaxCalculation ?? 'item-price',
    rounding: rounding as FnbRoundingMode ?? 'nearest-cent',
    currency: text(source.currency).toUpperCase(),
    taxClasses: taxClasses(source.taxClasses),
  };
}

/**
 * Calculates tax for one KOT from catalog prices. Prices are tax-exclusive.
 * Modifier amounts are taxed only when the parent check says modifiers are taxable.
 * `total` uses the same pre-discount grouping as `subtotal`. Coupon tax is applied later on the parent.
 */
export function calculateFnbKotTax(input: {
  lines: FnbTaxLineInput[];
  configuration: FnbTaxConfiguration;
  modifiersTaxable: boolean;
}): FnbKotTaxResult {
  const places = input.configuration.decimalPlaces;
  const rates = new Map(input.configuration.taxClasses.map((taxClass) => [taxClassKey(taxClass.name), taxClass.rate]));
  const prepared = input.lines.map((line) => {
    const subtotalMinor = extendedMinor(line.unitPrice, line.quantity, places);
    const modifierMinor = toMinor(line.modifierAmount, places);
    const taxable = input.configuration.taxEnabled && line.taxStatus.trim().toLowerCase() === 'taxable';
    const taxableMinor = taxable ? subtotalMinor + (input.modifiersTaxable ? modifierMinor : 0) : 0;
    const taxClass = line.taxClass.trim();
    const rate = !taxable ? 0 : rates.get(taxClassKey(taxClass)) ?? input.configuration.defaultTaxRate;
    return { subtotalMinor, modifierMinor, taxableMinor, taxClass, rate };
  });

  const taxMinor = prepared.map(() => 0);
  const groupLines = input.configuration.taxCalculation !== 'item-price';
  const groups = new Map<number, number[]>();
  prepared.forEach((line, index) => {
    if (!(line.rate > 0) || !line.taxableMinor) return;
    const units = line.taxableMinor * Math.round(line.rate * 100);
    if (!groupLines) {
      taxMinor[index] = allocateTax([units])[0] ?? 0;
      return;
    }
    groups.set(line.rate, [...(groups.get(line.rate) ?? []), index]);
  });
  groups.forEach((indexes) => {
    const allocated = allocateTax(indexes.map((index) => prepared[index].taxableMinor * Math.round(prepared[index].rate * 100)));
    indexes.forEach((index, position) => {
      taxMinor[index] = allocated[position] ?? 0;
    });
  });

  const lines = prepared.map((line, index) => ({
    subtotal: money(line.subtotalMinor, places),
    modifierAmount: money(line.modifierMinor, places),
    taxableAmount: money(line.taxableMinor, places),
    taxClass: line.taxClass,
    taxRate: line.rate,
    tax: money(taxMinor[index], places),
  }));
  const kotSubtotalMinor = prepared.reduce((sum, line) => sum + line.subtotalMinor + line.modifierMinor, 0);
  const kotTaxMinor = taxMinor.reduce((sum, tax) => sum + tax, 0);
  return {
    lines,
    kotSubtotal: money(kotSubtotalMinor, places),
    kotTaxTotal: money(kotTaxMinor, places),
    kotTotal: money(kotSubtotalMinor + kotTaxMinor, places),
  };
}

export interface FnbPricingLineRequest {
  itemId: string | null;
  productId: string | null;
  variationId: string | null;
  quantity: string;
  modifiers: FnbModifierRequest[];
}

export interface FnbPricedLineInput {
  itemId: string | null;
  product: FnbCatalogSelection;
  quantity: string;
  modifiers: FnbCatalogModifier[];
}

export interface FnbPricedKot {
  lineItems: FnbLineItem[];
  kotSubtotal: number;
  kotTaxTotal: number;
  kotTotal: number;
}

/** Reads the product, variation, quantity, and modifier ids from one submitted line. */
export function readFnbPricingLine(value: unknown, index: number): FnbPricingLineRequest {
  const source = record(value);
  const field = `line_items[${index}]`;
  if (!source) throw new FnbValidationError(field, `${field} must be an object`);
  const productId = text(source.product_id ?? source.productId) || null;
  const variationId = text(source.variation_id ?? source.variationId) || null;
  if (!productId && !variationId) {
    throw new FnbValidationError(`${field}.product_id`, 'product_id or variation_id is required');
  }
  const quantity = quantityString(source.quantity);
  if (!quantity) throw new FnbValidationError(`${field}.quantity`, `${field}.quantity must be greater than 0`);
  return {
    itemId: text(source.item_id ?? source.itemId ?? source.id) || null,
    productId,
    variationId,
    quantity,
    modifiers: modifierRequests(source),
  };
}

/**
 * Builds the stored KOT lines from catalog products, catalog modifiers, and tax.
 * Line total stays tax-exclusive. Ticket total includes tax once.
 */
export function buildPricedFnbKot(input: {
  lines: FnbPricedLineInput[];
  configuration: FnbTaxConfiguration;
  modifiersTaxable: boolean;
  pricedAt?: string;
}): FnbPricedKot {
  const places = input.configuration.decimalPlaces;
  const taxed = calculateFnbKotTax({
    configuration: input.configuration,
    modifiersTaxable: input.modifiersTaxable,
    lines: input.lines.map((line) => ({
      unitPrice: line.product.unitPrice,
      quantity: line.quantity,
      taxStatus: line.product.taxStatus,
      taxClass: line.product.taxClass,
      modifierAmount: sumMoney(line.modifiers.map((modifier) => modifier.lineAmount), places),
    })),
  });
  const pricedAt = input.pricedAt ?? new Date().toISOString();
  const lineItems = input.lines.map((line, index) => {
    const taxLine = taxed.lines[index];
    const modifierAmount = Number(taxLine.modifierAmount);
    return {
      item_id: line.itemId,
      product_id: line.product.productId,
      variation_id: line.product.variationId,
      name: line.product.name,
      is_veg: line.product.isVeg,
      quantity: Number(line.quantity),
      product_price: Number(line.product.unitPrice),
      subtotal: Number(taxLine.subtotal),
      total: Number(taxLine.subtotal),
      subtotal_tax: Number(taxLine.tax),
      total_tax: Number(taxLine.tax),
      tax_class: taxLine.taxClass || null,
      tax_rate: taxLine.taxRate,
      priced_at: pricedAt,
      meta_data: line.modifiers.length
        ? [
          {
            key: '_modifiers',
            value: line.modifiers.map((modifier) => ({
              modifier_id: modifier.modifierId,
              name: modifier.name,
              quantity: Number(modifier.quantity),
              price: Number(modifier.unitPrice),
              total: Number(modifier.lineAmount),
            })),
          },
          { key: '_extra_modifier_amount', value: modifierAmount },
        ]
        : [],
    };
  });
  return {
    lineItems,
    kotSubtotal: Number(taxed.kotSubtotal),
    kotTaxTotal: Number(taxed.kotTaxTotal),
    kotTotal: Number(taxed.kotTotal),
  };
}

function modifierRequests(source: Record<string, unknown>): FnbModifierRequest[] {
  if (Array.isArray(source.modifiers)) return source.modifiers.map(modifierRequest);
  const meta = source.meta_data ?? source.metaData;
  if (!Array.isArray(meta)) return [];
  return meta.flatMap((entry) => {
    const row = record(entry);
    const key = text(row?.key);
    if (!row || (key !== '_modifiers' && key !== '_addons') || !Array.isArray(row.value)) return [];
    return row.value.map(modifierRequest);
  });
}

function modifierRequest(value: unknown): FnbModifierRequest {
  const row = record(value);
  return {
    modifierId: text(row?.modifier_id ?? row?.modifierId ?? row?.id) || null,
    quantity: row?.quantity,
  };
}

function sumMoney(values: string[], places: number): string {
  return money(values.reduce((sum, value) => sum + toMinor(value, places), 0), places);
}

function taxClasses(value: unknown): FnbTaxClassRate[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new FnbValidationError('tax', 'taxClasses must be an array');
  return value.flatMap((entry) => {
    const taxClass = record(entry);
    if (!taxClass) return [];
    const name = text(taxClass.name);
    if (!name) return [];
    const rate = classRate(taxClass);
    if (rate === null) throw new FnbValidationError('tax', `Tax class '${name}' has no rate`);
    return [{ name, rate }];
  });
}

function classRate(taxClass: Record<string, unknown>): number | null {
  if (taxClass.rate !== undefined && taxClass.rate !== null && String(taxClass.rate).trim() !== '') {
    return requiredRate(taxClass.rate, `tax class '${text(taxClass.name)}'`);
  }
  if (!Array.isArray(taxClass.rates)) return null;
  const rates = taxClass.rates.flatMap((entry) => {
    const rate = record(entry)?.rate ?? entry;
    if (rate === undefined || rate === null || String(rate).trim() === '') return [];
    return [requiredRate(rate, `tax class '${text(taxClass.name)}'`)];
  });
  const unique = [...new Set(rates)];
  return unique.length === 1 ? unique[0] : null;
}

function requiredRate(value: unknown, label: string): number {
  const rate = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new FnbValidationError('tax', `${label} must be between 0 and 100`);
  }
  return rate;
}

function decimalPlaces(value: unknown): number {
  if (value === undefined || value === null || value === '') return 2;
  const places = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(places) || places < 0 || places > 4) {
    throw new FnbValidationError('tax', 'decimalPlaces must be from 0 to 4');
  }
  return places;
}

/** Tax in minor units for amounts that are already in minor units. Rates are percents. */
export function priceFnbTaxAmounts(input: {
  taxableMinor: number[];
  rates: number[];
  taxCalculation: FnbTaxCalculation;
}): number[] {
  const tax = input.taxableMinor.map(() => 0);
  const groupLines = input.taxCalculation !== 'item-price';
  const groups = new Map<number, number[]>();
  input.taxableMinor.forEach((minor, index) => {
    const rate = input.rates[index] ?? 0;
    if (!(rate > 0) || !minor) return;
    const units = minor * Math.round(rate * 100);
    if (!groupLines) {
      tax[index] = allocateTax([units])[0] ?? 0;
      return;
    }
    groups.set(rate, [...(groups.get(rate) ?? []), index]);
  });
  groups.forEach((indexes) => {
    const allocated = allocateTax(indexes.map((index) => input.taxableMinor[index] * Math.round((input.rates[index] ?? 0) * 100)));
    indexes.forEach((index, position) => {
      tax[index] = allocated[position] ?? 0;
    });
  });
  return tax;
}

function allocateTax(units: number[]): number[] {
  if (!units.length) return [];
  const target = Math.round(units.reduce((sum, value) => sum + value, 0) / 10000);
  const shares = units.map((value) => ({ minor: Math.trunc(value / 10000), remainder: value % 10000 }));
  let leftover = target - shares.reduce((sum, share) => sum + share.minor, 0);
  const ranked = shares
    .map((share, index) => ({ index, remainder: share.remainder }))
    .sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  const step = leftover > 0 ? 1 : -1;
  let guard = 0;
  while (leftover !== 0 && ranked.length && guard < units.length * 4) {
    shares[ranked[guard % ranked.length].index].minor += step;
    leftover -= step;
    guard += 1;
  }
  return shares.map((share) => share.minor);
}

function extendedMinor(unitPrice: string, quantity: string, places: number): number {
  const quantityHundredths = Math.round(Number(quantity) * 100);
  return Math.round((toMinor(unitPrice, places) * quantityHundredths) / 100);
}

function toMinor(value: string, places: number): number {
  return Math.round(Number(value) * 10 ** places);
}

function money(minor: number, places: number): string {
  return (minor / 10 ** places).toFixed(places);
}

function taxClassKey(value: string): string {
  const key = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (key.endsWith('rate') && key.length > 4) return key.slice(0, -4);
  return key;
}

function isTaxCalculation(value: string): value is FnbTaxCalculation {
  return (FNB_TAX_CALCULATIONS as readonly string[]).includes(value);
}

function isRoundingMode(value: string): value is FnbRoundingMode {
  return (FNB_ROUNDING_MODES as readonly string[]).includes(value);
}

function quantityString(value: unknown): string | null {
  const quantity = decimalString(value);
  if (quantity === null || Number(quantity) <= 0) return null;
  return quantity;
}

function multiplyMoney(unitPrice: string, quantity: string): string {
  const unitCents = Math.round(Number(unitPrice) * 100);
  const quantityHundredths = Math.round(Number(quantity) * 100);
  return ((unitCents * quantityHundredths) / 10000).toFixed(2);
}

function requireUuid(value: string, field: string, message: string): string {
  const id = value.trim().toLowerCase();
  if (!UUID_PATTERN.test(id)) throw new FnbValidationError(field, message);
  return id;
}

function optionalUuid(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim() === '') return null;
  return requireUuid(value, 'variation_id', 'variation_id must be a PCH UUID');
}

function isActiveStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === 'active' || normalized === 'publish';
}

function taxStatus(value: unknown): string {
  const status = text(value);
  return status || 'taxable';
}

function variationName(parentName: string, variation: Record<string, unknown>): string {
  const attributes = Array.isArray(variation.attributes) ? variation.attributes : [];
  const options = attributes.flatMap((attribute) => {
    const option = text(record(attribute)?.option);
    return option ? [option] : [];
  });
  return options.length ? `${parentName} - ${options.join(' / ')}` : parentName;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export interface DiscountRule {
  ruleId: string;
  ruleType: 'auto' | 'mixmatch' | 'multipack';
  productIds: string[];
  bundlePrice: number;
  requiredQty: number;
  bundlePriceType: 'price' | 'percentage';
  active: boolean;
  startDate?: string;
  endDate?: string;
  minimumAmount?: string | number;
  maximumAmount?: string | number;
  requiredProductIds?: string;
}

export function mapDiscountRules(payload: unknown, productId?: string): DiscountRule[] {
  const source = asRecord(payload);
  const rules: DiscountRule[] = [
    ...asList(source.auto).map(mapAutoRule),
    ...asList(source.mix_match).map(mapMixMatchRule),
    ...asList(source.multipack).map((record, index) => mapMultipackRule(record, index)),
  ];
  const filter = uuid(productId);
  if (!filter) return rules;
  return rules.filter(rule =>
    rule.productIds.includes(filter) || rule.requiredProductIds === filter,
  );
}

function mapAutoRule(record: Record<string, unknown>): DiscountRule {
  return {
    ruleId: `AUTO_${ruleKey(record)}`,
    ruleType: 'auto',
    productIds: productIdsFrom(record, 'product_id', 'productId', 'product_ids', 'productIds', 'products', 'product', 'main_product_id', 'product_label'),
    bundlePrice: amount(record.coupon_amount ?? record.amount ?? record.discount),
    requiredQty: 0,
    bundlePriceType: record.discount_type === 'fixed_cart' || record.discount_type === 'price' ? 'price' : 'percentage',
    startDate: text(record.start_date ?? record.startDate ?? record.date_starts),
    endDate: text(record.expiry_date ?? record.end_date ?? record.endDate ?? record.date_expires),
    minimumAmount: text(record.minimum_amount ?? record.minimumAmount),
    maximumAmount: text(record.maximum_amount ?? record.maximumAmount),
    active: record.active !== false,
  };
}

function mapMixMatchRule(record: Record<string, unknown>): DiscountRule {
  const required = firstIdFrom(record, 'required_product_ids', 'requiredProductIds', 'required_products', 'requiredProducts', 'required_product_id', 'requiredProductId', 'product_id', 'productId');
  return {
    ruleId: `MM_${ruleKey(record)}`,
    ruleType: 'mixmatch',
    productIds: productIdsFrom(record, 'discount_product_ids', 'discountProductIds', 'discounted_products', 'discountedProducts', 'discount_products', 'discountProducts', 'product_ids', 'productIds', 'products'),
    requiredProductIds: required,
    requiredQty: 0,
    bundlePrice: amount(record.coupon_amount ?? record.amount ?? record.discount),
    bundlePriceType: record.discount_type === 'fixed_item' || record.discount_type === 'price' ? 'price' : 'percentage',
    active: record.active !== false,
  };
}

function mapMultipackRule(record: Record<string, unknown>, index: number): DiscountRule {
  const rawDiscount = String(record.discount ?? record.coupon_amount ?? record.amount ?? '');
  const discountType = String(record.discount_type ?? '').toLowerCase();
  const percentage = rawDiscount.includes('%') || discountType === 'percent' || discountType === 'percentage';
  return {
    ruleId: `MP_${record.id ?? record.wordpressId ?? index}`,
    ruleType: 'multipack',
    productIds: productIdsFrom(record, 'product_id', 'productId', 'product_ids', 'productIds', 'products', 'product', 'main_product_id', 'mainProductId'),
    requiredQty: wholeNumber(record.qty ?? record.quantity ?? record.required_quantity),
    bundlePrice: amount(rawDiscount),
    bundlePriceType: percentage ? 'percentage' : 'price',
    startDate: text(record.start_date ?? record.startDate ?? record.date_starts),
    endDate: text(record.expiry_date ?? record.end_date ?? record.endDate ?? record.date_expires),
    active: record.active !== false,
  };
}

function ruleKey(record: Record<string, unknown>): string | number {
  const id = record.id ?? record.wordpressId ?? record.pchId;
  return typeof id === 'string' || typeof id === 'number' ? id : '';
}

function productIds(value: unknown): string[] {
  const values = Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value];
  return [...new Set(values.flatMap(item => {
    if (typeof item === 'string' && item.includes(',')) return item.split(',').map(uuid).filter((id): id is string => id !== null);
    if (item && typeof item === 'object') {
      const candidate = item as Record<string, unknown>;
      return productIds(candidate.id ?? candidate.product_id ?? candidate.productId ?? candidate.product_ids ?? candidate.productIds);
    }
    const id = uuid(item);
    return id ? [id] : [];
  }))];
}

function firstId(value: unknown): string | undefined {
  return productIds(value)[0];
}

function productIdsFrom(record: Record<string, unknown>, ...keys: string[]): string[] {
  const nested = asRecord(record.payload);
  return [...new Set([...keys, ...keys.map(key => key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase()))]
    .flatMap(key => productIds(record[key] ?? nested[key])))];
}

function firstIdFrom(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  return productIdsFrom(record, ...keys)[0];
}

function uuid(value: unknown): string | null {
  const id = String(value ?? '').trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
}

function amount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const match = String(value ?? '').match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : 0;
}

function wholeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function asList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

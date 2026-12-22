import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { SessionEntity } from '@pinaka-delivery-hub/auth';
import { connectPostgres } from '@pinaka-delivery-hub/database';
import { MerchantEntity } from '../../merchant-service/src/entities/merchant.entity';
import { StoreEntity } from '../../merchant-service/src/entities/store.entity';
import { StoreTypeEntity } from '../../merchant-service/src/entities/store-type.entity';
import { StorePosModifierGroupEntity } from './store-modifiers/store-pos-modifier-group.entity';
import { StorePosModifierEntity } from './store-modifiers/store-pos-modifier.entity';
import { StorePosMenuEntity } from './entities/store-pos-menu.entity';
import { ModifierActor, StoreModifiersService } from './store-modifiers/store-modifiers.service';

const platforms: Record<string, string> = {
    orderout: 'ORDEROUT',
    pos: 'POS',
    kiosk: 'KIOSK',
    online: 'ONLINE',
    'dine-in': 'DINE-IN',
    takeaway: 'TAKEAWAY',
    mobile: 'MOBILE',
    'pos-dine-in': 'POS-DINE-IN',
    'pos-takeaway': 'POS-TAKEAWAY',
    'kiosk-dine-in': 'KIOSK-DINE-IN',
    'kiosk-takeaway': 'KIOSK-TAKEAWAY',
    'mobile-dine-in': 'MOBILE-DINE-IN',
    'website-dine-in': 'WEBSITE-DINE-IN',
    'website-takeaway': 'WEBSITE-TAKEAWAY',
};
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
type Obj = Record<string, any>;
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const orderOutConfigured = () => Boolean(process.env.ORDEROUT_POS_API_KEY?.trim() && process.env.ORDEROUT_RESTAURANT_ID?.trim());


function orderOutMenuId(raw: string): string {
  const labeled = raw.match(/"menu_id"\s*:\s*"?(\d+)"?/);
  if (labeled?.[1]) return labeled[1];
  const nested = raw.match(/"menu"\s*:\s*\{[\s\S]{0,400}?"id"\s*:\s*"?(\d+)"?/);
  if (nested?.[1]) return nested[1];
  const top = raw.match(/^\s*\{[^{]*?"id"\s*:\s*"?(\d+)"?/);
  return top?.[1] ?? '';
}

function flattenCategorySource(value: unknown): Obj[] {
  const roots = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? asList((value as Obj).categories ?? (value as Obj).category ?? (value as Obj).data)
      : [];
  const flattened: Obj[] = [];
  const visit = (items: unknown[], inheritedParent?: unknown) => {
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const category = item as Obj;
      const id = category.id ?? category.wordpressId ?? category.wordpress_id;
      const copy = { ...category };
      if (copy.parent == null && inheritedParent != null) copy.parent = inheritedParent;
      flattened.push(copy);
      const children = category.sub_categories ?? category.subcategories ?? category.children;
      if (Array.isArray(children)) visit(children, id);
    }
  };
  visit(roots);
  return flattened;
}

function mergeCategorySources(primary: Obj[], fallback: Obj[]): Obj[] {
  const merged = new Map<string, Obj>();
  for (const category of [...fallback, ...primary]) {
    const rawId = category.id ?? category.wordpressId ?? category.wordpress_id;
    if (rawId == null) continue;
    const id = String(rawId);
    const previous = merged.get(id) ?? {};
    const next = { ...previous, ...category };
    for (const [key, value] of Object.entries(category)) {
      if (value == null && previous[key] != null) next[key] = previous[key];
    }
    merged.set(id, next);
  }
  return [...merged.values()];
}

export function completeMenuCategory(category: Obj): Obj {
  // Preserve the catalog values and add the category response keys that are
  // absent from sparse store_product_categories payloads.
  const result: Obj = { ...category };
  const aliases: Record<string, string[]> = {
    parent: ['parentId', 'parent_id'],
    menu_order: ['menuOrder'],
    child_count: ['childCount'],
    _links: ['links'],
    image: ['categoryImage', 'category_image'],
  };
  for (const [key, alternatives] of Object.entries(aliases)) {
    if (result[key] != null) continue;
    const alias = alternatives.find((candidate) => category[candidate] != null);
    if (alias) result[key] = category[alias];
  }
  const defaults: Obj = {
    id: null, name: '', slug: '', parent: null, description: '',
    display: null, image: null, menu_order: null, count: null,
    child_count: null, _links: null,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(result, key)) result[key] = value;
  }
  if (result.taxClass !== undefined && result.tax_class === undefined) result.tax_class = result.taxClass;
  for (const alias of ['categoryName', 'categoryImage', 'parentCategoryId', 'parentId', 'parent_id', 'menuOrder', 'childCount', 'links', 'taxClass']) delete result[alias];
  if (result.image && typeof result.image === 'object' && !Array.isArray(result.image)) {
    result.image = {
      id: null, date_created: null, date_created_gmt: null,
      date_modified: null, date_modified_gmt: null,
      src: result.image.url ?? null, name: null, alt: null,
      ...result.image,
    };
    delete result.image.url;
  }
  return result;
}

export function includeProductCategories(categories: Obj[], products: Obj[]): Obj[] {
  const result = [...categories];
  const wordpressId = (category: Obj) => String(category.wordpressId ?? category.wordpress_id ??
    category._links?.self?.[0]?.href?.match(/\/categories\/(\d+)(?:[/?#]|$)/)?.[1] ?? '');
  const byWordpressId = new Map(categories.map((category) => [wordpressId(category), category]).filter(([id]) => Boolean(id)) as [string, Obj][]);
  const ids = new Set(categories.map((category) => String(category.id ?? category.wordpressId ?? category.wordpress_id)));
  for (const product of products) for (const value of asList(product.categories)) {
    if (!value || typeof value !== 'object') continue;
    const category = value as Obj;
    if (category.id == null || !category.name || ids.has(String(category.id))) continue;
    ids.add(String(category.id));
    const full = byWordpressId.get(String(category.id));
    if (full) {
      result.push({ ...category, ...full, id: category.id });
    } else result.push({ ...category });
  }
  return result;
}

export function completeMenuProduct(product: Obj): Obj {
  // Keep every source value and custom field. Supply the WooCommerce-style
  // response keys for store_product_items rows that have a sparse payload.
  // Unknown values stay null; they must not be presented as catalog facts.
  const defaults: Obj = {
    id: null, is_variant: null, is_combo: null, in_stock: null,
    name: '', slug: '', date_created: null, date_modified: null,
    status: null, description: '', short_description: '', sku: null,
    price: null, regular_price: null, sale_price: null,
    date_on_sale_from: null, date_on_sale_to: null, on_sale: null,
    purchasable: null, stock_quantity: null, stock_status: null,
    backorders: null, backorders_allowed: null, low_stock_amount: null,
    weight: null, dimensions: { length: '', width: '', height: '' },
    categories: [], tags: [], images: [], attributes: [], meta_data: [], variations: [],
    permalink: null, is_veg: null,
  };
  const result: Obj = { ...defaults, ...product };
  for (const [key, value] of Object.entries(defaults)) {
    if (result[key] === undefined) result[key] = value;
  }
  const vegValue = typeof result.is_veg === 'string' ? result.is_veg.trim().toLowerCase() : result.is_veg;
  result.is_veg = vegValue === true || vegValue === 1 || ['true', 'yes', '1'].includes(vegValue as string)
    ? true : vegValue === false || vegValue === 0 || ['false', 'no', '0'].includes(vegValue as string) ? false : null;
  for (const key of ['categories', 'tags', 'images', 'attributes', 'meta_data', 'variations']) {
    if (!Array.isArray(result[key])) result[key] = [];
  }
  result.dimensions = result.dimensions && typeof result.dimensions === 'object' && !Array.isArray(result.dimensions)
    ? { length: '', width: '', height: '', ...result.dimensions }
    : { length: '', width: '', height: '' };
  if (result.price == null || result.price === '') result.price = result.sale_price || result.regular_price || '';
  return result;
}

function menuProductSnapshot(product: Obj, categoryNames: Map<string, string>, tagNames: Map<string, string>): Obj {
  const result = completeMenuProduct(product);
  const names = (values: unknown[], lookup: Map<string, string>) => values.map((value) => {
    const item = value && typeof value === 'object' ? value as Obj : null;
    const id = String(item?.id ?? value ?? '');
    return lookup.get(id) || String(item?.name ?? (item ? '' : value) ?? '');
  }).filter(Boolean);
  result.categories = names(result.categories, categoryNames);
  result.tags = names(result.tags, tagNames);
  result.images = result.images.map((image: unknown) => typeof image === 'string' ? image
    : image && typeof image === 'object' ? (image as Obj).src ?? (image as Obj).url ?? '' : '').filter(Boolean);
  const variantPrices = result.variations.map((variant: Obj) => Number(variant.price || variant.sale_price || variant.regular_price))
    .filter((price: number) => Number.isFinite(price) && price > 0);
  if ((!result.price || Number(result.price) === 0) && variantPrices.length) result.price = String(Math.min(...variantPrices));
  if (result.is_combo == null) result.is_combo = 'No';
  if (result.in_stock == null && result.stock_status === 'outofstock') result.in_stock = 'No';
  if (result.in_stock == null && result.stock_status === 'instock') result.in_stock = 'Yes';
  if (result.status === 'active') result.status = 'publish';
  if (result.on_sale == null) result.on_sale = Boolean(result.sale_price && Number(result.sale_price) < Number(result.regular_price));
  if (result.purchasable == null) result.purchasable = result.status === 'publish' && Number(result.price) > 0;
  if (result.backorders == null) result.backorders = 'no';
  if (result.backorders_allowed == null) result.backorders_allowed = false;
  if (result.low_stock_amount == null) result.low_stock_amount = '';
  if (result.weight == null) result.weight = '';
  return result;
}

function completeMenuVariation(variation: Obj): Obj {
  const defaults: Obj = {
    id: null, type: 'variation', date_created: null, date_created_gmt: null,
    date_modified: null, date_modified_gmt: null, description: '', permalink: null,
    sku: '', global_unique_id: '', price: '', regular_price: '', sale_price: '',
    date_on_sale_from: null, date_on_sale_from_gmt: null, date_on_sale_to: null,
    date_on_sale_to_gmt: null, on_sale: false, status: null, purchasable: null,
    virtual: false, downloadable: false, downloads: [], download_limit: -1,
    download_expiry: -1, tax_status: 'taxable', tax_class: '', manage_stock: false,
    stock_quantity: null, stock_status: 'instock', backorders: 'no',
    backorders_allowed: false, backordered: false, low_stock_amount: null,
    weight: '', dimensions: { length: '', width: '', height: '' },
    shipping_class: '', shipping_class_id: 0, image: null, gallery_image_ids: [],
    attributes: [], menu_order: 0, meta_data: [], name: '', parent_id: null,
    customs_commodity_code: null, customs_country_of_origin: null, customs_description: null, _links: {},
  };
  const result = { ...defaults, ...variation };
  for (const [key, value] of Object.entries(defaults)) if (result[key] === undefined) result[key] = value;
  for (const key of ['downloads', 'gallery_image_ids', 'attributes', 'meta_data']) if (!Array.isArray(result[key])) result[key] = [];
  result.dimensions = result.dimensions && typeof result.dimensions === 'object' && !Array.isArray(result.dimensions)
    ? { length: '', width: '', height: '', ...result.dimensions }
    : { length: '', width: '', height: '' };
  if (result.price == null || result.price === '') result.price = result.sale_price || result.regular_price || '';
  return result;
}

function normalizeStoreProductItem(row: Obj): Obj {
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : {};
  return completeMenuProduct({
    ...payload,
    id: row.id,
    name: payload.name ?? row.name ?? '',
    slug: payload.slug ?? row.slug ?? '',
    sku: payload.sku ?? row.sku ?? null,
    date_created: payload.date_created ?? row.created_at?.toISOString?.().slice(0, 19) ?? null,
    date_modified: payload.date_modified ?? row.updated_at?.toISOString?.().slice(0, 19) ?? null,
    type: payload.type ?? payload.product_type ?? row.product_type ?? 'simple',
    status: payload.status ?? row.status ?? null,
    regular_price: payload.regular_price ?? row.regular_price ?? null,
    sale_price: payload.sale_price ?? row.sale_price ?? null,
    price: payload.price ?? row.sale_price ?? row.regular_price ?? null,
    variations: Array.isArray(payload.variations) ? payload.variations : [],
  });
}

function attachStoreItemVariations(products: Obj[], rows: Obj[]): Obj[] {
  const rowById = new Map(rows.map((row) => [String(row.id), row]));
  const variationRows = rows.filter((row) => {
    const payload = row.payload ?? {};
    return String(payload.type ?? row.product_type ?? '').toLowerCase() === 'variation'
      || (payload.parent_id != null && String(payload.parent_id) !== '0');
  });
  const byReference = new Map<string, Obj>();
  const byParent = new Map<string, Obj[]>();
  for (const row of variationRows) {
    const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : {};
    const variation = completeMenuVariation({ ...payload, id: payload.id ?? row.id, type: 'variation', name: payload.name ?? row.name ?? '', sku: payload.sku ?? row.sku ?? '', parent_id: payload.parent_id ?? null });
    byReference.set(String(row.id), variation);
    if (payload.id != null) byReference.set(String(payload.id), variation);
    if (payload.parent_id != null) {
      const parentKey = String(payload.parent_id);
      byParent.set(parentKey, [...(byParent.get(parentKey) ?? []), variation]);
    }
  }
  return products.map((product) => {
    if (String(product.type ?? '').toLowerCase() !== 'variable') return { ...product, variations: [] };
    const row = rowById.get(String(product.id));
    const payload = row?.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : {};
    const references = asList(payload.variations ?? product.variations);
    const resolved = references.map((reference) => {
      const value = reference && typeof reference === 'object' ? reference as Obj : null;
      const id = value?.id ?? reference;
      const stored = id == null ? undefined : byReference.get(String(id));
      if (stored) return completeMenuVariation({ ...stored, ...(value ?? {}) });
      if (value) return completeMenuVariation(value);
      return id == null ? null : completeMenuVariation({ id, parent_id: payload.id ?? row?.id ?? null });
    }).filter((variation): variation is Obj => Boolean(variation));
    const parentId = payload.id ?? row?.id;
    const discovered = parentId == null ? [] : byParent.get(String(parentId)) ?? [];
    const unique = new Map<string, Obj>();
    for (const variation of [...resolved, ...discovered]) unique.set(String(variation.id), variation);
    return { ...product, variations: [...unique.values()].map((variation) => {
      const options = asList(variation.attributes).map((attribute) => attribute && typeof attribute === 'object'
        ? String((attribute as Obj).option ?? (attribute as Obj).value ?? '') : String(attribute ?? '')).filter(Boolean);
      return { ...variation, name: variation.name || [product.name, options.join(' / ') || variation.sku || 'Variation'].filter(Boolean).join(' - '),
        parent_id: variation.parent_id ?? product.id };
    }) };
  });
}

export function buildNestedMenuData(
  categories: Obj[],
  products: Obj[],
  selectedCategoryIds: string[],
  categoryProductIds?: Record<string, string[]> | null,
  modifierGroups: Obj[] = [],
  modifiers: Obj[] = [],
  platform?: string,
  tagNames: Map<string, string> = new Map(),
): Obj {
  const byId = new Map(categories.map((category) => [String(category.id ?? category.wordpressId ?? category.wordpress_id), category]));
  const categoryNames = new Map(categories.map((category) => [String(category.id ?? category.wordpressId ?? category.wordpress_id), String(category.name ?? '')]));
  const result: Obj = { menu_data: { categories: [] } };
  const nodes = new Map<string, Obj>();
  const nodeFor = (categoryId: string): Obj | null => {
    const path: Obj[] = [];
    const seen = new Set<string>();
    let category = byId.get(categoryId);
    while (category && !seen.has(String(category.id))) {
      seen.add(String(category.id));
      path.unshift(category);
      const parentId = String(category.parent ?? category.parentId ?? category.parent_id ?? 0);
      category = parentId === '0' ? undefined : byId.get(parentId);
    }
    if (!path.length) return null;
    let children = result.menu_data.categories as Obj[];
    let node: Obj | null = null;
    for (const part of path) {
      const id = String(part.id ?? part.wordpressId ?? part.wordpress_id);
      if (!nodes.has(id)) {
        const copy = { ...completeMenuCategory(part), sub_categories: [], products: [] };
        nodes.set(id, copy);
        children.push(copy);
      }
      node = nodes.get(id)!;
      children = node.sub_categories;
    }
    return node;
  };
  const categoryIdByName = new Map(categories.map((category) => [String(category.name ?? '').toLowerCase(), String(category.id ?? category.wordpressId ?? category.wordpress_id)]));
  const addCategoryPath = (linkedCategoryIds: Set<string>, rawId: unknown) => {
    let currentId = rawId == null ? '' : String(rawId);
    const seen = new Set<string>();
    while (currentId && currentId !== '0' && !seen.has(currentId)) {
      linkedCategoryIds.add(currentId);
      seen.add(currentId);
      const category = byId.get(currentId);
      currentId = category ? String(category.parent ?? category.parentId ?? category.parent_id ?? '0') : '';
    }
  };
  const modifierGroupsForProduct = (product: Obj, categoryId: string) => {
    const productId = String(product.id);
    const linkedCategoryIds = new Set<string>();
    addCategoryPath(linkedCategoryIds, categoryId);
    for (const value of [product.categoryId, product.category_id, ...asList(product.categories).map((item) => typeof item === 'object' && item !== null ? (item as Obj).id ?? (item as Obj).name : item)]) {
      if (value == null || value === '') continue;
      const valueText = String(value);
      addCategoryPath(linkedCategoryIds, categoryIdByName.get(valueText.toLowerCase()) ?? valueText);
    }
    const matchedGroups = [...new Map(modifierGroups.filter((group) => {
      const data = group.jsonData ?? group.json_data ?? {};
      if (data.is_available === false) return false;
      const enabledPlatforms = asList(data.platforms).map((value) => String(value).toLowerCase());
      if (platform && enabledPlatforms.length && !enabledPlatforms.includes(platform.toLowerCase())) return false;
      if (platform && data[`is_${platform.toLowerCase()}`] === false) return false;
      const assignedProductIds = asList(data.product_ids ?? data.products).map((item) => String(item && typeof item === 'object' ? (item as Obj).id : item));
      const assignedCategoryIds = asList(data.category_ids).map(String);
      return assignedProductIds.includes(productId) || assignedCategoryIds.some((id: string) => linkedCategoryIds.has(id));
    }).map((group) => [String(group.id), group] as [string, Obj])).values()];
    const groupsWithModifiers = matchedGroups.map((group) => {
      const groupId = String(group.id);
      const groupModifiers = [...new Map(modifiers.filter((modifier) => {
        const modifierData = modifier.jsonData ?? modifier.json_data ?? {};
        return modifierData.is_available !== false && asList(modifierData.modifier_group_ids).map(String).includes(groupId);
      }).map((modifier) => [String(modifier.id), modifier] as [string, Obj])).values()].map((modifier) => {
        const value = modifier.jsonData ?? modifier.json_data ?? {};
        return { id: value.id ?? modifier.id, restaurant_id: value.restaurant_id ?? null,
          name: value.name, price: Number(value.price ?? 0), type: value.type ?? 'modifier' };
      });
      return { id: group.id, json_data: group.jsonData ?? group.json_data ?? {}, modifiers: groupModifiers };
    });
    const uniqueModifiers = [...new Map(groupsWithModifiers.flatMap((group) => group.modifiers).map((modifier) => [String(modifier.id), modifier] as [string, Obj])).values()];
    return { groups: groupsWithModifiers, modifiers: uniqueModifiers };
  };
  const productById = new Map(products.map((product) => [String(product.id), product]));
  for (const categoryId of selectedCategoryIds) {
    const node = nodeFor(categoryId);
    if (!node) continue;
    const assignedIds = categoryProductIds?.[categoryId];
    const categoryName = String(byId.get(categoryId)?.name ?? '').toLowerCase();
    const selectedProducts = assignedIds
      ? assignedIds.map((id) => productById.get(id)).filter((product): product is Obj => Boolean(product))
      : products.filter((product) =>
        [product.categoryId, product.category_id, ...asList(product.categories).map((value) => typeof value === 'object' && value !== null ? (value as Obj).id ?? (value as Obj).name : value)].some((value) => String(value).toLowerCase() === categoryId || String(value).toLowerCase() === categoryName));
    node.products = selectedProducts.map((product) => {
      const attached = modifierGroupsForProduct(product, categoryId);
      return { ...menuProductSnapshot(product, categoryNames, tagNames), ...(attached.groups.length ? { modifier_groups: attached.groups } : {}), modifiers: { status: 'success', data: attached.modifiers } };
    });
  }
  return result;
}

export function buildOrderOutMenu(input: { menuName: string; menuDescription: string; products: Obj[]; categories: Obj[]; selectedCategoryIds?: string[]; categoryProductIds?: Record<string, string[]> | null; groups: Obj[]; modifiers: Obj[]; hours: Obj[]; platform: string }) {
  const menu: Obj = { menus: [], categories: [], items: [], modifier_groups: [], name: input.menuName, description: input.menuDescription };
  const categoryMap = new Map<string, Obj>();
  const categoryById = new Map(input.categories.map((category) => [String(category.id ?? category.wordpressId ?? category.wordpress_id), category]));
  const categoryIdByName = new Map(input.categories.map((category) => [String(category.name ?? '').toLowerCase(), String(category.id ?? category.wordpressId ?? category.wordpress_id)]));
  const categoryTitle = (categoryId: string) => {
    const names: string[] = [];
    const seen = new Set<string>();
    let currentId = categoryId;
    while (currentId && currentId !== '0' && !seen.has(currentId)) {
      seen.add(currentId);
      const category = categoryById.get(currentId);
      if (!category) break;
      names.unshift(String(category.name ?? category.title ?? 'Category'));
      currentId = String(category.parent ?? category.parentId ?? category.parent_id ?? '0');
    }
    return names.join(' / ') || 'Category';
  };
  const categoryAncestors = (rawIds: unknown[]) => {
    const ids = new Set<string>();
    for (const rawId of rawIds) {
      const text = rawId == null ? '' : String(rawId);
      let currentId = categoryIdByName.get(text.toLowerCase()) ?? text;
      const seen = new Set<string>();
      while (currentId && currentId !== '0' && !seen.has(currentId)) {
        ids.add(currentId);
        seen.add(currentId);
        const category = categoryById.get(currentId);
        currentId = category ? String(category.parent ?? category.parentId ?? category.parent_id ?? '0') : '';
      }
    }
    return ids;
  };
  const selectedCategoryIds = input.selectedCategoryIds ? new Set(input.selectedCategoryIds.map(String)) : null;
  for (const category of input.categories) {
    const id = String(category.id ?? category.wordpressId ?? category.wordpress_id ?? '');
    if (selectedCategoryIds?.has(id)) categoryMap.set(id, { id, title: { translations: { en_us: categoryTitle(id) } }, entities: [] });
  }
  const selectedGroupIds = new Set<string>();
  const emittedModifierIds = new Set<string>();
  const productGroups = new Map<string, string[]>();
  const productCategories = new Map<string, string[]>();
  for (const product of input.products) {
    const id = String(product.id);
    const rawCategoryIds = [product.categoryId, product.category_id, ...(Array.isArray(product.categories) ? product.categories.map((category: Obj | string) => typeof category === 'object' ? category.id ?? category.name : category) : [])].filter((value) => value != null && value !== '');
    const allCategoryIds = categoryAncestors(rawCategoryIds);
    const categoryIds = input.categoryProductIds
      ? Object.entries(input.categoryProductIds).filter(([categoryId, ids]) => ids.includes(id) && (!selectedCategoryIds || selectedCategoryIds.has(categoryId))).map(([categoryId]) => categoryId)
      : [...allCategoryIds].filter((categoryId) => !selectedCategoryIds || selectedCategoryIds.has(categoryId));
    productCategories.set(id, categoryIds);
    const attached = input.groups.filter((group) => {
      const data = group.jsonData ?? {};
      const productIds = asList(data.product_ids ?? data.products).map((item) => String(item && typeof item === 'object' ? (item as Obj).id : item));
      const enabledPlatforms = asList(data.platforms).map((value) => String(value).toLowerCase());
      return data.is_available !== false && data.is_orderout !== false
        && (!enabledPlatforms.length || enabledPlatforms.includes('orderout'))
        && (productIds.includes(id) || asList(data.category_ids).map(String).some((key) => allCategoryIds.has(key)));
    }).map((group) => String(group.id));
    productGroups.set(id, attached);
    attached.forEach((key) => selectedGroupIds.add(key));
  }
  for (const groupId of selectedGroupIds) {
    const group = input.groups.find((row) => String(row.id) === groupId);
    if (!group) continue;
    const data = group.jsonData ?? {};
    const attached = input.modifiers.filter((modifier) => {
      const value = modifier.jsonData ?? {};
      return value.is_available !== false && asList(value.modifier_group_ids).map(String).includes(groupId);
    });
    const options = attached.map((modifier) => ({ type: 'ITEM', id: 'modifier-' + modifier.id }));
    for (const modifier of attached) {
      if (emittedModifierIds.has(String(modifier.id))) continue;
      emittedModifierIds.add(String(modifier.id));
      const value = modifier.jsonData ?? {};
      menu.items.push({ id: 'modifier-' + modifier.id, title: { translations: { en_us: value.name } }, description: { translations: { en_us: value.description || '' } }, quantity_info: {}, external_data: String(modifier.id), price_info: { price: Math.round(Number(value.price || 0) * 100) } });
    }
    menu.modifier_groups.push({ id: 'group-' + group.id, title: { translations: { en_us: data.name } }, external_data: String(group.id), quantity_info: { minimum_quantity: Number(data.minimum_quantity ?? 0), maximum_quantity: Number(data.maximum_quantity ?? options.length) }, modifier_options: options });
  }
  for (const product of input.products) {
    const id = String(product.id);
    const image = product.images?.[0]?.src ?? product.image;
    const imageUrl = typeof image === 'string' ? image : typeof image?.src === 'string' ? image.src : '';
    menu.items.push({ id, title: { translations: { en_us: String(product.name ?? '') } }, description: { translations: { en_us: String(product.description ?? '').replace(/<[^>]*>/g, '').trim() } }, image_url: imageUrl, quantity_info: {}, external_data: id, price_info: { price: Math.round(Number(product.effective_price ?? product.price ?? 0) * 100) }, modifier_group_ids: { ids: (productGroups.get(id) ?? []).map((key) => 'group-' + key) }, tax_info: { tax_rate: Number(product.tax_rate ?? 0), vat_rate_percentage: 0 } });
    for (const categoryId of productCategories.get(id) ?? []) {
      const category = input.categories.find((row) => String(row.id ?? row.wordpressId ?? row.wordpress_id) === categoryId);
      if (!category) continue;
      if (!categoryMap.has(categoryId)) categoryMap.set(categoryId, { id: categoryId, title: { translations: { en_us: categoryTitle(categoryId) } }, entities: [] });
      categoryMap.get(categoryId)!.entities.push({ type: 'ITEM', id });
    }
  }
  menu.categories = [...categoryMap.values()];
  const hours = new Map(input.hours.map((day) => [String(day.day).toLowerCase(), day]));
  const hasOpenPeriod = input.hours.some((day) => day.status !== 'Closed');
  menu.menus.push({ id: 'main-menu', title: { translations: { en_us: input.menuName } }, service_availability: weekdays.map((day) => {
    const saved = hours.get(day);
    return { day_of_week: day, time_periods: hasOpenPeriod && saved?.status === 'Closed' ? [] : [{ start_time: saved?.status === 'Open' ? saved.open || '00:00' : '00:00', end_time: saved?.status === 'Open' ? saved.close || '23:59' : '23:59' }] };
  }), category_ids: [...categoryMap.keys()] });
  return menu;
}

@Injectable()
export class MenuBuilderService implements OnModuleInit {
  private readonly logger = new Logger(MenuBuilderService.name);
  private source!: DataSource;
  private menus!: Repository<StorePosMenuEntity>;
  private groups!: Repository<StorePosModifierGroupEntity>;
  private modifiers!: Repository<StorePosModifierEntity>;
  constructor(@Inject(StoreModifiersService) private readonly access: StoreModifiersService) {}

  async onModuleInit() {
    this.source = await connectPostgres('Menu Service menu records', [StorePosMenuEntity, StorePosModifierGroupEntity, StorePosModifierEntity, StoreEntity, StoreTypeEntity, MerchantEntity, SessionEntity], { synchronize: false });
    await this.source.query(`CREATE TABLE IF NOT EXISTS public.store_pos_menu (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid NOT NULL, store_id uuid NOT NULL,
      platform varchar(30) NOT NULL, menu_name varchar(255) NOT NULL, menu_description text,
      menu_data jsonb NOT NULL DEFAULT '{}'::jsonb, meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
      is_published boolean NOT NULL DEFAULT false, created_by uuid, updated_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), is_deleted boolean NOT NULL DEFAULT false
    ); CREATE INDEX IF NOT EXISTS idx_store_pos_menu_store ON public.store_pos_menu(store_id)`);
    await this.source.query(`
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS merchant_id uuid;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS store_id uuid;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS platform varchar(30);
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS menu_name varchar(255);
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS menu_description text;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS menu_data jsonb NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS meta_data jsonb NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS is_published boolean NOT NULL DEFAULT false;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS created_by uuid;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS updated_by uuid;
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE public.store_pos_menu ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false;
    `);
    this.menus = this.source.getRepository(StorePosMenuEntity);
    this.groups = this.source.getRepository(StorePosModifierGroupEntity);
    this.modifiers = this.source.getRepository(StorePosModifierEntity);
  }

  private async currencySettings(storeId: string, fallbackCurrency = 'USD') {
    const rows: Obj[] = await this.source!.query(
      `SELECT configuration_value FROM public.store_pos_configurations
        WHERE store_id = $1::uuid AND configuration_name = 'currency_taxes' LIMIT 1`,
      [storeId],
    );
    const configuration = rows[0]?.configuration_value && typeof rows[0].configuration_value === 'object'
      ? rows[0].configuration_value as Obj
      : null;
    const currency = String(configuration?.currency || fallbackCurrency || 'USD').toUpperCase();
    const currencySymbol = String(configuration?.currencySymbol || configuration?.currency_symbol || ({ USD: '$', INR: '₹', EUR: '€', GBP: '£', CAD: 'C$', AUD: 'A$' } as Record<string, string>)[currency] || '$');
    return { configuration, currency, currency_symbol: currencySymbol };
  }

  async list(storeId: string, actor: ModifierActor, filters: { platform?: string; deviceId?: string; includeAll?: boolean } = {}) {
    const store = await this.access.storeForActor(storeId, actor);
    const currencySettings = await this.currencySettings(store.id, store.currency);
    const records = await this.menus.find({ where: { storeId: store.id }, order: { updatedAt: 'DESC' } });
    const normalizeFilter = (value?: string) => value?.trim().toLowerCase();
    const normalizePlatform = (value?: string) => normalizeFilter(value)?.replace(/[\s_]+/g, '-');
    let platformFilter = normalizePlatform(filters.platform);
    const deviceId = filters.deviceId?.trim();
    let devicePlatforms: string[] | null = null;
    this.logger.log(`Menu list request: store=${store.id} merchant=${store.merchantId} device=${deviceId || '(none)'} platform=${platformFilter || '(all)'} includeAll=${filters.includeAll === true} savedMenus=${records.length}`);
    if (deviceId) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) {
        throw new BadRequestException('device_id must be a UUID');
      }
      const devices = await this.source.query(
        `SELECT d.device_type
           FROM public.devices AS d
           JOIN public.store_devices AS mapping ON mapping.device_id::text = d.id::text
          WHERE d.id = $1::uuid
            AND mapping.store_id = $2::text
            AND d.merchant_id = $3::uuid
            AND COALESCE(d.is_deleted, false) = false
            AND COALESCE(mapping.is_deleted, false) = false
            AND mapping.is_mapped = true
          LIMIT 1`,
        [deviceId, store.id, store.merchantId],
      ) as Array<{ device_type: string }>;
      if (!devices.length) {
        this.logger.warn(`Menu list device lookup missed: store=${store.id} device=${deviceId}`);
        throw new NotFoundException('Device was not found for this store');
      }
      const deviceType = normalizePlatform(devices[0].device_type);
      const typeWords = new Set((deviceType || '').split('-').filter(Boolean));
      const prefix = typeWords.has('kiosk') ? 'kiosk'
        : typeWords.has('pos') || typeWords.has('terminal') || (typeWords.has('point') && typeWords.has('sale')) ? 'pos' : null;
      this.logger.log(`Menu list device matched: store=${store.id} device=${deviceId} deviceType=${deviceType || '(empty)'} menuPrefix=${prefix || '(single-platform or unsupported)'}`);
      if (prefix) {
        devicePlatforms = [`${prefix}-dine-in`, `${prefix}-takeaway`];
        if (platformFilter) {
          const orderType = platformFilter;
          if (orderType !== 'dine-in' && orderType !== 'takeaway') {
            throw new BadRequestException('platform must be dine-in or takeaway for POS and Kiosk devices');
          }
          platformFilter = `${prefix}-${orderType}`;
        }
      } else if (typeWords.has('mobile') || typeWords.has('website')) {
        this.logger.log(`Menu list device type allowed: store=${store.id} device=${deviceId} deviceType=${deviceType} platform=${platformFilter || '(all)'}`);
      } else {
        throw new BadRequestException(`Device type '${devices[0].device_type || '(empty)'}' is not supported for menus. Use a POS/Terminal, Kiosk, Mobile, or Website device.`);
      }
    }
    const visibleRecords = records.filter((record) => filters.includeAll || (record.isPublished && !record.isDeleted));
    const selectedRecords = devicePlatforms
      ? (platformFilter ? [platformFilter] : devicePlatforms).flatMap((specificPlatform) => {
          const orderType = specificPlatform.endsWith('dine-in') ? 'dine-in' : 'takeaway';
          const devicePrefix = specificPlatform.slice(0, -(orderType.length + 1));
          const specific = visibleRecords.filter((record) => {
            const savedPlatform = normalizePlatform(record.platform);
            return savedPlatform === specificPlatform
              || (savedPlatform?.startsWith(`${devicePrefix}-`) && savedPlatform.endsWith(`-${orderType}`));
          });
          if (specific.length) return specific;
          const legacy = visibleRecords.filter((record) => normalizePlatform(record.platform) === orderType);
          this.logger.log(`Menu list legacy fallback: store=${store.id} requested=${specificPlatform} fallback=${orderType} matches=${legacy.length}`);
          return legacy;
        })
      : visibleRecords.filter((record) => !platformFilter || normalizePlatform(record.platform) === platformFilter);
    this.logger.log(`Menu list result: store=${store.id} device=${deviceId || '(none)'} platform=${platformFilter || '(all)'} visible=${visibleRecords.length} selected=${selectedRecords.length} savedPlatforms=${records.map((record) => `${record.platform}:${record.isPublished ? 'published' : 'draft'}${record.isDeleted ? ':deleted' : ''}`).join(',') || '(none)'}`);
    return [...new Map(selectedRecords.map((record) => [record.id, record])).values()].map((record) => ({
      id: record.id,
      merchant_id: record.merchantId,
      store_id: record.storeId,
      platform: record.platform,
      currency: currencySettings.currency,
      currency_symbol: currencySettings.currency_symbol,
      menu_name: record.menuName,
      menu_description: record.menuDescription ?? null,
      menu_data: record.menuData,
      meta_data: record.metaData,
      is_published: record.isPublished,
      is_active: record.isPublished && !record.isDeleted,
      is_deleted: record.isDeleted,
      created_by: record.createdBy ?? null,
      updated_by: record.updatedBy ?? null,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    }));
  }

  async listDeviceTypes(storeId: string, actor: ModifierActor) {
    const store = await this.access.storeForActor(storeId, actor);
    const rows = await this.source.query(
      `SELECT DISTINCT btrim(d.device_type) AS device_type
         FROM public.devices AS d
         JOIN public.store_devices AS mapping ON mapping.device_id::text = d.id::text
        WHERE mapping.store_id = $1::text
          AND d.merchant_id = $2::uuid
          AND COALESCE(d.is_deleted, false) = false
          AND COALESCE(mapping.is_deleted, false) = false
          AND mapping.is_mapped = true
          AND NULLIF(btrim(d.device_type), '') IS NOT NULL
        ORDER BY device_type`,
      [store.id, store.merchantId],
    ) as Array<{ device_type: string }>;
    return { store_id: store.id, device_types: rows.map((row) => row.device_type) };
  }

  async orderOutTemplate(storeId: string, actor: ModifierActor) {
    const store = await this.access.storeForActor(storeId, actor);
    const itemRows = await this.source.query(`SELECT id, name, slug, sku, product_type, status, regular_price, sale_price, created_at, updated_at, payload FROM public.store_product_items WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false`, [store.id]);
    const products = attachStoreItemVariations(itemRows.map(normalizeStoreProductItem), itemRows);
    const categories = await this.loadStoreCategories(store.id);
    const groups = (await this.groups.find({ where: { storeId: store.id, isDeleted: false } })).map((row) => ({ id: row.id, jsonData: row.jsonData }));
    const modifiers = (await this.modifiers.find({ where: { storeId: store.id, isDeleted: false } })).map((row) => ({ id: row.id, jsonData: row.jsonData }));
    return { success: true, storeId: store.id, merchantId: store.merchantId, categories: includeProductCategories(categories, products), products, modifierGroups: groups, modifiers, storeTimes: { timezone: store.timezone, hours: store.onboardingSetup?.hours ?? [] } };
  }

  async save(storeId: string, body: Obj, actor: ModifierActor, routeMenuId?: string) {
    const store = await this.access.storeForActor(storeId, actor);
    const menuName = typeof body.menu_name === 'string' ? body.menu_name.trim() : '';
    if (!menuName || menuName.length > 255) throw new BadRequestException('menu_name is required (maximum 255 characters)');
    const selectedPlatforms = [...new Set((Array.isArray(body.platforms) ? body.platforms : []).map((value: unknown) => String(value).toLowerCase()).filter((value: string) => Boolean(platforms[value])))];
    if (!selectedPlatforms.length) throw new BadRequestException('Select at least one menu platform');
    const productIds = Array.isArray(body.product_ids) ? [...new Set(body.product_ids.map(String))] : [];
    if (productIds.some((id) => !/^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(id))) throw new BadRequestException('product_ids must contain catalog product IDs');
    const menuId = routeMenuId ?? (typeof body.menu_id === 'string' ? body.menu_id : undefined);
    const currencySettings = await this.currencySettings(store.id, store.currency);
    const taxConfiguration = currencySettings.configuration;
    const hasConfiguredTaxes = taxConfiguration
      && taxConfiguration.taxEnabled === true
      && Boolean(taxConfiguration.currency)
      && (taxConfiguration.defaultTaxRate != null || Array.isArray(taxConfiguration.taxClasses));
    if (!menuId && !hasConfiguredTaxes) {
      throw new BadRequestException('Configure Currency & Taxes for this store before creating a menu.');
    }
    for (const key of selectedPlatforms) {
      const duplicate = await this.menus.createQueryBuilder('menu')
        .where('menu.storeId = :storeId', { storeId: store.id })
        .andWhere('menu.platform = :platform', { platform: platforms[key] })
        .andWhere('lower(trim(menu.menuName)) = lower(:menuName)', { menuName })
        .andWhere('menu.isDeleted = false')
        .andWhere(menuId ? 'menu.id <> :menuId' : '1 = 1', menuId ? { menuId } : {})
        .getOne();
      if (duplicate) throw new ConflictException(`A menu named "${menuName}" already exists for ${platforms[key]}. Edit the existing menu or choose another name.`);
    }
    const itemRows = await this.source.query(`SELECT id, name, slug, sku, product_type, status, regular_price, sale_price, created_at, updated_at, payload FROM public.store_product_items WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false`, [store.id]);
    const storeItems = attachStoreItemVariations(itemRows.map(normalizeStoreProductItem), itemRows);
    const catalogItems: Obj[] = [...storeItems];
    for (const parent of storeItems) {
      for (const variation of [...asList(parent.variations), ...asList(parent.variation_details)]) {
        if (!variation || typeof variation !== 'object' || (variation as Obj).id == null) continue;
        const child = variation as Obj;
        catalogItems.push(completeMenuProduct({ ...parent, ...child, id: child.id, type: 'variation',
          parent_id: parent.id, categories: parent.categories, categoryId: parent.categoryId ?? parent.category_id,
          variations: [] }));
      }
    }
    const products: Obj[] = catalogItems.filter((item) => productIds.includes(String(item.id)));
    const matchedIds = new Set(products.map((item) => String(item.id)));
    const missingIds = productIds.filter((id) => !matchedIds.has(id));
    if (missingIds.length) throw new BadRequestException(`Selected product or variation IDs are not in this store catalog: ${missingIds.join(', ')}`);
    const parsePrices = (input: unknown, field: string): Record<string, string> => {
      if (input == null) return {};
      if (typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException(`${field} must be an object`);
      const entries = Object.entries(input as Obj);
      if (entries.some(([, value]) => !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(String(value)))) throw new BadRequestException(`${field} must contain non-negative prices with at most two decimals`);
      return Object.fromEntries(entries.map(([id, value]) => [id, String(value)]));
    };
    const productPrices = parsePrices(body.product_prices, 'product_prices');
    const modifierPrices = parsePrices(body.modifier_prices, 'modifier_prices');
    if (Object.keys(productPrices).some((id) => !productIds.includes(id))) throw new BadRequestException('product_prices must refer to selected products');
    const selectedCategoryIds = new Set((Array.isArray(body.category_ids) ? body.category_ids : []).map(String));
    const rawAssignments = body.category_product_ids;
    const categoryProductIds = rawAssignments && typeof rawAssignments === 'object' && !Array.isArray(rawAssignments)
      ? Object.fromEntries(Object.entries(rawAssignments as Obj).map(([categoryId, ids]) => [categoryId, Array.isArray(ids) ? [...new Set(ids.map(String))] : []])) as Record<string, string[]>
      : null;
    if (categoryProductIds && (Object.entries(categoryProductIds).some(([categoryId, ids]) => !selectedCategoryIds.has(categoryId) || ids.some((id) => !productIds.includes(id)))
      || productIds.some((id) => !Object.values(categoryProductIds).some((ids) => ids.includes(id))))) {
      throw new BadRequestException('category_product_ids must assign selected products to selected categories');
    }
    let categories = await this.loadStoreCategories(store.id);
    const tagRows = await this.source.query(`SELECT id, COALESCE(to_jsonb(t)->>'name', to_jsonb(t)->>'tag_name') AS name FROM public.store_product_tags t WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false`, [store.id]);
    const tagNames = new Map<string, string>(tagRows.map((row: Obj) => [String(row.id), String(row.name ?? '')]));
    const catalogById = new Map<string, Obj>(catalogItems.map((item) => [String(item.id), item]));
    // The menu form receives complete category records from the store catalog
    // endpoint. Merge those snapshots to fill gaps in older/sparse DB payloads,
    // but only for IDs already present in this store's categories or products.
    const catalogCategories = includeProductCategories(categories, [...catalogById.values()]);
    const knownCategoryIds = new Set(catalogCategories.map((category) => String(category.id ?? category.wordpressId ?? category.wordpress_id)));
    const submittedCategoryRows = flattenCategorySource(body.category_data);
    const submittedById = new Map(submittedCategoryRows.map((category) => [String(category.id ?? category.wordpressId ?? category.wordpress_id), category]));
    const acceptedCategoryIds = new Set(knownCategoryIds);
    // Keep parent records needed to serialize the selected hierarchy, even if
    // an older product/category payload omitted those ancestors.
    for (const selectedId of selectedCategoryIds) {
      let currentId = selectedId;
      const seen = new Set<string>();
      while (submittedById.has(currentId) && !seen.has(currentId)) {
        seen.add(currentId);
        acceptedCategoryIds.add(currentId);
        const category = submittedById.get(currentId)!;
        const parentId = String(category.parent ?? category.parentId ?? category.parent_id ?? '0');
        if (parentId === '0') break;
        currentId = parentId;
      }
    }
    const submittedCategories = submittedCategoryRows
      .filter((category) => acceptedCategoryIds.has(String(category.id ?? category.wordpressId ?? category.wordpress_id)));
    categories = mergeCategorySources(catalogCategories, submittedCategories);
    const categoryIdByName = new Map(categories.map((category) => [String(category.name ?? '').toLowerCase(), String(category.id ?? category.wordpressId ?? category.wordpress_id)]));
    const catalogCategoryIds = (product: Obj): string[] => [product.categoryId, product.category_id, ...asList(product.categories).map((category) => typeof category === 'object' && category !== null ? (category as Obj).id ?? (category as Obj).name : category)]
      .filter((value) => value != null && value !== '')
      .map((value) => categoryIdByName.get(String(value).toLowerCase()) ?? String(value));
    const selectedProducts = products.map((product) => {
      const parent = catalogById.get(String(product.parent_id ?? product.parentId ?? ''));
      const inherited = parent ? { ...product, categoryId: product.categoryId ?? product.category_id ?? parent.categoryId ?? parent.category_id, categories: Array.isArray(product.categories) && product.categories.length ? product.categories : parent.categories ?? [] } : product;
      if (!categoryProductIds) return inherited;
      const assigned = Object.entries(categoryProductIds).filter(([, ids]) => ids.includes(String(product.id))).map(([id]) => id);
      return { ...inherited, categoryId: assigned[0] ?? '', category_id: assigned[0] ?? '', categories: assigned.map((id) => ({ id })) };
    }).filter((product) => {
      const ids = catalogCategoryIds(product);
      return selectedCategoryIds.size === 0 || ids.some((id) => selectedCategoryIds.has(id));
    });
    if (productIds.length && !selectedProducts.length) throw new BadRequestException('Selected categories do not contain any of the selected products');
    const validCategoryIds = new Set(categories.map((category) => String(category.id ?? category.wordpressId ?? category.wordpress_id ?? '')));
    if ([...selectedCategoryIds].some((id) => !validCategoryIds.has(id))) throw new BadRequestException('One or more selected categories are not in this store catalog');
    const groupRows = await this.groups.find({ where: { storeId: store.id, isDeleted: false } });
    const modifierRows = await this.modifiers.find({ where: { storeId: store.id, isDeleted: false } });
    const groupData = groupRows.map((row) => ({ id: row.id, jsonData: row.jsonData }));
    const modifierData = modifierRows.map((row) => ({ id: row.id, jsonData: row.jsonData }));
    if (Object.keys(modifierPrices).some((id) => !modifierData.some((modifier) => String(modifier.id) === id))) throw new BadRequestException('modifier_prices must refer to store modifiers');
    const pricedModifiers = modifierData.map((modifier) => ({ ...modifier,
      jsonData: modifierPrices[String(modifier.id)] === undefined ? modifier.jsonData : { ...modifier.jsonData, price: modifierPrices[String(modifier.id)] } }));
    const availableGroups = groupData.filter((group) => {
      const data = group.jsonData ?? {};
      if (data.is_available === false) return false;
      const assignedProducts = asList(data.product_ids ?? data.products).map((item) => String(item && typeof item === 'object' ? (item as Obj).id : item));
      return selectedProducts.some((product) => assignedProducts.includes(String(product.id)))
        || asList(data.category_ids).map(String).some((id) => selectedCategoryIds.has(id));
    });
    const availableGroupIds = new Set(availableGroups.map((group) => String(group.id)));
    const availableModifiers = modifierData.filter((modifier) => modifier.jsonData?.is_available !== false && asList(modifier.jsonData?.modifier_group_ids).map(String).some((id) => availableGroupIds.has(id)));
    const selectedProductIdSet = new Set(selectedProducts.map((item) => String(item.id)));
    const rawSelectedProducts = products.filter((item) => selectedProductIdSet.has(String(item.id)));
    const taxClasses = Array.isArray(taxConfiguration?.taxClasses) ? taxConfiguration.taxClasses as Obj[] : [];
    const withMenuPrice = (product: Obj): Obj => {
      const taxClass = String(product.tax_class ?? product.taxClass ?? '').trim();
      const configuredClass = taxClass && !['default', 'standard', 'use store default rate'].includes(taxClass.toLowerCase())
        ? taxClasses.find((entry) => String(entry.name ?? '').trim().toLowerCase() === taxClass.toLowerCase())
        : null;
      if (taxClass && !['default', 'standard', 'use store default rate'].includes(taxClass.toLowerCase()) && !configuredClass) {
        throw new BadRequestException(`Tax class "${taxClass}" is not configured for this store`);
      }
      const taxRate = String(product.tax_status ?? product.taxStatus ?? 'taxable').toLowerCase() === 'none'
        ? 0 : Number(configuredClass?.rate ?? taxConfiguration?.defaultTaxRate ?? 0);
      return {
      ...product,
      currency: currencySettings.currency,
      currency_symbol: currencySettings.currency_symbol,
      currencySymbol: currencySettings.currency_symbol,
      tax_rate: taxRate,
      ...(productPrices[String(product.id)] === undefined ? {} : {
        price: productPrices[String(product.id)], effective_price: productPrices[String(product.id)],
      }),
      };
    };
    const categoryNames = new Map<string, string>(categories.map((category) => [String(category.id), String(category.name ?? '')]));
    const productSnapshots = rawSelectedProducts.map((product) => menuProductSnapshot(withMenuPrice(product), categoryNames, tagNames));
    const nestedAssignments = categoryProductIds ?? Object.fromEntries([...selectedCategoryIds].map((categoryId) => [categoryId, selectedProducts.filter((item) => catalogCategoryIds(item).includes(categoryId)).map((item) => String(item.id))]));
    const metaData: { timezone: string; hours: Obj[] } = { timezone: store.timezone || 'UTC', hours: Array.isArray(store.onboardingSetup?.hours) ? store.onboardingSetup.hours as Obj[] : [] };
    const saved = [];
    for (const key of [...selectedPlatforms].sort((left, right) => Number(left === 'orderout') - Number(right === 'orderout'))) {
      const platform = platforms[key];
      const menuData = key === 'orderout'
        ? buildOrderOutMenu({ menuName, menuDescription: String(body.menu_description ?? ''), products: selectedProducts.map(withMenuPrice), categories, selectedCategoryIds: [...selectedCategoryIds], categoryProductIds, groups: groupData, modifiers: pricedModifiers, hours: metaData.hours, platform: key })
        : buildNestedMenuData(
          categories,
          rawSelectedProducts.map(withMenuPrice).map(completeMenuProduct),
          [...selectedCategoryIds],
          nestedAssignments,
          groupData,
          pricedModifiers,
          key,
          tagNames,
        );
      if (key === 'orderout' && menuData.categories.some((category: Obj) => !category.entities.length)) throw new BadRequestException('Each OrderOut category must contain a catalog product');
      const existing = menuId ? await this.menus.findOne({ where: { id: menuId, storeId: store.id, platform, isDeleted: false } }) : null;
      if (menuId && !existing) throw new NotFoundException('Menu not found for selected platform');
      const record = existing ?? this.menus.create({ storeId: store.id, merchantId: store.merchantId, platform, menuName, menuDescription: String(body.menu_description ?? ''), menuData, metaData, isPublished: false, createdBy: actor.id ?? null });
      if (record.isPublished && platform === 'ORDEROUT' && !menuId) throw new BadRequestException('Published OrderOut menus must be updated with the Publish OrderOut action');
      record.menuName = menuName; record.menuDescription = String(body.menu_description ?? ''); record.menuData = menuData;
      let orderoutRestaurantId = record.metaData?.orderout_restaurant_id ?? null;
      if (key === 'orderout' && !orderoutRestaurantId) {
        const restaurantRows = await this.source.query(
          `SELECT orderout_restaurant_id::text AS orderout_restaurant_id
            FROM public.orderout_restaurants
            WHERE store_id = $1::uuid
              AND COALESCE(is_deleted, false) = false
            LIMIT 1`,
          [store.id],
        );
        orderoutRestaurantId = restaurantRows[0]?.orderout_restaurant_id ?? null;
      }
      const orderoutMenuId = record.metaData?.orderout_menu_id ?? null;
      record.metaData = { ...(record.metaData ?? {}), ...metaData, product_snapshots: productSnapshots, ...(key === 'orderout'
        ? { orderout_restaurant_id: orderoutRestaurantId, orderout_upload_pending: !orderoutMenuId }
        : { selection: { category_ids: [...selectedCategoryIds], product_ids: selectedProducts.map((item) => String(item.id)), category_product_ids: nestedAssignments, modifier_groups: availableGroups, modifiers: availableModifiers } }) };
      record.metaData.price_overrides = { product_prices: productPrices, modifier_prices: modifierPrices };
      if (key === 'orderout' && !orderoutMenuId) record.isPublished = false;
      record.updatedBy = actor.id ?? null;
      const stored = await this.menus.save(record);
      saved.push(stored);
    }
    return { success: true, menus: saved };
  }

  private async loadStoreCategories(
    storeId: string
): Promise<Obj[]> {
    const categoryRows = await this.source.query(`SELECT id, COALESCE(to_jsonb(c)->>'name', to_jsonb(c)->>'category_name') AS name, slug, COALESCE(to_jsonb(c)->>'parent', to_jsonb(c)->>'parent_category_id') AS parent, payload FROM public.store_product_categories c WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false`, [storeId]);
    return categoryRows.map((row: Obj) => ({ ...(row.payload ?? {}), id: row.id, name: row.name, slug: row.slug, parent: row.parent ?? 0 }));
}

  async syncStoreMenus(storeId: string, actor: ModifierActor) {
    const records = await this.list(storeId, actor, { includeAll: true });
    const synced: string[] = [];
    const skipped: string[] = [];
    const failures: Array<{ menuId: string; message: string }> = [];
    for (const record of records) {
      if (record.is_deleted) continue;
      if (record.platform === 'ORDEROUT' && !orderOutConfigured()) {
        skipped.push(record.id);
        continue;
      }
      const data = record.platform === 'ORDEROUT' ? record.menu_data as Obj : (record.meta_data?.selection as Obj | undefined) ?? record.menu_data as Obj;
      const categoryIds = record.platform === 'ORDEROUT'
        ? asList(data.categories).map((category) => String((category as Obj).id))
        : asList(data.category_ids).map(String);
      const productIds = record.platform === 'ORDEROUT'
        ? asList(data.categories).flatMap((category) => asList((category as Obj).entities).filter((entity) => (entity as Obj).type === 'ITEM').map((entity) => String((entity as Obj).id)))
        : asList(data.product_ids).map(String);
      const categoryProductIds = record.platform === 'ORDEROUT'
        ? Object.fromEntries(asList(data.categories).map((category) => [String((category as Obj).id), asList((category as Obj).entities).filter((entity) => (entity as Obj).type === 'ITEM').map((entity) => String((entity as Obj).id))]))
        : data.category_product_ids;
      if (!categoryIds.length || !productIds.length) {
        failures.push({ menuId: record.id, message: 'Menu has no selected category or product IDs to sync' });
        continue;
      }
      try {
        await this.save(storeId, {
          menu_name: record.menu_name,
          menu_description: record.menu_description ?? '',
          platforms: [record.platform.toLowerCase()],
          category_ids: [...new Set(categoryIds)],
          product_ids: [...new Set(productIds)],
          category_product_ids: categoryProductIds,
          product_prices: (record.meta_data?.price_overrides as Obj | undefined)?.product_prices ?? {},
          modifier_prices: (record.meta_data?.price_overrides as Obj | undefined)?.modifier_prices ?? {},
        }, actor, record.id);
        synced.push(record.id);
      } catch (error) {
        failures.push({ menuId: record.id, message: error instanceof Error ? error.message : 'Menu sync failed' });
      }
    }
    return { success: true, synced, skipped, failures };
  }

  private async uploadOrderOut(record: StorePosMenuEntity, actor: ModifierActor) {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim() || process.env.ORDEROUT_POS_API_KEY?.trim();
    const restaurantId = String(record.metaData.orderout_restaurant_id ?? '');
    if (!apiKey) throw new BadRequestException('ORDEROUT_API_KEY is not configured');
    if (!restaurantId) throw new BadRequestException('Onboard this store to OrderOut before publishing the menu');
    const menuData = record.menuData as Obj;
    if (!Array.isArray(menuData?.items) || !menuData.items.length) {
      throw new BadRequestException('Save the OrderOut menu before publishing');
    }
    const oldId = String(record.metaData.orderout_menu_id ?? '');
    const url = `https://api.orderout.co/api/pos/restaurant/${encodeURIComponent(restaurantId)}/menu${oldId ? `/${encodeURIComponent(oldId)}` : ''}`;
    try {
      const response = await fetch(url, {
        method: oldId ? 'PUT' : 'POST',
        headers: { accept: 'application/json', 'api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(menuData),
        signal: AbortSignal.timeout(60000),
      });
      const raw = await response.text();
      const result = raw ? JSON.parse(raw) as Obj : {};
      if (!response.ok) {
        throw new BadRequestException({ message: result?.message || result?.error || 'OrderOut menu upload failed', upstreamStatus: response.status, orderout: result });
      }
      const remoteId = orderOutMenuId(raw) || oldId;
      if (!remoteId) throw new BadRequestException('OrderOut did not return a menu ID');
      const metaData = { ...record.metaData };
      delete metaData.orderout_upload_error;
      delete metaData.orderout_upload_pending;
      record.metaData = {
        ...metaData,
        orderout_restaurant_id: restaurantId,
        orderout_menu_id: remoteId,
        orderout_publish_status: 'UPLOADED',
        orderout_last_published_at: new Date().toISOString(),
        orderout_last_response: result,
      };
      record.updatedBy = actor.id ?? null;
      return record;
    } catch (error) {
      record.metaData = {
        ...record.metaData,
        orderout_publish_status: 'FAILED',
        orderout_upload_error: error instanceof Error ? error.message : 'OrderOut menu upload failed',
      };
      record.updatedBy = actor.id ?? null;
      await this.menus.save(record);
      throw error;
    }
  }

  async publishOrderOut(storeId: string, menuId: string, actor: ModifierActor) {
    const store = await this.access.storeForActor(storeId, actor);
    const record = await this.menus.findOne({ where: { id: menuId, storeId: store.id, isDeleted: false } });
    if (!record) throw new NotFoundException('Menu not found');
    if (record.platform !== 'ORDEROUT') {
      const menu = await this.activatePublishedMenu(record, actor);
      return { success: true, menu, status: 'PUBLISHED' };
    }
    const rows = await this.source.query(
      `SELECT orderout_restaurant_id::text AS orderout_restaurant_id
        FROM public.orderout_restaurants
        WHERE store_id = $1::uuid
          AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [store.id],
    );
    const restaurantId = rows[0]?.orderout_restaurant_id;
    if (!restaurantId) throw new BadRequestException('Onboard this store to OrderOut before publishing the menu');
    record.metaData = { ...record.metaData, orderout_restaurant_id: restaurantId };
    const uploaded = await this.uploadOrderOut(record, actor);
    const menu = await this.activatePublishedMenu(uploaded, actor);
    return {
      success: true,
      menu,
      status: 'UPLOADED',
      orderout_restaurant_id: restaurantId,
      orderout_menu_id: uploaded.metaData.orderout_menu_id,
    };
  }

  private async activatePublishedMenu(record: StorePosMenuEntity, actor: ModifierActor) {
    return this.source.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [record.storeId, record.platform]);
      await manager.query(`UPDATE public.store_pos_menu SET is_published=false, updated_at=now(), updated_by=$3::uuid
        WHERE store_id=$1::uuid AND platform=$2 AND id<>$4::uuid AND is_published=true AND is_deleted=false`,
        [record.storeId, record.platform, actor.id ?? null, record.id]);
      record.isPublished = true;
      record.updatedBy = actor.id ?? null;
      return manager.getRepository(StorePosMenuEntity).save(record);
    });
  }

  async remove(storeId: string, menuId: string, actor: ModifierActor) {
    const store = await this.access.storeForActor(storeId, actor);
    const record = await this.menus.findOne({ where: { id: menuId, storeId: store.id, isDeleted: false } });
    if (!record) throw new NotFoundException('Menu not found');
    record.isDeleted = true; record.updatedBy = actor.id ?? null; await this.menus.save(record); return { success: true };
  }

  async reactivate(storeId: string, menuId: string, actor: ModifierActor) {
    const store = await this.access.storeForActor(storeId, actor);
    const record = await this.menus.findOne({ where: { id: menuId, storeId: store.id, isDeleted: true } });
    if (!record) throw new NotFoundException('Inactive menu not found');
    const duplicate = await this.menus.createQueryBuilder('menu')
      .where('menu.storeId = :storeId', { storeId: store.id })
      .andWhere('menu.platform = :platform', { platform: record.platform })
      .andWhere('lower(trim(menu.menuName)) = lower(:menuName)', { menuName: record.menuName })
      .andWhere('menu.isDeleted = false')
      .getOne();
    if (duplicate) throw new ConflictException(`An active menu named "${record.menuName}" already exists for ${record.platform}`);
    record.isDeleted = false;
    record.isPublished = false;
    record.updatedBy = actor.id ?? null;
    return { success: true, menu: await this.menus.save(record) };
  }
}

import { DataSource, EntityManager } from 'typeorm';
import { createMissingTables } from '@pinaka-delivery-hub/database';
import { StoreDiscountEntity } from '../../entities/store-discount.entity';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MerchantRepository } from '../../modules/merchant/merchant.repository';
import { mapDiscountRules } from './discount-rule.model';

@Injectable()
export class DiscountService implements OnModuleInit {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}

  async onModuleInit(): Promise<void> {
    let merchantDataSource: DataSource;
    try {
      merchantDataSource = this.merchants.requireDataSource();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[Discount sync] Database unavailable during initialization (${message}).`,
      );
      return;
    }

    const source = new DataSource({
      ...merchantDataSource.options,
      entities: [StoreDiscountEntity],
      synchronize: false,
      migrationsRun: false,
    });
    await source.initialize();
    try {
      await createMissingTables(source);
      // Existing installations may predate the entity's unique declaration. Snapshot upserts
      // require one row per store, which is the established store_discounts data model.
      await source.query(`CREATE UNIQUE INDEX IF NOT EXISTS store_discounts_store_id_uq
        ON public.store_discounts (store_id)`);
      const [discountFk] = await source.query(
        `SELECT 1 FROM pg_constraint WHERE confrelid = to_regclass('public.discounts') AND contype = 'f' LIMIT 1`,
      );
      if (!discountFk) await source.query(`DROP TABLE IF EXISTS public.discounts`);
    } finally {
      await source.destroy();
    }
  }

  async sync(storeId: string, role?: string) {
    const store = await this.requireDiscountStore(storeId, role);
    const { data } = await this.listStoredDiscounts(store.id, {}, undefined);
    return { success: true, storeId: store.id, localOnly: true,
      discountCount: data.auto.length + data.mix_match.length + data.multipack.length,
      skippedCount: 0, usageSyncPendingCount: 0 };
  }

  async list(storeId: string, role?: string, query: Record<string, string> = {}) {
    const store = await this.requireDiscountStore(storeId, role);
    return this.listStoredDiscounts(store.id, query, query.type);
  }

  async listForMerchant(storeId: string, actor: { id?: string; merchantId?: string; storeId?: string } | undefined, query: Record<string, string> = {}) {
    const store = await this.resolveMerchantStore(storeId, actor);
    return this.listStoredDiscounts(store.id, query, query.type);
  }

  async resolveMerchantStore(storeId: string, actor: { id?: string; merchantId?: string; storeId?: string } | undefined) {
    if (!actor?.id || !actor.merchantId) throw new ForbiddenException('A merchant login token is required');
    // Match the merchant/vendor APIs: resolve the requested store through the
    // repository, then compare its merchant identity using UUID/code aliases.
    const store = await this.merchants.getStoreById(storeId);
    if (!store || !(await this.merchants.storeMatchesMerchant(store, actor.merchantId))) {
      throw new ForbiddenException('Store does not belong to the authenticated merchant');
    }
    if (String(store.status).trim().toUpperCase() !== 'ACTIVE') {
      throw new ForbiddenException('Store is currently inactive');
    }
    return { id: store.id };
  }

  async listByType(storeId: string, type: string, role?: string, query: Record<string, string> = {}) {
    const group = this.discountGroup(type);
    const response = await this.list(storeId, role, query);
    return {
      data: Array.isArray(response?.data?.[group]) ? response.data[group] : [],
      ...(response?.pagination ? { pagination: response.pagination } : {}),
    };
  }

  async getById(storeId: string, type: string, id: string, role?: string) {
    this.requireDiscountRole(role);
    const group = this.discountGroup(type);
    const payload = await this.readDiscountPayload(storeId);
    const record = (payload[group] ?? []).find((item: any) => this.discountMatchesId(item, id));
    if (!record) throw new NotFoundException(`Discount '${id}' not found for type '${group}'`);
    return record;
  }

  async listRules(storeId: string, role?: string, productId?: string, sessionStoreId?: string) {
    this.assertDiscountRulesReader(role, storeId, sessionStoreId);
    const store = await this.merchants.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const payload = await this.readDiscountPayload(store.id);
    return mapDiscountRules(payload, productId);
  }

  async applyToOrder(storeId: string, orderId: string, body: Record<string, unknown>, role?: string) {
    await this.requireDiscountStore(storeId, role);
    throw new BadRequestException('Apply discounts through the local order API');
  }

  async removeFromOrder(storeId: string, orderId: string, body: Record<string, unknown>, role?: string) {
    await this.requireDiscountStore(storeId, role);
    throw new BadRequestException('Remove discounts through the local order API');
  }

  async productsByIds(storeId: string, body: Record<string, unknown>, role?: string) {
    const store = await this.requireDiscountStore(storeId, role);
    const ids = this.requestedProductIds(body);
    if (!ids.length) return { success: true, data: [] };
    const rows = await this.merchants.requireDataSource().query(
      `SELECT id::text AS id,name,sku,product_type AS type,regular_price::text AS regular_price,
              sale_price::text AS sale_price,COALESCE(sale_price,regular_price)::text AS price,payload
         FROM public.store_product_items
        WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false AND id::text=ANY($2::text[])
        ORDER BY name,id`, [store.id, ids]);
    return { success: true, data: rows };
  }

  async create(storeId: string, input: Record<string, any>, role?: string) {
    const store = await this.requireDiscountStore(storeId, role);
    const group = this.discountGroup(input.type);
    this.validateCreateInput(group, input);
    await this.validateDiscountProductReferences(store.id, input);
    await this.validateDiscountPrice(storeId, group, input);
    await this.assertDiscountIsUnique(store.id, group, input);
    if (group === 'multipack') await this.assertMultipackRuleIsUnique(store.id, input);
    const body = this.toDiscountRecord({ ...input, type: group });
    const id = randomUUID();
    const record = this.canonicalizeRequestRecord({ ...input, ...body, id, type: group });
    await this.saveDiscount(store.id, group, record);
    const saved = await this.readDiscountPayload(store.id);
    if (!(saved[group] ?? []).some((item: Record<string, unknown>) => this.discountMatchesId(item, id))) {
      throw new ServiceUnavailableException('Discount could not be verified in store_discounts');
    }
    return { success: true, message: group === 'multipack' ? 'Multipack discount saved successfully.' : 'Discount created successfully.', id, discount_id: id };
  }

  async update(storeId: string, type: string, id: string, input: Record<string, any>, role?: string) {
    const store = await this.requireDiscountStore(storeId, role);
    const group = this.discountGroup(type);
    const previous = await this.findStoredDiscount(store.id, group, id);
    const merged = { ...previous, ...input, type: group };
    if (input.product_id !== undefined && input.main_product_id === undefined) merged.main_product_id = input.product_id;
    if (input.main_product_id !== undefined && input.product_id === undefined) merged.product_id = input.main_product_id;
    if (input.product_ids !== undefined && input.discount_product_ids === undefined) merged.discount_product_ids = input.product_ids;
    if (input.discount_product_ids !== undefined && input.product_ids === undefined) merged.product_ids = input.discount_product_ids;
    if (input.required_product_ids !== undefined && input.required_products === undefined) merged.required_products = input.required_product_ids;
    if (input.required_products !== undefined && input.required_product_ids === undefined) merged.required_product_ids = input.required_products;
    if (input.required_product_id !== undefined && input.required_product_ids === undefined && input.required_products === undefined) {
      merged.required_product_ids = [input.required_product_id];
      merged.required_products = [input.required_product_id];
    }
    if (group === 'mix_match') {
      const requiredIds = this.requiredProductIds(merged);
      if (requiredIds !== undefined) {
        if (requiredIds.length !== 1) throw new BadRequestException('Mix-and-match discounts require exactly one required product');
        merged.product_id = requiredIds[0];
        merged.main_product_id = requiredIds[0];
      }
    }
    if (input.quantity !== undefined && input.qty === undefined) merged.qty = input.quantity;
    if (input.required_quantity !== undefined && input.qty === undefined && input.quantity === undefined) merged.qty = input.required_quantity;
    this.validateCreateInput(group, merged);
    await this.validateDiscountProductReferences(store.id, merged);
    await this.validateDiscountPrice(storeId, group, merged);
    await this.assertDiscountIsUnique(store.id, group, merged, [id]);
    if (group === 'multipack') await this.assertMultipackRuleIsUnique(store.id, merged, [id]);
    const body = this.toDiscountRecord(merged);
    const record = this.canonicalizeRequestRecord({ ...previous, ...merged, ...body, id, type: group });
    await this.saveDiscount(store.id, group, record, id);
    return { success: true, message: group === 'multipack' ? 'Multipack discount updated successfully.' : 'Discount updated successfully.', id, discount_id: id };
  }

  async remove(storeId: string, type: string, id: string, role?: string) {
    const store = await this.requireDiscountStore(storeId, role);
    const group = this.discountGroup(type);
    await this.findStoredDiscount(store.id, group, id);
    await this.removeDiscount(store.id, group, id);
    return { success: true, message: 'Discount deleted successfully', id, type: group };
  }

  private discountGroup(type: string): 'auto' | 'mix_match' | 'multipack' {
    const groups: Record<string, 'auto' | 'mix_match' | 'multipack'> = {
      auto: 'auto', mix_match: 'mix_match', multipack: 'multipack',
    };
    const group = groups[type];
    if (!group) throw new BadRequestException('type must be auto, mix_match, or multipack');
    return group;
  }

  private validateCreateInput(group: 'auto' | 'mix_match' | 'multipack', input: Record<string, any>) {
    if (group !== 'multipack' && !this.discountName(input)?.trim()) {
      throw new BadRequestException('code is required');
    }
    if (group === 'mix_match') {
      const requiredIds = this.requiredProductIds(input);
      if (requiredIds !== undefined && requiredIds.length !== 1) {
        throw new BadRequestException('Mix-and-match discounts require exactly one required product');
      }
      if (requiredIds?.length === 1 && input.product_id === undefined && input.main_product_id === undefined) {
        input.product_id = requiredIds[0];
      }
    }
    if (group === 'multipack') {
      const productId = input.product_id ?? input.main_product_id;
      const quantity = input.qty ?? input.quantity ?? input.required_quantity;
      if (!this.isUuid(productId)) throw new BadRequestException('product_id must be a store_product_items UUID for multipack discounts');
      if (!this.isPositiveInteger(quantity)) throw new BadRequestException('qty must be a positive integer for multipack discounts');
    }
  }

  private isPositiveInteger(value: unknown) {
    const number = Number(value);
    return value !== undefined && value !== null && String(value).trim() !== '' && Number.isInteger(number) && number > 0;
  }

  private isUuid(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
  }

  private requestedProductIds(body: Record<string, unknown>): string[] {
    const raw = body.ids ?? body.product_ids ?? body.productIds ?? body.products ?? [];
    const values = Array.isArray(raw) ? raw : [raw];
    return [...new Set(values.map(value => String(value ?? '').trim()).filter(value => this.isUuid(value)))];
  }

  private async validateDiscountProductReferences(storeId: string, input: Record<string, any>) {
    const values = [
      input.product_id, input.main_product_id, input.productId,
      ...(Array.isArray(input.product_ids) ? input.product_ids : []),
      ...(Array.isArray(input.discount_product_ids) ? input.discount_product_ids : []),
      ...(Array.isArray(input.required_product_ids) ? input.required_product_ids : []),
      ...(Array.isArray(input.required_products) ? input.required_products : []),
      input.required_product_id,
    ].filter(value => value !== undefined && value !== null && String(value).trim() !== '');
    const ids = [...new Set(values.map(value => String(value).trim()))];
    if (ids.some(id => !this.isUuid(id))) throw new BadRequestException('Discount product IDs must be store_product_items UUIDs');
    if (!ids.length) return;
    const rows = await this.merchants.requireDataSource().query(
      `SELECT id::text AS id FROM public.store_product_items
        WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false AND id::text=ANY($2::text[])
       UNION
       SELECT variation->>'id' AS id FROM public.store_product_items catalog
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(catalog.payload->'variations')='array' THEN catalog.payload->'variations' ELSE '[]'::jsonb END) variation
        WHERE catalog.store_id=$1::uuid AND COALESCE(catalog.is_deleted,false)=false AND variation->>'id'=ANY($2::text[])`, [storeId, ids]);
    const found = new Set(rows.map((row: { id: string }) => row.id));
    const missing = ids.filter(id => !found.has(id));
    if (missing.length) throw new BadRequestException(`Discount products are not present in store_product_items: ${missing.join(', ')}`);
  }

  /** Validate fixed-price offers against the store_product_items catalog. */
  private async validateDiscountPrice(storeId: string, group: 'auto' | 'mix_match' | 'multipack', input: Record<string, any>) {
    const discountType = String(input.discount_type ?? '').toLowerCase();
    // Multipack percentages are percentages off the qualifying pack subtotal;
    // only fixed-price multipacks need to be compared with the catalog price.
    if (group === 'multipack' && ['percent', 'percentage'].includes(discountType)) {
      const percentage = Number(input.amount);
      if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
        throw new BadRequestException('Multipack percentage amount must be between 0 and 100');
      }
      return;
    }
    if (!['price', 'fixed_item'].includes(discountType) && group !== 'multipack') return;
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new BadRequestException('amount must be a valid discount price');

    let ids: string[];
    if (group === 'mix_match') ids = (this.discountProductIds(input) ?? []).map(String);
    else ids = [String(input.product_id ?? input.main_product_id ?? '')].filter(id => this.isUuid(id));
    if (!ids.length) throw new BadRequestException('A product is required to validate the discount price');

    const rows = await this.merchants.requireDataSource().query(
      `SELECT id::text AS id,COALESCE(sale_price,regular_price)::text AS price
         FROM public.store_product_items
        WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false AND id::text=ANY($2::text[])
       UNION ALL
       SELECT variation->>'id' AS id,
              COALESCE(NULLIF(variation->>'sale_price',''),NULLIF(variation->>'regular_price',''),NULLIF(variation->>'price','')) AS price
         FROM public.store_product_items catalog
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(catalog.payload->'variations')='array' THEN catalog.payload->'variations' ELSE '[]'::jsonb END) variation
        WHERE catalog.store_id=$1::uuid AND COALESCE(catalog.is_deleted,false)=false AND variation->>'id'=ANY($2::text[])`,
      [storeId, ids],
    );
    const products = new Map(rows.map((row: { id: string; price: string | null }) => [String(row.id), row.price === null ? NaN : Number(row.price)]));
    const missing = ids.filter(id => !products.has(id));
    if (missing.length) throw new BadRequestException(`Products not found in store catalog: ${missing.join(', ')}`);
    const invalid = ids.filter(id => !Number.isFinite(products.get(id)) || Number(products.get(id)) < 0);
    if (invalid.length) throw new BadRequestException(`Product price is missing for: ${invalid.join(', ')}`);
    const productPrice = ids.reduce((total, id) => total + Number(products.get(id)), 0)
      * (group === 'multipack' ? Number(input.qty ?? input.quantity ?? input.required_quantity ?? 1) : 1);
    if (amount >= productPrice) throw new BadRequestException(`Discount price must be lower than the product price (${productPrice.toFixed(2)})`);
  }

  private toDiscountRecord(input: Record<string, any>) {
    const type = this.discountGroup(input.type);
    const commonFields = ['discount_type', 'amount', 'date_starts', 'date_expires'];
    const typeFields: Record<typeof type, string[]> = {
      auto: ['code', 'minimum_amount', 'maximum_amount', 'min_qty', 'max_qty', 'product_ids', 'usage_limit', 'usage_count',
        'product_id', 'pinaka_discount_auto_apply'],
      mix_match: ['code', 'minimum_amount', 'maximum_amount', 'min_qty', 'max_qty', 'usage_limit', 'usage_count',
        'product_id', 'main_product_id', 'discount_product_ids', 'required_product_ids', 'required_product_id', 'required_products'],
      multipack: ['code', 'usage_limit', 'usage_count', 'product_id', 'main_product_id', 'qty', 'quantity', 'required_quantity'],
    };
    const allowed = [...commonFields, ...typeFields[type]];
    const output: Record<string, any> = { type };
    for (const key of allowed) if (input[key] !== undefined) output[key] = input[key];
    if (type === 'multipack' && ['percent', 'percentage'].includes(String(output.discount_type ?? '').toLowerCase())) {
      // Store percentage multipacks in one canonical form.
      output.discount_type = 'percent';
    }
    for (const [snakeCase, camelCase] of [['usage_limit', 'usageLimit'], ['usage_count', 'usageCount']] as const) {
      if (output[snakeCase] === undefined && input[camelCase] !== undefined) {
        output[snakeCase] = input[camelCase];
      }
    }
    const mainProductId = input.main_product_id ?? input.product_id;
    if (mainProductId !== undefined) {
      // Preserve both product field aliases used by existing clients.
      output.product_id = mainProductId;
      output.main_product_id = mainProductId;
    }
    if (type === 'mix_match') {
      const productIds = this.discountProductIds(input);
      if (productIds !== undefined) output.discount_product_ids = productIds;
    }
    const requiredProductIds = type === 'mix_match' ? this.requiredProductIds(input) : undefined;
    if (requiredProductIds !== undefined) {
      output.required_product_ids = requiredProductIds;
      output.required_products = requiredProductIds;
      // The reference mix-and-match API persists its required/trigger product as product_id.
      if (output.type === 'mix_match' && requiredProductIds.length === 1 && output.product_id === undefined) {
        output.product_id = requiredProductIds[0];
        output.main_product_id = requiredProductIds[0];
      }
    }
    const quantity = type === 'multipack' ? input.qty ?? input.quantity ?? input.required_quantity : undefined;
    if (quantity !== undefined) {
      const numericQuantity = Number(quantity);
      if (!Number.isInteger(numericQuantity) || numericQuantity < 1) {
        throw new BadRequestException('qty must be a positive integer');
      }
      output.qty = numericQuantity;
      output.quantity = numericQuantity;
    }
    const dateStarts = input.date_starts ?? input.date_start ?? input.start_date ?? input.startDate;
    const dateExpires = input.date_expires ?? input.date_expire ?? input.expiry_date ?? input.expiryDate;
    if (dateStarts !== undefined) output.date_starts = dateStarts;
    if (dateExpires !== undefined) output.date_expires = dateExpires;
    return output;
  }

  private discountProductIds(input: Record<string, any>): Array<string | number> | undefined {
    const candidates = ['discount_product_ids', 'product_ids'];
    const supplied = candidates
      .filter(key => input[key] !== undefined)
      .map(key => ({ key, value: input[key] }));
    if (!supplied.length && input.product_id !== undefined) supplied.push({ key: 'product_id', value: input.product_id });
    if (!supplied.length) return undefined;

    const normalized = supplied.map(({ key, value }) => {
      if (key === 'product_id' && !Array.isArray(value)) return [value];
      if (!Array.isArray(value)) throw new BadRequestException(`${key} must be an array of product IDs`);
      return value;
    });
    const productIds = normalized[0];
    const ids = productIds.map(value => {
      if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === '') {
        throw new BadRequestException('Product IDs must be non-empty strings or numbers');
      }
      return String(value).trim();
    });
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('Duplicate product IDs are not allowed');
    }

    // Requests may include equivalent aliases. Reject conflicting aliases rather than
    // silently choosing a different product set than the caller intended.
    for (const aliasIds of normalized.slice(1)) {
      const next = aliasIds.map(value => String(value).trim());
      if (new Set(next).size !== next.length) {
        throw new BadRequestException('Duplicate product IDs are not allowed');
      }
      if (next.length !== ids.length || next.some((value, index) => value !== ids[index])) {
        throw new BadRequestException('product_id, product_ids, and discount_product_ids must contain the same product IDs');
      }
    }
    return productIds;
  }

  private requiredProductIds(input: Record<string, any>): Array<string | number> | undefined {
    const supplied = ['required_product_ids', 'required_products']
      .filter(key => input[key] !== undefined)
      .map(key => ({ key, value: input[key] }));
    if (!supplied.length && input.required_product_id !== undefined) {
      supplied.push({ key: 'required_product_id', value: input.required_product_id });
    }
    if (!supplied.length) return undefined;
    const lists = supplied.map(({ key, value }) => {
      const values = key === 'required_product_id' && !Array.isArray(value) ? [value] : value;
      if (!Array.isArray(values)) throw new BadRequestException(`${key} must be an array of product IDs`);
      return values;
    });
    const ids = lists[0].map(value => {
      if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === '') {
        throw new BadRequestException('Required product IDs must be non-empty strings or numbers');
      }
      return String(value).trim();
    });
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Duplicate required product IDs are not allowed');
    for (const values of lists.slice(1)) {
      const aliasIds = values.map(value => String(value).trim());
      if (new Set(aliasIds).size !== aliasIds.length) throw new BadRequestException('Duplicate required product IDs are not allowed');
      if (aliasIds.length !== ids.length || aliasIds.some((value, index) => value !== ids[index])) {
        throw new BadRequestException('required_product_ids and required_products must contain the same product IDs');
      }
    }
    return lists[0];
  }

  private async assertDiscountIsUnique(
    storeId: string,
    group: string,
    input: Record<string, any>,
    excludedIds: string[] = [],
  ) {
    // Multipack has no name/code in the reference API; its unique key is product + qty.
    if (group === 'multipack') return;
    const name = this.discountName(input);
    if (!name?.trim()) throw new BadRequestException('code is required');
    const normalizedName = this.normalizeDiscountName(name);
    const localPayload = await this.readDiscountPayload(storeId);
    const records: Record<string, any>[] = Array.isArray(localPayload[group]) ? localPayload[group] : [];
    const excluded = new Set(excludedIds.map(String));
    const duplicate = records.find(record => {
      const existingName = this.discountName(record);
      return existingName !== undefined && this.normalizeDiscountName(existingName) === normalizedName
        && ![...excluded].some(id => this.discountMatchesId(record, id));
    });
    if (duplicate) throw new ConflictException(`A ${group} discount named '${name}' already exists`);
  }

  private normalizeDiscountName(value: string) {
    return value.trim().normalize('NFKC').toLocaleLowerCase();
  }

  private async assertMultipackRuleIsUnique(
    storeId: string,
    input: Record<string, any>,
    excludedIds: string[] = [],
  ) {
    const ids: unknown[] = [input.product_id ?? input.main_product_id ?? input.productId];
    const quantity = Number(input.qty ?? input.quantity ?? input.required_quantity);
    if (!this.isUuid(ids[0]) || !Number.isInteger(quantity) || quantity < 1) {
      throw new BadRequestException('Multipack discounts require a product UUID and positive integer qty');
    }
    const localPayload = await this.readDiscountPayload(storeId);
    const records: Record<string, any>[] = Array.isArray(localPayload.multipack) ? localPayload.multipack : [];
    const excluded = new Set(excludedIds.map(String));
    for (const productId of ids) {
      const duplicate = records.find(record =>
        String(record.product_id ?? record.productId ?? '') === String(productId)
        && Number(record.qty ?? record.quantity ?? record.required_quantity) === quantity
        && ![...excluded].some(id => this.discountMatchesId(record, id)),
      );
      if (duplicate) throw new ConflictException(`A multipack discount already exists for product '${productId}' and quantity ${quantity}`);
    }
  }

  private discountName(record: Record<string, any>): string | undefined {
    const name = record.code ?? record.discount_code ?? record.discount_name ?? record.discountName ?? record.name ?? record.title;
    return typeof name === 'string' ? name : undefined;
  }

  private canonicalizeRecord(record: Record<string, any>) {
    const canonical = { ...record };
    // The custom commerce endpoint has returned both external commerce snake_case
    // fields and camelCase fields over time. Keep the stored/API shape aligned
    // with the snake_case names used by discount updates and consumers.
    if (canonical.usage_limit === undefined && canonical.usageLimit !== undefined) {
      canonical.usage_limit = canonical.usageLimit;
    }
    if (canonical.usage_count === undefined && canonical.usageCount !== undefined) {
      canonical.usage_count = canonical.usageCount;
    }
    delete canonical.usageLimit;
    delete canonical.usageCount;
    if (canonical.start_date === undefined) {
      canonical.start_date = canonical.date_starts ?? canonical.date_start ?? canonical.startDate;
    }
    if (canonical.expiry_date === undefined) {
      canonical.expiry_date = canonical.date_expires ?? canonical.date_expire ?? canonical.expiryDate;
    }
    // In the reference mix-and-match API the required/trigger product is persisted
    // as product_id, while the discounted products use discount_product_ids.
    if (canonical.type === 'mix_match' && canonical.required_product_ids === undefined && canonical.product_id !== undefined) {
      canonical.required_product_ids = [canonical.product_id];
    }
    for (const alias of ['date_starts', 'date_start', 'startDate', 'date_expires', 'date_expire', 'expiryDate']) {
      delete canonical[alias];
    }
    delete canonical.pchId;
    delete canonical.wordpressId;
    delete canonical.syncStatus;
    return canonical;
  }

  private canonicalizeRequestRecord(record: Record<string, any>) {
    const canonical = { ...record };
    const dateStarts = canonical.date_starts ?? canonical.date_start ?? canonical.start_date ?? canonical.startDate;
    const dateExpires = canonical.date_expires ?? canonical.date_expire ?? canonical.expiry_date ?? canonical.expiryDate;
    if (dateStarts !== undefined) canonical.start_date = dateStarts;
    if (dateExpires !== undefined) canonical.expiry_date = dateExpires;
    for (const alias of ['date_starts', 'date_start', 'startDate', 'date_expires', 'date_expire', 'expiryDate']) {
      delete canonical[alias];
    }
    delete canonical.pchId;
    delete canonical.wordpressId;
    delete canonical.syncStatus;
    return canonical;
  }

  private async listStoredDiscounts(storeId: string, query: Record<string, string>, type?: string) {
    const payload = await this.readDiscountPayload(storeId);
    const grouped = {
      auto: Array.isArray(payload?.auto) ? payload.auto : [],
      mix_match: Array.isArray(payload?.mix_match) ? payload.mix_match : [],
      multipack: Array.isArray(payload?.multipack) ? payload.multipack : [],
    };
    const page = Math.max(1, Number(query.page) || 1);
    const perPage = Math.max(1, Number(query.per_page) || 100);
    const total = grouped.auto.length + grouped.mix_match.length + grouped.multipack.length;
    const data = page === 1 ? grouped : { auto: [], mix_match: [], multipack: [] };
    const pagination = {
      page,
      per_page: perPage,
      total,
      total_pages: total > 0 ? 1 : 0,
      has_more: false,
    };
    if (!type) return { data, pagination };
    const group = this.discountGroup(type);
    return { data: data[group], pagination };
  }

  private async findStoredDiscount(storeId: string, group: string, id: string) {
    const payload = await this.readDiscountPayload(storeId);
    const discount = (payload[group] ?? []).find((item: any) => this.discountMatchesId(item, id));
    if (!discount) throw new NotFoundException(`Discount '${id}' not found for type '${group}'`);
    return discount;
  }

  private discountMatchesId(record: Record<string, any>, id: string) {
    return [record.id, record.pchId, record.wordpressId]
      .some(candidate => candidate !== undefined && candidate !== null && String(candidate) === id);
  }

  private async readDiscountPayload(storeId: string) {
    const [row] = await this.merchants.requireDataSource().query(
      'SELECT payload FROM public.store_discounts WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false', [storeId]);
    return row?.payload ?? { auto: [], mix_match: [], multipack: [] };
  }

  private async saveDiscount(storeId: string, group: string, record: any, replaceId?: string) {
    await this.merchants.requireDataSource().transaction(async manager => {
      const [row] = await manager.query('SELECT payload FROM public.store_discounts WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false FOR UPDATE', [storeId]);
      const payload = row?.payload ?? { auto: [], mix_match: [], multipack: [] };
      const records = Array.isArray(payload[group]) ? payload[group] : [];
      const index = replaceId ? records.findIndex((item: any) => this.discountMatchesId(item, replaceId)) : -1;
      if (index >= 0) {
        const current = records[index];
        const currentUsed = Math.max(Number(current?.usage_count ?? current?.usageCount ?? 0), 0);
        record.pch_used_order_ids = Array.isArray(current?.pch_used_order_ids) ? current.pch_used_order_ids : [];
        if (current?.pch_used_applications_by_order
          && typeof current.pch_used_applications_by_order === 'object') {
          record.pch_used_applications_by_order = current.pch_used_applications_by_order;
        }
        // Once a local snapshot exists, PCH is authoritative. A stale or
        // divergent commerce count must not replace the PCH value.
        record.usage_count = currentUsed;
        record.usageCount = currentUsed;
        record.pch_usage_sync_pending = current?.pch_usage_sync_pending === true
          || record.pch_usage_sync_pending === true;
        records[index] = record;
      } else records.push(record);
      payload[group] = records;
      await this.writeDiscountSnapshot(manager, storeId, payload);
    });
  }

  private async removeDiscount(storeId: string, group: string, id: string) {
    await this.merchants.requireDataSource().transaction(async manager => {
      const [row] = await manager.query('SELECT payload FROM public.store_discounts WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false FOR UPDATE', [storeId]);
      const payload = row?.payload ?? { auto: [], mix_match: [], multipack: [] };
      payload[group] = (payload[group] ?? []).filter((item: any) => !this.discountMatchesId(item, id));
      await this.writeDiscountSnapshot(manager, storeId, payload);
    });
  }

  private async writeDiscountSnapshot(manager: EntityManager, storeId: string, payload: Record<string, any[]>) {
    const canonicalPayload: Record<string, any[]> = {};
    for (const group of ['auto', 'mix_match', 'multipack']) {
      canonicalPayload[group] = (Array.isArray(payload[group]) ? payload[group] : [])
        .map(record => this.canonicalizeRecord(record));
    }
    // Serialize snapshot writes per store, then update or insert without assuming a
    // particular unique-index definition on existing installations.
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [storeId]);
    const updated = await manager.query(
      `UPDATE public.store_discounts
          SET payload=$2::jsonb,updated_at=now(),is_deleted=false
        WHERE store_id=$1::uuid
        RETURNING id`,
      [storeId, JSON.stringify(canonicalPayload)],
    );
    const updatedRows = Array.isArray(updated[0]) ? updated[0] : updated;
    if (!updatedRows.length) {
      await manager.query(
        `INSERT INTO public.store_discounts (store_id,payload) VALUES ($1::uuid,$2::jsonb)`,
        [storeId, JSON.stringify(canonicalPayload)],
      );
    }
  }

  async syncStoreDiscountsFromWordPress(_params: { storeId: string; wordpressUrl: string; wordpressJwt: string }) {
    throw new BadRequestException('External discount synchronization is disabled; manage discounts locally');
  }

  private async requireDiscountStore(storeId: string, role?: string) {
    this.requireDiscountRole(role);
    const store = await this.merchants.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    return { id: store.id, merchantId: store.merchantId };
  }

  private requireDiscountRole(role?: string) {
    const normalizedRole = String(role ?? '').trim().toUpperCase();
    if (process.env.SKIP_AUTH !== 'true' && !['OWNER', 'ADMIN', 'ADMINISTRATOR', 'MERCHANT_ADMIN'].includes(normalizedRole)) {
      throw new ForbiddenException('Only owners or store administrators can manage discount rules');
    }
  }

  private assertDiscountRulesReader(role: string | undefined, storeId: string, sessionStoreId?: string) {
    if (process.env.SKIP_AUTH === 'true') return;
    const normalizedRole = String(role ?? '').trim().toUpperCase();
    if (['OWNER', 'ADMIN', 'ADMINISTRATOR', 'MERCHANT_ADMIN'].includes(normalizedRole)) {
      if (['ADMIN', 'ADMINISTRATOR', 'MERCHANT_ADMIN'].includes(normalizedRole) && sessionStoreId && sessionStoreId !== storeId) {
        throw new ForbiddenException('Store administrators can access discounts only for their assigned store');
      }
      return;
    }
    if (sessionStoreId && sessionStoreId === storeId) return;
    throw new ForbiddenException('Discount rules can be read only for the signed-in store');
  }

}

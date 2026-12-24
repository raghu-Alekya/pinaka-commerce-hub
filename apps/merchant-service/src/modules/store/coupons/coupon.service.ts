import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { postgresConnectionOptions } from '@pinaka-delivery-hub/database';
import { CouponInputDto } from './coupon.dto';
import { StoreCouponEntity } from './store-coupon.entity';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class CouponService implements OnModuleInit {
  private dataSource?: DataSource;
  private repo?: Repository<StoreCouponEntity>;

  async onModuleInit() {
    try {
      this.dataSource = new DataSource({ ...postgresConnectionOptions([StoreCouponEntity]), synchronize: true });
      await this.dataSource.initialize();
      await this.dataSource.query(`ALTER TABLE public.store_coupons ADD COLUMN IF NOT EXISTS coupon_metadata jsonb`);
      await this.dataSource.query(`ALTER TABLE public.store_coupons
        ADD COLUMN IF NOT EXISTS created_by uuid,
        ADD COLUMN IF NOT EXISTS updated_by uuid,
        ADD COLUMN IF NOT EXISTS deleted_by uuid`);
      await this.dataSource.query(`
        DO $$ DECLARE constraint_kind "char"; BEGIN
          SELECT c.contype INTO constraint_kind FROM pg_constraint c
           WHERE c.conrelid='public.store_coupons'::regclass AND c.conname='uq_store_coupons_store_code';
          IF constraint_kind='u' THEN ALTER TABLE public.store_coupons DROP CONSTRAINT uq_store_coupons_store_code; END IF;
        END $$;
      `);
      await this.dataSource.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_store_coupons_store_code
        ON public.store_coupons (store_id,code) WHERE deleted_at IS NULL`);
      this.repo = this.dataSource.getRepository(StoreCouponEntity);
    } catch (error: any) {
      console.error(`[Merchant Service Coupons] Database initialization failed: ${error.message}`);
    }
  }

  async create(input: CouponInputDto, actorId?: string) {
    const repo = this.repository();
    await this.validateOwner(input.merchantId, input.storeId);
    await this.validateReferences(input.storeId, input);
    await this.assertCodeAvailable(input.storeId, input.code);
    const coupon = repo.create({
      ...this.fromInput(input),
      createdBy: actorId ?? null,
    });
    return repo.save(coupon);
  }

  async update(id: string, input: CouponInputDto, actorId?: string) {
    const coupon = await this.get(id);
    if (coupon.merchantId !== input.merchantId || coupon.storeId !== input.storeId) {
      throw new BadRequestException('A coupon cannot be moved to another merchant or store');
    }
    await this.validateReferences(input.storeId, input);
    await this.assertCodeAvailable(input.storeId, input.code, id);
    const localInput = {
      ...input,
      requiredProductIds: input.requiredProductIds ?? coupon.requiredProductIds,
      meta_data: input.meta_data ?? coupon.couponMetadata?.meta_data as Record<string, unknown>[] | undefined,
    };
    Object.assign(coupon, this.fromInput(localInput), {
      deletedAt: null,
      updatedBy: actorId ?? coupon.updatedBy ?? null,
    });
    return this.repository().save(coupon);
  }

  async get(id: string) {
    const coupon = await this.repository().findOne({ where: { id } });
    if (!coupon) throw new NotFoundException(`Coupon '${id}' was not found`);
    return coupon;
  }

  async list(merchantId: string, storeId: string, page = 1, perPage = 25, includeDeleted = false) {
    await this.validateOwner(merchantId, storeId);
    page = Math.max(1, page);
    perPage = Math.min(100, Math.max(1, perPage));
    const qb = this.repository().createQueryBuilder('coupon')
      .where('coupon.merchant_id = :merchantId AND coupon.store_id = :storeId', { merchantId, storeId })
      .andWhere('LEFT(coupon.code, LENGTH(:excludedCodePrefix)) <> :excludedCodePrefix', { excludedCodePrefix: 'merchant_discount_' });
    if (!includeDeleted) qb.andWhere('coupon.deleted_at IS NULL');
    const [coupons, total] = await qb.orderBy('coupon.updated_at', 'DESC')
      .skip((page - 1) * perPage).take(perPage).getManyAndCount();
    const employeeIds = [...new Set(coupons.flatMap(coupon => [coupon.createdBy, coupon.updatedBy, coupon.deletedBy]).filter((id): id is string => !!id))];
    const employeeNames = new Map<string, string>();
    if (employeeIds.length) {
      const employees: Array<{ id: string; user_id: string | null; name: string }> = await this.repository().manager.query(
        `SELECT id::text AS id, user_id::text AS user_id, trim(concat_ws(' ', first_name, last_name)) AS name
           FROM public.employees WHERE id::text = ANY($1::text[]) OR user_id::text = ANY($1::text[])`, [employeeIds]);
      for (const employee of employees) {
        employeeNames.set(employee.id, employee.name || '');
        if (employee.user_id) employeeNames.set(employee.user_id, employee.name || '');
      }
    }
    for (const coupon of coupons) {
      (coupon as any).createdByName = coupon.createdBy ? employeeNames.get(coupon.createdBy) ?? null : null;
      (coupon as any).updatedByName = coupon.updatedBy ? employeeNames.get(coupon.updatedBy) ?? null : null;
      (coupon as any).deletedByName = coupon.deletedBy ? employeeNames.get(coupon.deletedBy) ?? null : null;
    }
    return { coupons, total, page, perPage };
  }

  async merchantIdForStore(storeId: string): Promise<string> {
    const rows: Array<{ merchant_id: string }> = await this.repository().manager.query(
      `SELECT merchant_id::text AS merchant_id
         FROM public.stores
        WHERE id = $1::uuid AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [storeId],
    );
    if (!rows[0]) throw new NotFoundException(`Store '${storeId}' was not found`);
    return rows[0].merchant_id;
  }

  async remove(id: string, actorId?: string) {
    const coupon = await this.get(id);
    coupon.deletedAt ||= new Date();
    coupon.deletedBy = actorId ?? coupon.deletedBy ?? null;
    return this.repository().save(coupon);
  }

  async retry(id: string) {
    const coupon = await this.get(id);
    return this.repository().save(coupon);
  }

  // Kept for API compatibility. Coupons are now local records; sync does not
  // connect to or import from an external commerce platform.
  async synchronize(storeId: string, merchantId?: string) {
    const [store] = await this.repository().manager.query(
      'SELECT merchant_id AS "merchantId" FROM public.stores WHERE id=$1::uuid AND COALESCE(is_deleted,false)=false', [storeId]);
    if (!store) throw new NotFoundException(`Store '${storeId}' was not found`);
    if (merchantId && merchantId !== store.merchantId) throw new BadRequestException('Store does not belong to the supplied merchant');
    const [result] = await this.repository().manager.query(
      'SELECT count(*)::int AS count FROM public.store_coupons WHERE store_id=$1::uuid AND deleted_at IS NULL', [storeId]);
    return { storeId, merchantId: store.merchantId, localOnly: true, couponCount: Number(result?.count ?? 0), synchronizedAt: new Date().toISOString() };
  }

  private async assertCodeAvailable(storeId: string, code: string, excludedId?: string) {
    const duplicate = await this.repository().createQueryBuilder('coupon')
      .where('coupon.store_id=:storeId AND LOWER(TRIM(coupon.code))=:code', { storeId, code: this.code(code) })
      .andWhere('coupon.deleted_at IS NULL')
      .getOne();
    if (duplicate && duplicate.id !== excludedId) throw new ConflictException('Coupon code already exists for this store');
  }

  private async validateOwner(merchantId: string, storeId: string) {
    const rows = await this.repository().manager.query(
      'SELECT 1 FROM public.stores WHERE id=$1::uuid AND merchant_id=$2::uuid AND COALESCE(is_deleted,false)=false', [storeId, merchantId]);
    if (!rows.length) throw new BadRequestException('Store does not belong to the supplied merchant');
  }

  private async validateReferences(storeId: string, input: CouponInputDto) {
    const productIds = [...new Set([...(input.productIds || []), ...(input.excludedProductIds || []), ...(input.requiredProductIds || [])].map(String))];
    const categoryIds = [...new Set([...(input.productCategories || []), ...(input.excludedProductCategories || [])].map(String))];
    if ([...productIds, ...categoryIds].some(id => !UUID.test(id))) {
      throw new BadRequestException('Coupon product and category references must be UUIDs from this store catalog');
    }
    const manager = this.repository().manager;
    if (productIds.length) {
      const rows = await manager.query(
        `SELECT id::text AS id FROM public.store_product_items
          WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false AND id::text=ANY($2::text[])
         UNION
         SELECT variation->>'id' AS id FROM public.store_product_items catalog
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(catalog.payload->'variations')='array' THEN catalog.payload->'variations' ELSE '[]'::jsonb END) variation
          WHERE catalog.store_id=$1::uuid AND COALESCE(catalog.is_deleted,false)=false AND variation->>'id'=ANY($2::text[])`, [storeId, productIds]);
      const found = new Set(rows.map((row: { id: string }) => row.id));
      const missing = productIds.filter(id => !found.has(id));
      if (missing.length) throw new BadRequestException(`Coupon products are not present in store_product_items: ${missing.join(', ')}`);
    }
    if (categoryIds.length) {
      const rows = await manager.query(
        `SELECT id::text AS id FROM public.store_product_categories
         WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false AND id::text=ANY($2::text[])`, [storeId, categoryIds]);
      const found = new Set(rows.map((row: { id: string }) => row.id));
      const missing = categoryIds.filter(id => !found.has(id));
      if (missing.length) throw new BadRequestException(`Coupon categories are not present in store_product_categories: ${missing.join(', ')}`);
    }
  }

  private fromInput(input: CouponInputDto): Partial<StoreCouponEntity> {
    const expiry = input.dateExpires ? new Date(input.dateExpires) : null;
    if (expiry && Number.isNaN(expiry.getTime())) throw new BadRequestException('dateExpires must be a valid date');
    const previousMeta = Array.isArray(input.meta_data) ? input.meta_data : [];
    const requiredProductIds = (input.requiredProductIds || []).map(String);
    const generatedKeys = new Set<string>();
    if (input.requiredProductIds !== undefined) {
      generatedKeys.add('required_product_ids');
      generatedKeys.add('_required_product_ids');
    }
    if (input.generateCoupon !== undefined) generatedKeys.add('_pinaka_enable_generate_coupon');
    if (input.generateType !== undefined) generatedKeys.add('_pinaka_generate_coupon_type');
    if (input.generateLimit !== undefined) generatedKeys.add('_pinaka_generate_coupon_limit');
    const meta = previousMeta.filter((item: any) => !generatedKeys.has(String(item?.key)));
    if (input.requiredProductIds !== undefined) {
      meta.push({ key: 'required_product_ids', value: requiredProductIds });
      meta.push({ key: '_required_product_ids', value: requiredProductIds });
    }
    if (input.generateCoupon !== undefined) meta.push({ key: '_pinaka_enable_generate_coupon', value: input.generateCoupon ? 'yes' : 'no' });
    if (input.generateType) meta.push({ key: '_pinaka_generate_coupon_type', value: input.generateType });
    if (input.generateLimit != null) meta.push({ key: '_pinaka_generate_coupon_limit', value: input.generateLimit });
    return {
      merchantId: input.merchantId, storeId: input.storeId, code: this.code(input.code), amount: input.amount,
      discountType: input.discountType, description: input.description || '', dateExpires: expiry,
      individualUse: !!input.individualUse, productIds: (input.productIds || []).map(String),
      requiredProductIds,
      excludedProductIds: (input.excludedProductIds || []).map(String), usageLimit: input.usageLimit ?? null,
      usageLimitPerUser: input.usageLimitPerUser ?? null, limitUsageToXItems: input.limitUsageToXItems ?? null,
      freeShipping: !!input.freeShipping, productCategories: (input.productCategories || []).map(String),
      excludedProductCategories: (input.excludedProductCategories || []).map(String), excludeSaleItems: !!input.excludeSaleItems,
      minimumAmount: input.minimumAmount || '0', maximumAmount: input.maximumAmount || '0',
      emailRestrictions: input.emailRestrictions || [],
      ...(input.requiredProductIds !== undefined || input.meta_data !== undefined || input.generateCoupon !== undefined || input.generateType !== undefined || input.generateLimit !== undefined
        ? { couponMetadata: { meta_data: meta } } : {}),
    };
  }

  private code(value: string) { return String(value || '').trim().toLowerCase(); }
  private repository() { if (!this.repo) throw new ServiceUnavailableException('Coupon database is unavailable'); return this.repo; }
}

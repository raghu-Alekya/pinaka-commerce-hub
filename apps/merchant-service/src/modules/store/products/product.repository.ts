import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Not, Raw, Repository } from 'typeorm';
import { MerchantRepository } from '../../merchant/merchant.repository';
import { ProductEntity } from '../../../entities/product.entity';
import { ProductCategoryEntity } from '../../../entities/product-category.entity';
import { ProductTagEntity } from '../../../entities/product-tag.entity';
import { BulkUpdateProductsDto, CreateProductDto, UpdateProductDto } from './product.dto';
import { readPosConfigDocument } from '../../store-pos-configuration/store-pos-config-document';

type ProductSnapshot = (product: ProductEntity) => Promise<Record<string, unknown>>;

@Injectable()
export class ProductRepository {
  constructor(
    @Inject(MerchantRepository) 
    private readonly merchantRepository: MerchantRepository,
  ) {}

  private get repository() {
    return this.merchantRepository
      .requireDataSource()
      .getRepository(ProductEntity);
  }

  async create(storeId: string, dto: CreateProductDto, createdBy: string, snapshot?: ProductSnapshot) {
    if (dto.variations?.length && dto.type !== 'variable') {
      throw new BadRequestException('variations requires type variable');
    }
    dto = await this.ensureCatalogAttributes(storeId, dto) as CreateProductDto;
    dto = await this.ensureCatalogTaxonomies(storeId, dto) as CreateProductDto;
    const repository = this.repository;
    const sku = dto.sku?.trim() || null;
    await this.assertSkuAvailable(repository, storeId, sku);
    const slug = dto.slug || dto.name.normalize('NFKC').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    const variations = dto.variations?.map(variation => ({
      ...variation,
      status: variation.status ?? 'active',
      id: randomUUID(),
    }));
    const product = repository.create({
      storeId,
      createdBy,
      sku,
      name: dto.name,
      slug,
      productType: dto.type ?? 'simple',
      status: dto.status ?? 'active',
      regularPrice: dto.regular_price || '0',
      salePrice: dto.sale_price || null,
      payload: {
        ...dto,
        is_variant: dto.type === 'variable' ? 'Yes' : 'No',
        ...(dto.sku !== undefined ? { sku: sku ?? '' } : {}),
        ...(variations ? { variations } : {}),
      },
    });
    if (product.productType === 'simple' && snapshot) {
      product.id = randomUUID();
      product.createdAt = product.updatedAt = new Date();
      product.payload = await snapshot(product);
    }
    return this.saveProduct(repository, product);
  }

  async findOneBySku(storeId: string, sku: string) {
    return this.repository.findOne({
      where: {
        storeId,
        isDeleted: false,
        sku: Raw(column => `lower(btrim(${column})) = lower(:sku)`, { sku: sku.trim() }),
      },
    });
  }

  private async ensureCategoriesExist(storeId: string, terms?: Record<string, unknown>[]) {
    if (!terms?.length) return terms;
    const repository = this.merchantRepository.requireDataSource().getRepository(ProductCategoryEntity);
    const resolved: Record<string, unknown>[] = [];
    for (const term of terms) {
      if (term.id != null) {
        const existing = await repository.findOneBy({ id: String(term.id), storeId, isDeleted: false });
        if (!existing) throw new BadRequestException(`Category '${term.id}' does not belong to this store`);
        resolved.push({ ...term, id: existing.id, name: existing.categoryName, slug: existing.slug ?? '' });
        continue;
      }
      const name = String(term.name ?? '').trim();
      if (!name) continue;
      const path = Array.isArray(term.path) ? term.path.map(String).map(value => value.trim()).filter(Boolean) : [name];
      let parentId: string | null = null;
      let leaf: ProductCategoryEntity | null = null;
      for (const pathName of path) {
        let existing = await repository.createQueryBuilder('category')
          .where('category.store_id = :storeId', { storeId })
          .andWhere('LOWER(category.name) = LOWER(:name)', { name: pathName })
          .andWhere('COALESCE(category.is_deleted, false) = false')
          .andWhere('category.parent IS NOT DISTINCT FROM :parentId', { parentId })
          .getOne();
        if (!existing) {
          const slug = pathName.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          existing = await repository.save(repository.create({
            storeId, categoryName: pathName, slug: slug || null, parentCategoryId: parentId, payload: {},
          }));
        }
        leaf = existing;
        parentId = existing.id;
      }
      if (leaf) resolved.push({ ...term, id: leaf.id, name: leaf.categoryName, slug: leaf.slug ?? term.slug ?? '' });
    }
    return resolved;
  }

  private async ensureTagsExist(storeId: string, terms?: Record<string, unknown>[]) {
    if (!terms?.length) return terms;
    const repository = this.merchantRepository.requireDataSource().getRepository(ProductTagEntity);
    const resolved: Record<string, unknown>[] = [];
    for (const term of terms) {
      if (term.id != null) {
        const existing = await repository.findOneBy({ id: String(term.id), storeId, isDeleted: false });
        if (!existing) throw new BadRequestException(`Tag '${term.id}' does not belong to this store`);
        resolved.push({ ...term, id: existing.id, name: existing.tagName, slug: existing.slug ?? '' });
        continue;
      }
      const name = String(term.name ?? '').trim();
      if (!name) continue;
      const existing = await repository.createQueryBuilder('tag')
        .where('tag.store_id = :storeId', { storeId })
        .andWhere('LOWER(tag.name) = LOWER(:name)', { name })
        .andWhere('COALESCE(tag.is_deleted, false) = false')
        .getOne();
      if (existing) {
        resolved.push({ ...term, id: existing.id, name, slug: existing.slug ?? term.slug ?? '' });
        continue;
      }
      const slug = String(term.slug ?? name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
      const saved = await repository.save(repository.create({ storeId, tagName: name, slug: slug || null, payload: {} }));
      resolved.push({ ...term, id: saved.id, name, slug: saved.slug ?? slug });
    }
    return resolved;
  }

  private async ensureCatalogTaxonomies<T extends CreateProductDto | UpdateProductDto>(storeId: string, dto: T): Promise<T> {
    const [categories, tags] = await Promise.all([
      this.ensureCategoriesExist(storeId, dto.categories),
      this.ensureTagsExist(storeId, dto.tags),
    ]);
    return { ...dto, ...(categories !== undefined ? { categories } : {}), ...(tags !== undefined ? { tags } : {}) } as T;
  }

  private async ensureCatalogAttributes<T extends CreateProductDto | UpdateProductDto>(storeId: string, dto: T): Promise<T> {
    const attributes = (dto.attributes ?? []) as Record<string, any>[];
    const variations = (dto.variations ?? []) as Array<Record<string, any>>;
    if (!attributes.length && !variations.some(variation => Array.isArray(variation.attributes) && variation.attributes.length)) return dto;

    const db = this.merchantRepository.requireDataSource();
    const [store] = await db.query('SELECT merchant_id::text AS merchant_id FROM public.stores WHERE id = $1::uuid', [storeId]);
    if (!store?.merchant_id) throw new BadRequestException('Cannot create product attributes because the store merchant was not found');
    await db.query(`CREATE TABLE IF NOT EXISTS public.store_product_attributes (
      id uuid PRIMARY KEY, merchant_id uuid NOT NULL, store_id uuid NOT NULL REFERENCES public.stores(id),
      name varchar(120) NOT NULL, slug varchar(120) NOT NULL, status varchar(16) NOT NULL DEFAULT 'active',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_product_attributes_store_name_uq UNIQUE (store_id, name),
      CONSTRAINT store_product_attributes_store_slug_uq UNIQUE (store_id, slug))`);
    await db.query(`CREATE TABLE IF NOT EXISTS public.store_product_attribute_terms (
      id uuid PRIMARY KEY, attribute_id uuid NOT NULL REFERENCES public.store_product_attributes(id) ON DELETE CASCADE,
      name varchar(120) NOT NULL, slug varchar(120) NOT NULL, description text NOT NULL DEFAULT '',
      menu_order integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_product_attribute_terms_name_uq UNIQUE (attribute_id, name),
      CONSTRAINT store_product_attribute_terms_slug_uq UNIQUE (attribute_id, slug))`);

    const resolved = await db.transaction(async manager => {
      const slugify = (value: string) => value.normalize('NFKD').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 120);
      const resolveAttribute = async (raw: Record<string, any>) => {
        const name = String(raw.name ?? '').trim();
        if (!name) return null;
        if (name.length > 120) throw new BadRequestException(`Attribute name '${name}' exceeds 120 characters`);
        let [attribute] = await manager.query(
          'SELECT id::text id,name,slug FROM public.store_product_attributes WHERE store_id=$1::uuid AND lower(name)=lower($2) LIMIT 1',
          [storeId, name],
        );
        if (!attribute) {
          let slug = slugify(String(raw.slug ?? name)) || `attribute-${randomUUID().slice(0, 8)}`;
          const [slugMatch] = await manager.query(
            'SELECT id FROM public.store_product_attributes WHERE store_id=$1::uuid AND slug=$2 LIMIT 1',
            [storeId, slug],
          );
          if (slugMatch) slug = `${slug.slice(0, 108)}-${randomUUID().slice(0, 8)}`;
          [attribute] = await manager.query(
            `INSERT INTO public.store_product_attributes(id,merchant_id,store_id,name,slug,status)
             VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,'active') RETURNING id::text id,name,slug`,
            [randomUUID(), store.merchant_id, storeId, name, slug],
          );
        }
        const rawOptions = Array.isArray(raw.options) ? raw.options : raw.option !== undefined ? [raw.option] : [];
        const options: string[] = [];
        const termIds: string[] = [];
        for (const rawOption of rawOptions) {
          const option = String(rawOption && typeof rawOption === 'object' ? rawOption.name ?? rawOption.value ?? '' : rawOption).trim();
          if (!option || options.some(saved => saved.toLowerCase() === option.toLowerCase())) continue;
          if (option.length > 120) throw new BadRequestException(`Term '${option}' for attribute '${name}' exceeds 120 characters`);
          let [term] = await manager.query(
            'SELECT id::text id,name FROM public.store_product_attribute_terms WHERE attribute_id=$1::uuid AND lower(name)=lower($2) LIMIT 1',
            [attribute.id, option],
          );
          if (!term) {
            let termSlug = slugify(option) || `term-${randomUUID().slice(0, 8)}`;
            const [slugMatch] = await manager.query(
              'SELECT id FROM public.store_product_attribute_terms WHERE attribute_id=$1::uuid AND slug=$2 LIMIT 1',
              [attribute.id, termSlug],
            );
            if (slugMatch) termSlug = `${termSlug.slice(0, 108)}-${randomUUID().slice(0, 8)}`;
            [term] = await manager.query(
              `INSERT INTO public.store_product_attribute_terms(id,attribute_id,name,slug)
               VALUES($1::uuid,$2::uuid,$3,$4) RETURNING id::text id,name`,
              [randomUUID(), attribute.id, option, termSlug],
            );
          }
          options.push(term.name);
          termIds.push(term.id);
        }
        return {
          ...raw,
          id: attribute.id,
          name: attribute.name,
          slug: attribute.slug,
          options: raw.option !== undefined ? raw.options : options,
          ...(raw.option !== undefined ? { option: options[0] ?? raw.option, term_id: termIds[0] } : { term_ids: termIds }),
        };
      };

      const productAttributes: Array<Record<string, unknown> | null> = [];
      for (const attribute of attributes) productAttributes.push(await resolveAttribute(attribute));
      const nextVariations: Array<Record<string, any>> = [];
      for (const variation of variations) {
        const variationAttributes: Array<Record<string, unknown> | null> = [];
        if (Array.isArray(variation.attributes)) {
          for (const attribute of variation.attributes) variationAttributes.push(await resolveAttribute(attribute));
        }
        nextVariations.push({
          ...variation,
          ...(Array.isArray(variation.attributes) ? { attributes: variationAttributes.filter(Boolean) } : {}),
        });
      }
      return { attributes: productAttributes.filter(Boolean), variations: nextVariations };
    });
    return {
      ...dto,
      ...(attributes.length ? { attributes: resolved.attributes } : {}),
      ...(variations.length ? { variations: resolved.variations } : {}),
    } as T;
  }

  private async assertSkuAvailable(repository: Repository<ProductEntity>, storeId: string, sku: string | null, productId?: string) {
    if (sku && await repository.existsBy({
      storeId,
      isDeleted: false,
      sku: Raw(column => `lower(btrim(${column})) = lower(:sku)`, { sku }),
      ...(productId ? { id: Not(productId) } : {}),
    })) throw new ConflictException('SKU already exists for this store');
  }

  private async saveProduct(repository: Repository<ProductEntity>, product: ProductEntity) {
    try {
      return await repository.save(product);
    } catch (error) {
      const failure = error as { driverError?: { code?: string; constraint?: string } } | undefined;
      if (failure?.driverError?.code === '23505' &&
          failure.driverError.constraint === 'store_product_items_store_sku_uq') {
        throw new ConflictException('SKU already exists for this store');
      }
      throw error;
    }
  }

  async getCatalogTaxonomies(storeId: string, selections: Pick<UpdateProductDto, 'categories' | 'tags' | 'attributes'>) {
    const db = this.merchantRepository.requireDataSource();
    const groups = [
      ['categories', 'store_product_categories'],
      ['tags', 'store_product_tags'],
      ['attributes', 'store_product_attributes'],
    ] as const;
    const local = await Promise.all(groups.map(async ([key, table]) => {
      const ids = [...new Set((selections[key] ?? []).flatMap(term =>
        typeof term.id === 'string' || typeof term.id === 'number' ? [String(term.id).toLowerCase()] : [],
      ))];
      const rows: Record<string, unknown>[] = ids.length ? await db.query(
        `SELECT id, name, slug FROM public.${table}
         WHERE store_id = $1::uuid AND id::text = ANY($2::text[])
         ${key === 'attributes' ? '' : 'AND COALESCE(is_deleted, false) = false'}`,
        [storeId, ids],
      ) : [];
      const found = new Set(rows.map(row => String(row.id)));
      return { key, rows, needsSync: ids.some(id => !found.has(id)) };
    }));
    const synced = local.some(group => group.needsSync)
      ? await this.merchantRepository.getStoreCatalogTaxonomiesByStoreId(storeId)
      : undefined;
    return Object.fromEntries(local.map(({ key, rows }) => [key, [...(synced?.[key] ?? []), ...rows]]));
  }

  async findAll(storeId: string, page: number, limit: number, all = false, search = '') {
    const query = this.repository.createQueryBuilder('product')
      .where('product.store_id = :storeId', { storeId })
      .andWhere('product.is_deleted = false');
    const term = search.trim();
    if (term) {
      query.andWhere(`(
        product.name ILIKE :term
        OR COALESCE(product.sku, '') ILIKE :term
        OR COALESCE(product.slug, '') ILIKE :term
        OR COALESCE(product.payload->>'name', '') ILIKE :term
      )`, { term: `%${term}%` });
    }
    const total = await query.getCount();
    query.orderBy('product.created_at', 'DESC');
    if (!all) query.skip((page - 1) * limit).take(limit);
    const products = await query.getMany();
    const responseLimit = all ? total : limit;

    return {
      count: total,
      products,
      pagination: {
        page: all ? 1 : page,
        limit: responseLimit,
        total,
        totalPages: total === 0 ? 0 : all ? 1 : Math.ceil(total / limit),
      },
    };
  }

  async findOne(storeId: string, productId: string) {
    return this.repository.findOne({
      where: {
        id: productId,
        storeId,
        isDeleted: false,
      },
    });
  }

  async bulkUpdate(storeId: string, dto: BulkUpdateProductsDto, updatedBy: string) {
    const ids = [...new Set(dto.productIds || [])].sort();
    if (!ids.length) throw new BadRequestException('Select at least one product');
    if ((dto.priceAction && dto.priceAmount === undefined) || (!dto.priceAction && dto.priceAmount !== undefined))
      throw new BadRequestException('Price action and amount must be provided together');
    if ((dto.quantityAction && dto.quantityAmount === undefined) || (!dto.quantityAction && dto.quantityAmount !== undefined))
      throw new BadRequestException('Stock action and quantity must be provided together');
    if (!Object.entries(dto).some(([key, value]) => key !== 'productIds' && value !== undefined && (!Array.isArray(value) || value.length)))
      throw new BadRequestException('Provide at least one field to update');
    if (dto.taxClass) {
      const config = await readPosConfigDocument(this.merchantRepository.requireDataSource(), storeId, 'currency_taxes');
      const configured = Array.isArray(config?.taxClasses) && config.taxClasses.some(
        (taxClass: { name?: string }) => String(taxClass.name || '').toLowerCase() === dto.taxClass!.toLowerCase(),
      );
      if (!configured) throw new BadRequestException(`Tax class "${dto.taxClass}" is not configured for this store`);
    }

    return this.merchantRepository.requireDataSource().transaction(async manager => {
      const repository = manager.getRepository(ProductEntity);
      const products = await repository.createQueryBuilder('product')
        .where('product.store_id = :storeId', { storeId })
        .andWhere('product.id IN (:...ids)', { ids })
        .andWhere('product.is_deleted = false')
        .orderBy('product.id', 'ASC')
        .setLock('pessimistic_write')
        .getMany();
      if (products.length !== ids.length) throw new NotFoundException('One or more selected products were not found in this store');

      const readTerms = async (table: string, termIds: string[]) => {
        if (!termIds.length) return [];
        const rows: Array<{ id: string; name: string; slug: string }> = await manager.query(
          `SELECT id::text id, name, slug FROM public.${table} WHERE store_id=$1::uuid AND id::text = ANY($2::text[]) AND COALESCE(is_deleted,false)=false`,
          [storeId, termIds],
        );
        if (rows.length !== new Set(termIds).size) throw new BadRequestException(`One or more ${table === 'store_product_categories' ? 'categories' : 'tags'} do not belong to this store`);
        return rows;
      };
      const [categories, tags] = await Promise.all([
        readTerms('store_product_categories', dto.categoryIds || []),
        readTerms('store_product_tags', dto.tagIds || []),
      ]);
      for (const product of products) {
        const payload = { ...(product.payload || {}) };
        if (dto.priceAction) {
          const current = Number(product.regularPrice || 0);
          const delta = dto.priceAction.endsWith('percent') ? current * dto.priceAmount! / 100 : dto.priceAmount!;
          const next = Math.max(0, dto.priceAction.startsWith('increase') ? current + delta : current - delta).toFixed(2);
          product.regularPrice = next;
          payload.regular_price = next;
          payload.price = next;
        }
        if (dto.salePrice !== undefined) {
          product.salePrice = dto.salePrice || null;
          payload.sale_price = dto.salePrice;
        }
        if (dto.quantityAction) {
          const current = Number(payload.stock_quantity || 0);
          payload.stock_quantity = Math.max(0, dto.quantityAction === 'increase' ? current + dto.quantityAmount! : current - dto.quantityAmount!);
        }
        if (dto.brand !== undefined) payload.brand = dto.brand;
        if (dto.taxStatus !== undefined) payload.tax_status = dto.taxStatus;
        if (dto.taxClass !== undefined) payload.tax_class = dto.taxClass;
        if (dto.manageStock !== undefined) payload.manage_stock = dto.manageStock;
        if (dto.inStock !== undefined) {
          payload.in_stock = dto.inStock ? 'Yes' : 'No';
          payload.stock_status = dto.inStock ? 'instock' : 'outofstock';
        }
        const appendTerms = (existing: unknown, additions: Array<{ id: string; name: string; slug: string }>) => {
          const previous = Array.isArray(existing) ? existing : [];
          return [...new Map([...previous, ...additions].map((term: any) => [String(term?.id ?? term), term])).values()];
        };
        if (categories.length) payload.categories = appendTerms(payload.categories, categories);
        if (tags.length) payload.tags = appendTerms(payload.tags, tags);
        product.payload = payload;
        product.updatedBy = updatedBy;
        await repository.save(product);
      }
      return { success: true, updated: products.length, productIds: ids };
    });
  }

  async update(
    storeId: string,
    productId: string,
    dto: UpdateProductDto,
    updatedBy: string,
    snapshot?: ProductSnapshot,
  ) {
    dto = await this.ensureCatalogAttributes(storeId, dto) as UpdateProductDto;
    dto = await this.ensureCatalogTaxonomies(storeId, dto) as UpdateProductDto;
    return this.merchantRepository.requireDataSource().transaction(async manager => {
      const repository = manager.getRepository(ProductEntity);
      const product = await repository.findOne({
        where: { id: productId, storeId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!product) return null;

      const { variations, ...fields } = dto;
      const payload = { ...product.payload, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) };
      const type = dto.type ?? product.productType;
      if (Array.isArray(variations)) {
        const saved = Array.isArray(payload.variations) ? payload.variations : [];
        const existing = new Map(saved.map(variation => [variation.id, variation]));
        const usedIds = new Set<string>();
        for (const { id, ...changes } of variations) {
          const key = id ?? randomUUID();
          if (id && (!existing.has(id) || usedIds.has(id))) {
            throw new BadRequestException('Each variation id must belong to this product and appear only once');
          }
          usedIds.add(key);
          existing.set(key, {
            ...existing.get(key),
            ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)),
            id: key,
            status: changes.status ?? existing.get(key)?.status ?? 'active',
          });
        }
        payload.variations = variations.length ? [...existing.values()] : [];
      }
      if (type !== 'variable' && Array.isArray(payload.variations) && payload.variations.length) {
        throw new BadRequestException('variations requires type variable');
      }

      if (dto.sku !== undefined) {
        const sku = dto.sku?.trim() || null;
        await this.assertSkuAvailable(repository, storeId, sku, product.id);
        product.sku = sku;
        payload.sku = sku ?? '';
      }
      product.name = dto.name ?? product.name;
      if (dto.slug !== undefined) product.slug = dto.slug;
      product.productType = type;
      product.status = dto.status ?? product.status;
      product.updatedBy = updatedBy;
      if (dto.regular_price !== undefined) product.regularPrice = dto.regular_price || '0';
      if (dto.sale_price !== undefined) product.salePrice = dto.sale_price || null;
      if (dto.in_stock !== undefined && dto.stock_status === undefined) {
        payload.stock_status = dto.in_stock === 'No' ? 'outofstock' : 'instock';
      }
      payload.is_variant = type === 'variable' ? 'Yes' : 'No';
      product.payload = payload;
      if (product.productType === 'simple' && snapshot) {
        product.updatedAt = new Date();
        product.payload = await snapshot(product);
      }
      return this.saveProduct(repository, product);
    });
  }

  async deleteVariation(storeId: string, productId: string, variationId: string, merchantId?: string) {
    return this.merchantRepository.requireDataSource().transaction(async manager => {
      if (merchantId) {
        const [store] = await manager.query(`
          SELECT 1 FROM public.stores
          WHERE id = $1::uuid AND merchant_id::text = $2 AND COALESCE(is_deleted, false) = false
        `, [storeId, merchantId]);
        if (!store) throw new ForbiddenException('Store does not match the authenticated session');
      }

      const repository = manager.getRepository(ProductEntity);
      const product = await repository.findOne({
        where: { id: productId, storeId, productType: 'variable', isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      const variations = product?.payload?.variations;
      if (!product || !Array.isArray(variations)) return false;

      const remaining = variations.filter(variation => variation?.id !== variationId);
      if (remaining.length === variations.length) return false;
      product.payload = { ...product.payload, variations: remaining };
      await repository.save(product);
      return true;
    });
  }

  async softDelete(storeId: string, productId: string) {
    const product = await this.findOne(storeId, productId);

    if (!product) {
      return false;
    }

    product.isDeleted = true;
    product.status = 'inactive';
    product.payload = { ...product.payload, status: 'inactive' };
    await this.repository.save(product);

    return true;
  }
}

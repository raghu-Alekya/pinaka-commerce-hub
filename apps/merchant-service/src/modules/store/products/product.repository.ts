import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Not, Raw, Repository } from 'typeorm';
import { MerchantRepository } from '../../merchant/merchant.repository';
import { ProductEntity } from '../../../entities/product.entity';
import { CreateProductDto, UpdateProductDto } from './product.dto';

type ProductSnapshot = (product: ProductEntity) => Promise<Record<string, unknown>>;

@Injectable()
export class ProductRepository {
  constructor(
    @Inject(MerchantRepository) 
    private readonly merchantRepository: MerchantRepository,
  ) {}

  private get repository() {
    return this.merchantRepository
      .getDataSource()
      .getRepository(ProductEntity);
  }

  async create(storeId: string, dto: CreateProductDto, createdBy: string, snapshot?: ProductSnapshot) {
    if (dto.variations?.length && dto.type !== 'variable') {
      throw new BadRequestException('variations requires type variable');
    }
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
    const db = this.merchantRepository.getDataSource();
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

  async findAll(storeId: string, page: number, limit: number) {
    const [products, total] = await this.repository.findAndCount({
      where: {
        storeId,
        isDeleted: false,
      },
      order: {
        createdAt: 'DESC',
      },
      skip: (page - 1) * limit,
      take: limit,
    });

    return {
      count: total,
      products,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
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

  async update(
    storeId: string,
    productId: string,
    dto: UpdateProductDto,
    updatedBy: string,
    snapshot?: ProductSnapshot,
  ) {
    return this.merchantRepository.getDataSource().transaction(async manager => {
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
    return this.merchantRepository.getDataSource().transaction(async manager => {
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

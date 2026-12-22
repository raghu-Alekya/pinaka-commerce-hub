import { Inject, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { MerchantRepository } from '../../merchant/merchant.repository';

@Injectable()
export class ProductAttributesRepository {
  constructor(
    @Inject(MerchantRepository) private readonly merchants: MerchantRepository,
  ) {}

  get dataSource(): DataSource {
    return this.merchants.requireDataSource();
  }

  query<T = any>(sql: string, parameters: any[] = []): Promise<T> {
    return this.dataSource.query(sql, parameters);
  }

  transaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction(work);
  }

  async findStore(merchantId: string, storeId: string) {
    return this.dataSource.query(
      `SELECT s.id::text id,s.merchant_id::text merchant_id,m.merchant_code
       FROM public.stores s JOIN public.merchants m ON m.id::text=s.merchant_id::text
       WHERE s.id::text=$1 AND (m.id::text=$2 OR m.merchant_code=$2)
         AND COALESCE(s.is_deleted,false)=false AND COALESCE(m.is_deleted,false)=false
         AND m.status='ACTIVE' LIMIT 1`,
      [storeId, merchantId],
    );
  }

  async findMerchantOwner(userId: string, merchantId: string) {
    const [owner] = await this.dataSource.query(
      `SELECT u.id FROM public.users u JOIN public.merchants m ON m.id::text=$2
       WHERE u.id::text=$1 AND u.status='ACTIVE'
         AND ((u.merchant_id::text=m.id::text OR u.merchant_id::text=m.merchant_code)
           OR (NULLIF(u.merchant_id::text,'') IS NULL AND lower(u.email)=lower(m.email)))`,
      [userId, merchantId],
    );
    return owner;
  }

  async ensureTables(): Promise<void> {
    await this.dataSource.query(`CREATE TABLE IF NOT EXISTS public.store_product_attributes (
      id uuid PRIMARY KEY, merchant_id uuid NOT NULL, store_id uuid NOT NULL REFERENCES public.stores(id),
      name varchar(120) NOT NULL, slug varchar(120) NOT NULL, status varchar(16) NOT NULL DEFAULT 'active',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_product_attributes_store_name_uq UNIQUE (store_id, name),
      CONSTRAINT store_product_attributes_store_slug_uq UNIQUE (store_id, slug))`);
    await this.dataSource.query(`CREATE TABLE IF NOT EXISTS public.store_product_attribute_terms (
      id uuid PRIMARY KEY, attribute_id uuid NOT NULL REFERENCES public.store_product_attributes(id) ON DELETE CASCADE,
      name varchar(120) NOT NULL, slug varchar(120) NOT NULL, description text NOT NULL DEFAULT '', menu_order integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_product_attribute_terms_name_uq UNIQUE (attribute_id, name),
      CONSTRAINT store_product_attribute_terms_slug_uq UNIQUE (attribute_id, slug))`);
  }
}

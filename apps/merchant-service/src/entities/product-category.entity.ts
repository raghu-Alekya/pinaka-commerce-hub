import type { DataSource } from 'typeorm';
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  Index,
} from 'typeorm';

import {
  Audited,
  AuditColumns,
} from './commerce-enums';

@Audited()
@Entity('store_product_categories', { schema: 'public' })
@Index(
  'idx_store_product_categories_store',
  ['storeId'],
)
export class ProductCategoryEntity extends AuditColumns {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({
    name: 'store_id',
    type: 'uuid',
  })
  storeId!: string;

  @Column({
    name: 'name',
    type: 'varchar',
    length: 255,
  })
  categoryName!: string;

  @Column({
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  slug?: string | null;

  @Column({
    name: 'parent',
    type: 'uuid',
    nullable: true,
  })
  parentCategoryId?: string | null;

  @Column({
    type: 'jsonb',
    default: () => "'{}'::jsonb",
  })
  payload!: Record<string, any>;

  static async renameLegacyColumns(db: DataSource): Promise<void> {
    await db.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(724621, 74)');
      await manager.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'store_product_categories' AND column_name = 'category_name'
          ) THEN
            ALTER TABLE public.store_product_categories RENAME COLUMN category_name TO name;
          END IF;
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'store_product_categories' AND column_name = 'parent_category_id'
          ) THEN
            ALTER TABLE public.store_product_categories RENAME COLUMN parent_category_id TO parent;
          END IF;
        END;
        $$;
      `);
    });
  }
}

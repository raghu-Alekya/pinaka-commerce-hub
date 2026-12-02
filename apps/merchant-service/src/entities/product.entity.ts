
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
} from 'typeorm';

import {
  Audited,
  AuditColumns,
} from './commerce-enums';

@Audited()
@Entity('store_product_items', { schema: 'public' })
export class ProductEntity extends AuditColumns {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'store_id', type: 'uuid' })
  storeId!: string;

  @Column({
    type: 'varchar',
    length: 100,
    nullable: true,
  })
  sku?: string | null;

  @Column({
    type: 'varchar',
    length: 255,
  })
  name!: string;

  @Column({
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  slug?: string | null;

  @Column({
    name: 'product_type',
    type: 'varchar',
    length: 50,
    default: 'simple',
  })
  productType!: string;

  @Column({
    type: 'varchar',
    length: 30,
    default: 'active',
  })
  status!: string;

  @Column({
    name: 'regular_price',
    type: 'numeric',
    precision: 12,
    scale: 2,
    default: 0,
  })
  regularPrice!: string;

  @Column({
    name: 'sale_price',
    type: 'numeric',
    precision: 12,
    scale: 2,
    nullable: true,
  })
  salePrice?: string | null;

  @Column({
    type: 'jsonb',
    default: () => "'{}'::jsonb",
  })
  payload!: Record<string, any>;
}

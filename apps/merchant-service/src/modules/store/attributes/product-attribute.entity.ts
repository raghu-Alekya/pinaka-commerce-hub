import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('store_product_attributes', { schema: 'public' })
@Index('store_product_attributes_store_name_uq', ['storeId', 'name'], { unique: true })
@Index('store_product_attributes_store_slug_uq', ['storeId', 'slug'], { unique: true })
export class ProductAttributeEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ name: 'store_id', type: 'uuid' })
  storeId!: string;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Column({ type: 'varchar', length: 120 })
  slug!: string;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: string;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

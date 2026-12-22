import { Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Audited, AuditColumns } from './commerce-enums';
import { MerchantEntity } from './merchant.entity';
import { StoreEntity } from './store.entity';

@Entity('store_product_dynamic_pricing')
@Audited()
export class StoreProductDynamicPricingEntity extends AuditColumns {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @ManyToOne(() => MerchantEntity)
  @JoinColumn({ name: 'merchant_id' })
  merchant?: MerchantEntity;

  @Column({ name: 'store_id', type: 'uuid' })
  storeId!: string;

  @ManyToOne(() => StoreEntity)
  @JoinColumn({ name: 'store_id' })
  store?: StoreEntity;

  @Column({ name: 'category_id', type: 'text', nullable: true })
  categoryId?: string | null;

  @Column({ name: 'product_id', type: 'text', nullable: true })
  productId?: string | null;

  @Column({ name: 'json_data', type: 'jsonb' })
  jsonData!: Record<string, unknown>;
}

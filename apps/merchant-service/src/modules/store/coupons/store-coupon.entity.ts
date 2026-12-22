import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('store_coupons')
@Index('uq_store_coupons_store_code', ['storeId', 'code'], { unique: true, where: 'deleted_at IS NULL' })
export class StoreCouponEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'merchant_id', type: 'uuid' }) merchantId!: string;
  @Column({ name: 'store_id', type: 'uuid' }) storeId!: string;
  @Column({ type: 'varchar', length: 255 }) code!: string;
  @Column({ type: 'numeric', precision: 18, scale: 6, default: 0 }) amount!: string;
  @Column({ name: 'discount_type', type: 'varchar', length: 50, default: 'fixed_cart' }) discountType!: string;
  @Column({ type: 'text', default: '' }) description!: string;
  @Column({ name: 'date_expires', type: 'timestamptz', nullable: true }) dateExpires?: Date | null;
  @Column({ name: 'individual_use', type: 'boolean', default: false }) individualUse!: boolean;
  @Column({ name: 'product_ids', type: 'jsonb', default: () => "'[]'::jsonb" }) productIds!: string[];
  @Column({ name: 'required_product_ids', type: 'jsonb', default: () => "'[]'::jsonb" }) requiredProductIds!: string[];
  @Column({ name: 'excluded_product_ids', type: 'jsonb', default: () => "'[]'::jsonb" }) excludedProductIds!: string[];
  @Column({ name: 'usage_limit', type: 'integer', nullable: true }) usageLimit?: number | null;
  @Column({ name: 'usage_limit_per_user', type: 'integer', nullable: true }) usageLimitPerUser?: number | null;
  @Column({ name: 'limit_usage_to_x_items', type: 'integer', nullable: true }) limitUsageToXItems?: number | null;
  @Column({ name: 'usage_count', type: 'integer', default: 0 }) usageCount!: number;
  @Column({ name: 'free_shipping', type: 'boolean', default: false }) freeShipping!: boolean;
  @Column({ name: 'product_categories', type: 'jsonb', default: () => "'[]'::jsonb" }) productCategories!: string[];
  @Column({ name: 'excluded_product_categories', type: 'jsonb', default: () => "'[]'::jsonb" }) excludedProductCategories!: string[];
  @Column({ name: 'exclude_sale_items', type: 'boolean', default: false }) excludeSaleItems!: boolean;
  @Column({ name: 'minimum_amount', type: 'numeric', precision: 18, scale: 6, default: 0 }) minimumAmount!: string;
  @Column({ name: 'maximum_amount', type: 'numeric', precision: 18, scale: 6, default: 0 }) maximumAmount!: string;
  @Column({ name: 'email_restrictions', type: 'jsonb', default: () => "'[]'::jsonb" }) emailRestrictions!: string[];
  @Column({ name: 'used_by', type: 'jsonb', default: () => "'[]'::jsonb" }) usedBy!: string[];
  @Column({ name: 'coupon_metadata', type: 'jsonb', nullable: true }) couponMetadata?: Record<string, unknown> | null;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy?: string | null;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy?: string | null;
  @Column({ name: 'deleted_by', type: 'uuid', nullable: true }) deletedBy?: string | null;
  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true }) deletedAt?: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}

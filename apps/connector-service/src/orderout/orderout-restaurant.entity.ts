import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('orderout_restaurants')
@Index('orderout_restaurants_merchant_id_idx', ['merchant_id'])
export class OrderoutRestaurantEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'store_id', type: 'uuid', unique: true })
  store_id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchant_id!: string;

  @Column({ name: 'orderout_account_id', type: 'bigint' })
  orderout_account_id!: string;

  @Column({ name: 'orderout_restaurant_id', type: 'bigint', unique: true })
  orderout_restaurant_id!: string;

  @Column({ name: 'pos_uuid', type: 'uuid', unique: true })
  pos_uuid!: string;

  @Column({ name: 'status', type: 'varchar', length: 30, default: 'ACTIVE' })
  status!: string;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  last_error?: string | null;

  @Column({ name: 'request_payload', type: 'jsonb' })
  request_payload!: Record<string, unknown>;

  @Column({ name: 'response_payload', type: 'jsonb' })
  response_payload!: Record<string, unknown>;

  @Column({ name: 'is_deleted', type: 'boolean', default: false })
  is_deleted!: boolean;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  created_by?: string | null;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updated_by?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updated_at!: Date;
}

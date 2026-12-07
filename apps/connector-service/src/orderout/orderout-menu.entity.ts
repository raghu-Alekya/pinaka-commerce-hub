import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('orderout_menus')
export class OrderoutMenuEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'store_id', type: 'uuid', unique: true })
  store_id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchant_id!: string;

  @Column({ name: 'orderout_restaurant_id', type: 'bigint' })
  orderout_restaurant_id!: string;

  @Column({ name: 'orderout_menu_id', type: 'varchar', length: 100, nullable: true })
  orderout_menu_id?: string | null;

  @Column({ name: 'item_count', type: 'int', default: 0 })
  item_count!: number;

  @Column({ name: 'publish_status', type: 'varchar', length: 30, default: 'PENDING' })
  publish_status!: string;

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
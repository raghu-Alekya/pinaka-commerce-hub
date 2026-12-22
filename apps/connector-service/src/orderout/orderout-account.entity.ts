import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('orderout_accounts')
export class OrderoutAccountEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid', unique: true })
  merchant_id!: string;

  @Column({ name: 'orderout_account_id', type: 'bigint', unique: true })
  orderout_account_id!: string;

  @Column({ name: 'account_name', type: 'varchar', length: 255 })
  account_name!: string;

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

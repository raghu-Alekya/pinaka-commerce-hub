import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import type { DataSource } from 'typeorm';
import { MerchantEntity } from './merchant.entity';
import { StoreEntity } from './store.entity';
import { StoreZoneEntity } from './store-zone.entity';

export enum StoreTableStatus {
  AVAILABLE = 'AVAILABLE',
  OCCUPIED = 'OCCUPIED',
  DINE_IN = 'DINE_IN',
  READY_TO_PAY = 'READY_TO_PAY',
  RESERVED = 'RESERVED',
  INACTIVE = 'INACTIVE',
}

@Entity('store_tables')
export class StoreTableEntity {
  @PrimaryGeneratedColumn('uuid')
  uuid!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @ManyToOne(() => MerchantEntity, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'merchant_id', referencedColumnName: 'id', foreignKeyConstraintName: 'store_tables_merchant_id_fkey' })
  merchant?: MerchantEntity;

  @Column({ name: 'store_id', type: 'uuid' })
  storeId!: string;

  @ManyToOne(() => StoreEntity, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'store_id', referencedColumnName: 'id', foreignKeyConstraintName: 'store_tables_store_id_fkey' })
  store?: StoreEntity;

  @Column({ name: 'zone_id', type: 'uuid' })
  zoneId!: string;

  @ManyToOne(() => StoreZoneEntity, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'zone_id', referencedColumnName: 'uuid', foreignKeyConstraintName: 'store_tables_zone_id_fkey' })
  zone?: StoreZoneEntity;

  @Column({ name: 'table_name', type: 'varchar', length: 255 })
  tableName!: string;

  @Column({ type: 'numeric' })
  capacity!: number;

  @Column({ type: 'char', length: 32 })
  shape!: string;

  @Column({ name: 'pos_x', type: 'double precision', default: 0 })
  posX!: number;

  @Column({ name: 'pos_y', type: 'double precision', default: 0 })
  posY!: number;

  @Column({ type: 'double precision', default: 0 })
  rotation!: number;

  @Column({ type: 'enum', enum: StoreTableStatus, enumName: 'store_table_status', default: StoreTableStatus.AVAILABLE })
  status!: StoreTableStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy?: string | null;

  @Column({ name: 'updated_at', type: 'timestamptz', nullable: true })
  updatedAt?: Date | null;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy?: string | null;

  @Column({ name: 'is_deleted', type: 'boolean', default: false })
  isDeleted!: boolean;

  @Column({ name: 'is_deleted_at', type: 'timestamptz', nullable: true })
  isDeletedAt?: Date | null;

  @Column({ name: 'is_deleted_by', type: 'uuid', nullable: true })
  isDeletedBy?: string | null;

  static async ensureForeignKeys(db: DataSource): Promise<void> {
    // createMissingTables creates columns and primary keys but does not install foreign keys.
    await db.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(724621, 69)');
      await manager.query("ALTER TYPE public.store_table_status ADD VALUE IF NOT EXISTS 'INACTIVE'");
      await manager.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'store_tables' AND column_name = 'updated_at'
              AND (is_nullable = 'NO' OR column_default IS NOT NULL)
          ) THEN
            ALTER TABLE public.store_tables
              ALTER COLUMN updated_at DROP DEFAULT,
              ALTER COLUMN updated_at DROP NOT NULL;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'public.store_tables'::regclass AND conname = 'store_tables_merchant_id_fkey'
          ) THEN
            ALTER TABLE public.store_tables ADD CONSTRAINT store_tables_merchant_id_fkey
              FOREIGN KEY (merchant_id) REFERENCES public.merchants (id) ON DELETE RESTRICT;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'public.store_tables'::regclass AND conname = 'store_tables_store_id_fkey'
          ) THEN
            ALTER TABLE public.store_tables ADD CONSTRAINT store_tables_store_id_fkey
              FOREIGN KEY (store_id) REFERENCES public.stores (id) ON DELETE RESTRICT;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'public.store_tables'::regclass AND conname = 'store_tables_zone_id_fkey'
          ) THEN
            ALTER TABLE public.store_tables ADD CONSTRAINT store_tables_zone_id_fkey
              FOREIGN KEY (zone_id) REFERENCES public.store_zones (uuid) ON DELETE RESTRICT;
          END IF;
        END;
        $$;
      `);
    });
  }
}

import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import type { DataSource } from 'typeorm';
import { RecordStatus } from './commerce-enums';
import { MerchantEntity } from './merchant.entity';
import { StoreEntity } from './store.entity';

@Entity('store_zones')
export class StoreZoneEntity {
  @PrimaryGeneratedColumn('uuid')
  uuid!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @ManyToOne(() => MerchantEntity, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'merchant_id', referencedColumnName: 'id', foreignKeyConstraintName: 'store_zones_merchant_id_fkey' })
  merchant?: MerchantEntity;

  @Column({ name: 'store_id', type: 'uuid' })
  storeId!: string;

  @ManyToOne(() => StoreEntity, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'store_id', referencedColumnName: 'id', foreignKeyConstraintName: 'store_zones_store_id_fkey' })
  store?: StoreEntity;

  @Column({ name: 'zone_name', type: 'varchar', length: 255 })
  zoneName!: string;

  @Column({ type: 'enum', enum: RecordStatus, enumName: 'store_zone_status', default: RecordStatus.ACTIVE })
  status!: RecordStatus;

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
      await manager.query('SELECT pg_advisory_xact_lock(724621, 68)');
      await manager.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'uuid'
            WHERE c.conrelid = 'public.store_zones'::regclass
              AND c.contype IN ('p', 'u') AND NOT c.condeferrable
              AND c.conkey = ARRAY[a.attnum]
          ) THEN
            ALTER TABLE public.store_zones ADD CONSTRAINT store_zones_uuid_uq UNIQUE (uuid);
          END IF;
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'store_zones' AND column_name = 'updated_at'
              AND (is_nullable = 'NO' OR column_default IS NOT NULL)
          ) THEN
            ALTER TABLE public.store_zones
              ALTER COLUMN updated_at DROP DEFAULT,
              ALTER COLUMN updated_at DROP NOT NULL;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'public.store_zones'::regclass AND conname = 'store_zones_merchant_id_fkey'
          ) THEN
            ALTER TABLE public.store_zones ADD CONSTRAINT store_zones_merchant_id_fkey
              FOREIGN KEY (merchant_id) REFERENCES public.merchants (id) ON DELETE RESTRICT;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'public.store_zones'::regclass AND conname = 'store_zones_store_id_fkey'
          ) THEN
            ALTER TABLE public.store_zones ADD CONSTRAINT store_zones_store_id_fkey
              FOREIGN KEY (store_id) REFERENCES public.stores (id) ON DELETE RESTRICT;
          END IF;
        END;
        $$;
      `);
    });
  }
}

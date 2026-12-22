import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { Audited, AuditColumns } from '../../../merchant-service/src/entities/commerce-enums';

@Audited()
@Entity('store_pos_menu', { schema: 'public' })
@Index('idx_store_pos_menu_store', ['storeId'])
export class StorePosMenuEntity extends AuditColumns {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'merchant_id', type: 'uuid' }) merchantId!: string;
  @Column({ name: 'store_id', type: 'uuid' }) storeId!: string;
  @Column({ type: 'varchar', length: 30 }) platform!: string;
  @Column({ name: 'menu_name', type: 'varchar', length: 255 }) menuName!: string;
  @Column({ name: 'menu_description', type: 'text', nullable: true }) menuDescription?: string | null;
  @Column({ name: 'menu_data', type: 'jsonb', default: () => "'{}'::jsonb" }) menuData!: Record<string, unknown>;
  @Column({ name: 'meta_data', type: 'jsonb', default: () => "'{}'::jsonb" }) metaData!: Record<string, unknown>;
  @Column({ name: 'is_published', type: 'boolean', default: false }) isPublished!: boolean;
}

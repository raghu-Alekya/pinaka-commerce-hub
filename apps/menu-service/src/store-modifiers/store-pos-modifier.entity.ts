import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { Audited, AuditColumns } from '../../../merchant-service/src/entities/commerce-enums';

@Audited()
@Entity('store_pos_modifiers', { schema: 'public' })
@Index('idx_store_pos_modifiers_store', ['storeId'])
export class StorePosModifierEntity extends AuditColumns {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'merchant_id', type: 'uuid' }) merchantId!: string;
  @Column({ name: 'store_id', type: 'uuid' }) storeId!: string;
  @Column({ name: 'json_data', type: 'jsonb', default: () => "'{}'::jsonb" }) jsonData!: Record<string, unknown>;
}

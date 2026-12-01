import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  Index,
} from 'typeorm';

import {
  Audited,
  AuditColumns,
} from './commerce-enums';

@Audited()
@Entity('store_product_tags', { schema: 'public' })
@Index(
  'idx_store_product_tags_store',
  ['storeId'],
)
export class ProductTagEntity extends AuditColumns {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({
    name: 'store_id',
    type: 'uuid',
  })
  storeId!: string;

  @Column({
    name: 'tag_name',
    type: 'varchar',
    length: 255,
  })
  tagName!: string;

  @Column({
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  slug?: string | null;

  @Column({
    type: 'jsonb',
    default: () => "'{}'::jsonb",
  })
  payload!: Record<string, any>;
}


import { DataSource } from 'typeorm';

/**
 * Creates the PCH store product table.
 * One database row represents one product.
 */
export async function ensureProductSchema(db: DataSource): Promise<void> {
  await db.transaction(async manager => {
    // Prevent concurrent schema initialization.
    await manager.query(
      'SELECT pg_advisory_xact_lock(724621, 45)',
    );

    // Create the product table.
    await manager.query(`
      CREATE TABLE IF NOT EXISTS public.store_product_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

        store_id uuid NOT NULL,

        sku varchar(100),
        name varchar(255) NOT NULL,
        slug varchar(255),

        product_type varchar(50) NOT NULL DEFAULT 'simple',
        status varchar(30) NOT NULL DEFAULT 'active',

        regular_price numeric(12, 2) NOT NULL DEFAULT 0,
        sale_price numeric(12, 2),

        payload jsonb NOT NULL DEFAULT '{}'::jsonb,

        created_by uuid,
        updated_by uuid,

        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),

        is_deleted boolean NOT NULL DEFAULT false,

        CONSTRAINT store_product_items_store_id_fkey
          FOREIGN KEY (store_id)
          REFERENCES public.stores (id)
          ON UPDATE NO ACTION
          ON DELETE RESTRICT
      )
    `);

    // Prevent duplicate non-empty SKUs within the same store.
    await manager.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS store_product_items_store_sku_uq
      ON public.store_product_items (store_id, lower(sku))
      WHERE is_deleted = false
        AND sku IS NOT NULL
        AND btrim(sku) <> ''
    `);

    // Help retrieve active products belonging to a store.
    await manager.query(`
      CREATE INDEX IF NOT EXISTS store_product_items_active_store_idx
      ON public.store_product_items (store_id)
      WHERE is_deleted = false
    `);

    // Help search products by name within a store.
    await manager.query(`
      CREATE INDEX IF NOT EXISTS store_product_items_store_name_idx
      ON public.store_product_items (store_id, lower(name))
      WHERE is_deleted = false
    `);
  });
}

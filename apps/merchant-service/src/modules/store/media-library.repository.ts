import { Inject, Injectable } from '@nestjs/common';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import { MerchantRepository } from '../merchant/merchant.repository';

export type CreateMediaRecord = {
  storeId: string;
  uploadedBy?: string | null;
  fileName: string;
  title?: string;
  altText?: string;
  caption?: string;
  description?: string;
  url: string;
  mimeType: string;
  fileSize: number;
  mediaType: 'image' | 'video' | 'audio' | 'document';
};

@Injectable()
export class MediaLibraryRepository {
  private schemaInitialization?: Promise<DataSource>;

  constructor(
    @Inject(MerchantRepository) private readonly merchants: MerchantRepository,
  ) {}

  ensureSchema(): Promise<DataSource> {
    const db = this.merchants.getDataSource();
    if (!this.schemaInitialization) {
      this.schemaInitialization = db.transaction(async (manager) => {
        // Serialize first-use schema creation across concurrent requests and workers.
        await manager.query('SELECT pg_advisory_xact_lock(724621, 2)');
        await manager.query(`CREATE TABLE IF NOT EXISTS public.media (
          id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES public.merchants(id) ON DELETE CASCADE,
          store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
          uploaded_by text, file_name text NOT NULL, title text NOT NULL, alt_text text NOT NULL DEFAULT '',
          caption text NOT NULL DEFAULT '', description text NOT NULL DEFAULT '', url text NOT NULL,
          mime_type varchar(255) NOT NULL, file_size bigint NOT NULL CHECK (file_size >= 0),
          media_type varchar(16) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
        )`);
        await manager.query('CREATE INDEX IF NOT EXISTS media_store_created_idx ON public.media(store_id, created_at DESC)');
        await manager.query('CREATE INDEX IF NOT EXISTS media_store_type_idx ON public.media(store_id, media_type)');
      })
        .then(() => db)
        .catch((error: unknown) => {
          this.schemaInitialization = undefined;
          throw error;
        });
    }
    return this.schemaInitialization;
  }

  async create(record: CreateMediaRecord) {
    const db = await this.ensureSchema();
    const location = await this.merchants.storeFileLocation(record.storeId);
    if (!location) throw new Error('Store not found while recording media upload');
    const [media] = await db.query(`INSERT INTO public.media
      (id,merchant_id,store_id,uploaded_by,file_name,title,alt_text,caption,description,url,mime_type,file_size,media_type)
      VALUES(gen_random_uuid(),$1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [location.merchantId, record.storeId, record.uploadedBy ?? null, record.fileName,
      record.title?.trim() || record.fileName, record.altText?.trim() || '', record.caption?.trim() || '',
      record.description?.trim() || '', record.url, record.mimeType, record.fileSize, record.mediaType]);
    return media;
  }

  async registerEmployeeProfilePhoto(storeId: string, employeeId: string, uploadedBy?: string): Promise<void> {
    const db = await this.ensureSchema();
    const [employee] = await db.query(`SELECT e.id::text AS id,e.first_name,e.last_name,e.profile_image_url
      FROM public.employees e JOIN public.employee_stores es ON es.employee_id=e.id
      WHERE (e.id::text=$1 OR e.employee_code=$1) AND es.store_id=$2::uuid AND es.merchant_id=e.merchant_id
        AND es.status='ACTIVE' AND COALESCE(e.is_deleted,false)=false`, [employeeId, storeId]);
    const profileUrl = String(employee?.profile_image_url || '');
    let pathname = profileUrl;
    if (/^https?:\/\//i.test(pathname)) {
      try { pathname = new URL(pathname).pathname; } catch { return; }
    }
    const match = pathname.match(/^\/uploads\/employees\/([0-9a-f-]{36}\.(?:png|jpe?g|webp))$/i);
    if (!match) return;
    const filename = match[1];
    const [existing] = await db.query(`SELECT id FROM public.media
      WHERE store_id=$1::uuid AND file_name=$2 AND caption='Employee profile photo' LIMIT 1`, [storeId, filename]);
    if (existing) return;
    const sourcePath = join(process.cwd(), 'uploads', 'employees', filename);
    let fileStat;
    try { fileStat = await stat(sourcePath); } catch { return; }
    const location = await this.merchants.storeFileLocation(storeId);
    if (!location) return;
    const mimeType = /\.png$/i.test(filename) ? 'image/png' : /\.webp$/i.test(filename) ? 'image/webp' : 'image/jpeg';
    const employeeName = [employee.first_name, employee.last_name].filter(Boolean).join(' ').trim();
    await this.create({
      storeId,
      uploadedBy,
      fileName: filename,
      title: employeeName ? `${employeeName} profile photo` : 'Employee profile photo',
      caption: 'Employee profile photo',
      url: profileUrl,
      mimeType,
      fileSize: fileStat.size,
      mediaType: 'image',
    });
  }

  async detachUrlReferences(db: DataSource | EntityManager, merchantId: string, storeId: string, url: string): Promise<void> {
    const targetPath = normalizedMediaPath(url);
    if (!targetPath) return;
    const containsTarget = (value: unknown): boolean => {
      if (typeof value === 'string') return normalizedMediaPath(value) === targetPath || value.includes(targetPath);
      if (Array.isArray(value)) return value.some(containsTarget);
      if (value && typeof value === 'object') return Object.values(value).some(containsTarget);
      return false;
    };
    const removeTarget = (value: unknown): unknown => {
      if (typeof value === 'string') return normalizedMediaPath(value) === targetPath ? undefined : value.replaceAll(targetPath, '');
      if (Array.isArray(value)) return value.map(removeTarget).filter(item => item !== undefined);
      if (value && typeof value === 'object') {
        const next: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
          const cleaned = removeTarget(item);
          if (cleaned !== undefined) next[key] = cleaned;
        }
        return next;
      }
      return value;
    };
    const tableCache = new Map<string, boolean>();
    const tableExists = async (table: string) => {
      if (!tableCache.has(table)) {
        tableCache.set(table, Boolean((await db.query('SELECT to_regclass($1) AS name', [`public.${table}`]))[0]?.name));
      }
      return tableCache.get(table)!;
    };
    const cleanJsonColumn = async (table: string, column: string, whereSql: string, values: unknown[]) => {
      if (!await tableExists(table)) return;
      const rows: Array<{ id: string; value: unknown }> = await db.query(
        `SELECT id::text AS id, ${column} AS value FROM public.${table} WHERE ${whereSql} AND position($${values.length + 1} in ${column}::text)>0`,
        [...values, targetPath],
      );
      for (const row of rows) {
        if (!containsTarget(row.value)) continue;
        const next = removeTarget(row.value);
        await db.query(`UPDATE public.${table} SET ${column}=$1::jsonb,updated_at=now() WHERE id::text=$2`, [JSON.stringify(next), row.id]);
      }
    };

    const merchantStores: Array<{ store_id: string }> = await db.query(
      'SELECT id::text AS store_id FROM public.stores WHERE merchant_id=$1::uuid', [merchantId],
    );
    const storeIds = [...new Set([storeId, ...merchantStores.map(row => row.store_id)])];
    for (const scopedStoreId of storeIds) {
      await cleanJsonColumn('store_product_items', 'payload', 'store_id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('store_product_categories', 'payload', 'store_id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('store_product_tags', 'payload', 'store_id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('categories', 'payload', 'store_id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('store_pos_configurations', 'configuration_value', 'store_id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('stores', 'onboarding_setup', 'id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('stores', 'channels', 'id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('stores', 'website_connector', 'id::text=$1::text', [scopedStoreId]);
      await cleanJsonColumn('store_employee_fastkeys', 'json', 'store_id::text=$1::text', [scopedStoreId]);

      if (await tableExists('categories')) {
        const categories: Array<{ id: string; image: string | null }> = await db.query(
          'SELECT id::text AS id,image FROM public.categories WHERE store_id::text=$1::text AND image IS NOT NULL', [scopedStoreId],
        );
        for (const category of categories) {
          if (normalizedMediaPath(category.image || '') === targetPath) {
            await db.query('UPDATE public.categories SET image=NULL,updated_at=now() WHERE id::text=$1', [category.id]);
          }
        }
      }

      if (await tableExists('store_employee_fastkeys')) {
        const fastkeys: Array<{ id: string; fastkey_image: string | null }> = await db.query(
          `SELECT id::text AS id,fastkey_image FROM public.store_employee_fastkeys
           WHERE store_id::text=$1::text AND fastkey_image IS NOT NULL`, [scopedStoreId],
        );
        for (const fastkey of fastkeys) {
          if (normalizedMediaPath(fastkey.fastkey_image || '') === targetPath) {
            await db.query('UPDATE public.store_employee_fastkeys SET fastkey_image=NULL,updated_at=now() WHERE id::text=$1', [fastkey.id]);
          }
        }
      }
    }

    if (await tableExists('employees')) {
      const employees: Array<{ id: string; profile_image_url: string | null }> = await db.query(
        `SELECT id::text AS id,profile_image_url FROM public.employees WHERE profile_image_url IS NOT NULL
         AND position($1 in profile_image_url)>0`, [targetPath],
      );
      for (const employee of employees) {
        if (normalizedMediaPath(employee.profile_image_url || '') === targetPath) {
          await db.query('UPDATE public.employees SET profile_image_url=NULL,updated_at=now() WHERE id::text=$1', [employee.id]);
        }
      }
    }
  }
}

export function normalizedMediaPath(value: string): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, 'http://pch.local');
    return parsed.pathname;
  } catch {
    return raw.split(/[?#]/, 1)[0];
  }
}

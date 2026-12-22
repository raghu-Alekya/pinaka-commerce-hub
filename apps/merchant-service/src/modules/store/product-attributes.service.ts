import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MerchantRepository } from '../merchant/merchant.repository';

@Injectable()
export class ProductAttributesService {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}
  private async db(merchantId: string, storeId: string, actor: any) {
    const db = this.merchants.requireDataSource();
    const stores = await db.query(`SELECT s.id::text id,s.merchant_id::text merchant_id,m.merchant_code FROM public.stores s JOIN public.merchants m ON m.id::text=s.merchant_id::text WHERE s.id::text=$1 AND (m.id::text=$2 OR m.merchant_code=$2) AND COALESCE(s.is_deleted,false)=false AND COALESCE(m.is_deleted,false)=false AND m.status='ACTIVE' LIMIT 1`, [storeId, merchantId]);
    if (!stores[0]) throw new NotFoundException('Store was not found for this merchant');
    const merchantKeys = [stores[0].merchant_id, stores[0].merchant_code].filter(Boolean).map(String);
    if ((actor.merchantId && !merchantKeys.includes(String(actor.merchantId))) || (actor.storeId && actor.storeId !== stores[0].id)) throw new ForbiddenException('Store does not match the authenticated session');
    const matchingMerchantClaim = Boolean(actor.merchantId && merchantKeys.includes(String(actor.merchantId)));
    if (!matchingMerchantClaim && actor.role !== 'OWNER' && actor.role !== 'POS_EMPLOYEE') {
      const [owner] = await db.query(`SELECT u.id FROM public.users u JOIN public.merchants m ON m.id::text=$2 WHERE u.id::text=$1 AND u.status='ACTIVE' AND ((u.merchant_id::text=m.id::text OR u.merchant_id::text=m.merchant_code) OR (NULLIF(u.merchant_id::text,'') IS NULL AND lower(u.email)=lower(m.email)))`, [actor.id, stores[0].merchant_id]);
      if (!owner) throw new ForbiddenException('Merchant access is required');
    }
    // Older builds created these tables before the store_ prefix was added.
    // Rename them in place so rows and the terms foreign key are preserved.
    await db.query(`DO $$ BEGIN
      IF to_regclass('public.product_attributes') IS NOT NULL
         AND to_regclass('public.store_product_attributes') IS NULL THEN
        ALTER TABLE public.product_attributes RENAME TO store_product_attributes;
      END IF;
      IF to_regclass('public.product_attribute_terms') IS NOT NULL
         AND to_regclass('public.store_product_attribute_terms') IS NULL THEN
        ALTER TABLE public.product_attribute_terms RENAME TO store_product_attribute_terms;
      END IF;
    END $$`);
    await db.query(`CREATE TABLE IF NOT EXISTS public.store_product_attributes (
      id uuid PRIMARY KEY, merchant_id uuid NOT NULL, store_id uuid NOT NULL REFERENCES public.stores(id),
      name varchar(120) NOT NULL, slug varchar(120) NOT NULL, status varchar(16) NOT NULL DEFAULT 'active',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_product_attributes_store_name_uq UNIQUE (store_id, name),
      CONSTRAINT store_product_attributes_store_slug_uq UNIQUE (store_id, slug))`);
    await db.query(`CREATE TABLE IF NOT EXISTS public.store_product_attribute_terms (
      id uuid PRIMARY KEY, attribute_id uuid NOT NULL REFERENCES public.store_product_attributes(id) ON DELETE CASCADE,
      name varchar(120) NOT NULL, slug varchar(120) NOT NULL, description text NOT NULL DEFAULT '', menu_order integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_product_attribute_terms_name_uq UNIQUE (attribute_id, name),
      CONSTRAINT store_product_attribute_terms_slug_uq UNIQUE (attribute_id, slug))`);
    return db;
  }
  private slug(value: string) { return value.normalize('NFKD').toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, ''); }
  private name(value: unknown, field = 'name') { const n = String(value ?? '').trim(); if (!n || n.length > 120) throw new BadRequestException(`${field} is required and must be at most 120 characters`); return n; }
  private presentAttribute(row: any) {
    return {
      id: row.id,
      merchant_id: row.merchant_id,
      store_id: row.store_id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }
  private async attribute(db: any, storeId: string, id: string) {
    const rows = await db.query('SELECT id,merchant_id,store_id,name,slug,status,created_at,updated_at FROM public.store_product_attributes WHERE id::text=$1 AND store_id::text=$2', [id, storeId]);
    if (!rows[0]) throw new NotFoundException('Attribute not found'); return rows[0];
  }
  async list(m: string, s: string, q: any, actor: any) {
    const db = await this.db(m,s,actor); const page = Math.max(1, Number(q.page)||1); const limit=Math.min(100,Math.max(1,Number(q.limit)||10));
    const status = ['active','inactive'].includes(q.status) ? q.status : null; const search=`%${String(q.search||'').trim()}%`;
    const params:any[]=[s,search]; let where=`a.store_id::text=$1 AND ($2='%%' OR a.name ILIKE $2 OR a.slug ILIKE $2)`;
    if(status){params.push(status);where+=` AND a.status=$${params.length}`;}
    const countRows=await db.query(`SELECT count(*)::int count FROM public.store_product_attributes a WHERE ${where}`,params);
    const order=q.sort==='created_at'?'a.created_at':q.sort==='updated_at'?'a.updated_at':'a.name'; const dir=String(q.order).toLowerCase()==='desc'?'DESC':'ASC';
    params.push(limit,(page-1)*limit);
    const data=await db.query(`SELECT a.id,a.merchant_id,a.store_id,a.name,a.slug,a.status,a.created_at,a.updated_at, (SELECT count(*)::int FROM public.store_product_attribute_terms t WHERE t.attribute_id=a.id) term_count,
      (SELECT count(*)::int FROM public.store_product_items p WHERE p.store_id=a.store_id AND p.is_deleted=false AND EXISTS
       (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.payload->'attributes')='array' THEN p.payload->'attributes' ELSE '[]'::jsonb END) x WHERE x->>'id'=a.id::text)) product_count,
      (SELECT coalesce(jsonb_agg(x.name ORDER BY x.menu_order,x.name),'[]'::jsonb) FROM (SELECT t.name,t.menu_order FROM public.store_product_attribute_terms t WHERE t.attribute_id=a.id ORDER BY t.menu_order,t.name LIMIT 5) x) term_preview
      FROM public.store_product_attributes a WHERE ${where} ORDER BY ${order} ${dir} LIMIT $${params.length-1} OFFSET $${params.length}`,params);
    const total=Number(countRows[0].count); return {success:true,data:data.map(x=>({...this.presentAttribute(x),term_count:Number(x.term_count),product_count:Number(x.product_count),term_preview:x.term_preview})),pagination:{page,limit,total,total_pages:Math.ceil(total/limit)}};
  }
  async create(m:string,s:string,b:any,actor:any){const db=await this.db(m,s,actor);const name=this.name(b.name);const slug=this.slug(this.name(b.slug||name,'slug'));if(!slug)throw new BadRequestException('Slug must contain letters or numbers');const status=b.status==='inactive'?'inactive':'active';try{const [row]=await db.query(`INSERT INTO public.store_product_attributes(id,merchant_id,store_id,name,slug,status) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,merchant_id,store_id,name,slug,status,created_at,updated_at`,[randomUUID(),m,s,name,slug,status]);return {success:true,data:this.presentAttribute(row)};}catch(e:any){if(e?.driverError?.code==='23505')throw new ConflictException('Attribute name or slug already exists in this store');throw e;}}
  async get(m:string,s:string,id:string,actor:any){const db=await this.db(m,s,actor);const a=await this.attribute(db,s,id);const terms=await db.query('SELECT * FROM public.store_product_attribute_terms WHERE attribute_id=$1 ORDER BY menu_order,name',[id]);return {success:true,data:{...a,terms}};}
  async update(m:string,s:string,id:string,b:any,actor:any){const db=await this.db(m,s,actor);await this.attribute(db,s,id);const name=b.name===undefined?undefined:this.name(b.name);const slug=b.slug===undefined?(name===undefined?undefined:this.slug(name)):this.slug(this.name(b.slug,'slug'));const status=b.status===undefined?undefined:(['active','inactive'].includes(b.status)?b.status:(()=>{throw new BadRequestException('status must be active or inactive')})());try{const sets:string[]=[];const v:any[]=[];for(const [col,val]of [['name',name],['slug',slug],['status',status]] as const)if(val!==undefined){v.push(val);sets.push(`${col}=$${v.length}`);}if(!sets.length)throw new BadRequestException('Provide a field to update');v.push(new Date(),id,s);const rows=await db.query(`UPDATE public.store_product_attributes SET ${sets.join(',')},updated_at=$${v.length-2} WHERE id::text=$${v.length-1} AND store_id::text=$${v.length} RETURNING id,merchant_id,store_id,name,slug,status,created_at,updated_at`,v);return {success:true,data:this.presentAttribute(rows[0])};}catch(e:any){if(e?.driverError?.code==='23505')throw new ConflictException('Attribute name or slug already exists in this store');throw e;}}
  async remove(m:string,s:string,id:string,actor:any){const db=await this.db(m,s,actor);await this.attribute(db,s,id);const refs=await db.query(`SELECT count(*)::int count FROM public.store_product_items p WHERE p.store_id=$1 AND p.is_deleted=false AND EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.payload->'attributes')='array' THEN p.payload->'attributes' ELSE '[]'::jsonb END) x WHERE x->>'id'=$2)`,[s,id]);if(Number(refs[0].count))throw new ConflictException({message:'Attribute is assigned to products and cannot be deleted',productCount:Number(refs[0].count)});await db.query('DELETE FROM public.store_product_attributes WHERE id=$1',[id]);return {success:true};}
  async listTerms(m:string,s:string,id:string,q:any,actor:any){const db=await this.db(m,s,actor);await this.attribute(db,s,id);const page=Math.max(1,Number(q.page)||1),limit=Math.min(100,Math.max(1,Number(q.limit)||100));const [count]=await db.query('SELECT count(*)::int count FROM public.store_product_attribute_terms WHERE attribute_id=$1',[id]);const terms=await db.query('SELECT * FROM public.store_product_attribute_terms WHERE attribute_id=$1 ORDER BY menu_order,name LIMIT $2 OFFSET $3',[id,limit,(page-1)*limit]);return {success:true,data:terms,pagination:{page,limit,total:Number(count.count),total_pages:Math.ceil(Number(count.count)/limit)}};}
  async listAllTerms(m:string,s:string,q:any,actor:any){const db=await this.db(m,s,actor);const page=Math.max(1,Number(q.page)||1),limit=Math.min(100,Math.max(1,Number(q.limit)||100));const search=String(q.search||'').trim();const where=`a.store_id=$1 AND ($2='' OR t.name ILIKE '%' || $2 || '%' OR t.slug ILIKE '%' || $2 || '%' OR a.name ILIKE '%' || $2 || '%')`;const [count]=await db.query(`SELECT count(*)::int count FROM public.store_product_attribute_terms t JOIN public.store_product_attributes a ON a.id=t.attribute_id WHERE ${where}`,[s,search]);const sort=String(q.sort||'name');const order=String(q.order||'asc').toLowerCase()==='desc'?'DESC':'ASC';const orderBy=sort==='menu_order'?`t.menu_order ${order}, t.name ASC`:sort==='created_at'?`t.created_at ${order}`:`t.name ${order}`;const data=await db.query(`SELECT t.id,t.attribute_id,t.name,t.slug,t.description,t.menu_order,t.created_at,t.updated_at,a.name AS attribute_name,a.slug AS attribute_slug FROM public.store_product_attribute_terms t JOIN public.store_product_attributes a ON a.id=t.attribute_id WHERE ${where} ORDER BY ${orderBy} LIMIT $3 OFFSET $4`,[s,search,limit,(page-1)*limit]);const total=Number(count.count);return {success:true,data,pagination:{page,limit,total,total_pages:Math.ceil(total/limit)}};}
  async addTerm(m:string,s:string,id:string,b:any,actor:any){const db=await this.db(m,s,actor);await this.attribute(db,s,id);const name=this.name(b.name);const slug=this.slug(this.name(b.slug||name,'slug'));try{const [row]=await db.query('INSERT INTO public.store_product_attribute_terms(id,attribute_id,name,slug,description,menu_order) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[randomUUID(),id,name,slug,String(b.description||''),Math.max(0,Number(b.menu_order)||0)]);return {success:true,data:row};}catch(e:any){if(e?.driverError?.code==='23505')throw new ConflictException('Term name or slug already exists for this attribute');throw e;}}
  async updateTerm(m:string,s:string,id:string,term:string,b:any,actor:any){const db=await this.db(m,s,actor);await this.attribute(db,s,id);const fields:any[]=[];const sets:string[]=[];if(b.name!==undefined){fields.push(this.name(b.name));sets.push(`name=$${fields.length}`);}if(b.slug!==undefined){fields.push(this.slug(this.name(b.slug,'slug')));sets.push(`slug=$${fields.length}`);}if(b.description!==undefined){fields.push(String(b.description));sets.push(`description=$${fields.length}`);}if(b.menu_order!==undefined){fields.push(Math.max(0,Number(b.menu_order)||0));sets.push(`menu_order=$${fields.length}`);}if(!sets.length)throw new BadRequestException('Provide a field to update');fields.push(new Date(),term,id);try{const rows=await db.query(`UPDATE public.store_product_attribute_terms SET ${sets.join(',')},updated_at=$${fields.length-2} WHERE id::text=$${fields.length-1} AND attribute_id::text=$${fields.length} RETURNING *`,fields);if(!rows[0])throw new NotFoundException('Term not found');return {success:true,data:rows[0]};}catch(e:any){if(e?.driverError?.code==='23505')throw new ConflictException('Term name or slug already exists for this attribute');throw e;}}
  async removeTerm(m:string,s:string,id:string,term:string,actor:any){
    const db=await this.db(m,s,actor);
    await this.attribute(db,s,id);
    await db.transaction(async (manager:any) => {
      const [termRow]=await manager.query(
        'SELECT id::text id,name FROM public.store_product_attribute_terms WHERE id::text=$1 AND attribute_id::text=$2 FOR UPDATE',
        [term,id],
      );
      if(!termRow) throw new NotFoundException('Term not found');

      const products=await manager.query(
        `SELECT p.id::text id,p.payload FROM public.store_product_items p
         WHERE p.store_id::text=$1 AND COALESCE(p.is_deleted,false)=false
           AND EXISTS (
             SELECT 1
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(p.payload->'attributes')='array'
                 THEN p.payload->'attributes' ELSE '[]'::jsonb END
             ) x
             WHERE x->>'id'=$2
               AND (x->'term_ids' ? $3 OR x->'options' ? $4)
           )`,
        [s,id,term,termRow.name],
      );

      const withoutValue=(values:any,target:string) => {
        if(Array.isArray(values)) return values.filter(value => String(
          value && typeof value==='object' ? (value.id ?? value.value ?? '') : value
        )!==target);
        return values;
      };
      const cleanAttribute=(value:any) => {
        if(!value || typeof value!=='object' || String(value.id ?? value.attribute_id ?? '')!==String(id)) return value;
        const next={...value};
        if(Array.isArray(next.term_ids)) next.term_ids=withoutValue(next.term_ids,String(term));
        if(Array.isArray(next.options)) next.options=withoutValue(next.options,String(termRow.name));
        if(next.option===termRow.name) delete next.option;
        return next;
      };
      const cleanList=(value:any) => Array.isArray(value) ? value.map(cleanAttribute) : value;

      for(const product of products){
        let payload=product.payload;
        if(typeof payload==='string'){
          try { payload=JSON.parse(payload); } catch { continue; }
        }
        if(!payload || typeof payload!=='object' || Array.isArray(payload)) continue;
        const updated={...payload};
        if(Array.isArray(updated.attributes)) updated.attributes=cleanList(updated.attributes);
        if(Array.isArray(updated.default_attributes)){
          updated.default_attributes=updated.default_attributes.filter((value:any) =>
            !(value && String(value.id ?? value.attribute_id ?? '')===String(id) &&
              (value.option===termRow.name || value.value===termRow.name))
          );
        }
        if(Array.isArray(updated.variations)){
          updated.variations=updated.variations.map((variation:any) => variation && typeof variation==='object'
            ? {...variation, ...(Array.isArray(variation.attributes) ? {attributes:cleanList(variation.attributes)} : {})}
            : variation);
        }
        await manager.query(
          'UPDATE public.store_product_items SET payload=$1::jsonb,updated_at=now() WHERE id::text=$2',
          [JSON.stringify(updated),product.id],
        );
      }

      await manager.query(
        'DELETE FROM public.store_product_attribute_terms WHERE id::text=$1 AND attribute_id::text=$2',
        [term,id],
      );
    });
    return {success:true};
  }
}

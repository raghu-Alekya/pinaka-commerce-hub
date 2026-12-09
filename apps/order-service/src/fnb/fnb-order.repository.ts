import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OrderRepository } from '../order.repository';
import { assertKotEditable, FnbKot, FnbKotStatus, FnbLineItem, FnbOrderDocument, FnbOrderType, includeKotInTotals } from './fnb-order.document';
import { randomUUID } from 'crypto';

export interface InsertFnbParentInput {
  merchantId: string;
  storeId: string;
  currency: string;
  timezone: string;
  document: FnbOrderDocument;
}

export interface InsertedFnbParent {
  orderId: string;
  orderNumber: string;
  document: FnbOrderDocument;
}

export interface FnbParentRecord {
  orderId: string;
  orderNumber: string;
  status: string;
  orderStatus: string;
  paymentStatus: string;
  document: FnbOrderDocument;
}

export interface ListFnbParentsQuery {
  storeId: string;
  status?: string | null;
  orderType?: string | null;
  tableId?: string | null;
  date?: string | null;
  page?: number;
  limit?: number;
}

export interface FnbParentListRow {
  orderId: string;
  orderNumber: string;
  status: string;
  orderStatus: string;
  paymentStatus: string;
  total: string;
  createdAt: string;
  orderType: string | null;
  tableId: string | null;
  tableName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  guestCount: number | null;
  orderDatetime: string | null;
  kotCount: number;
}

export interface UpdateFnbParentPatch {
  tableId?: string | null;
  tableName?: string | null;
  zoneId?: string | null;
  zoneName?: string | null;
  guestCount?: number | null;
  captainId?: string | null;
  customerName?: string | null;
  customerNote?: string | null;
  reservationId?: string | null;
}

function storeChannel(orderType: FnbOrderType): string {
  if (orderType === 'dine_in') return 'DINE_IN';
  if (orderType === 'online') return 'ONLINE_WEB';
  return 'IN_STORE_POS';
}
@Injectable()
export class FnbOrderRepository {
  constructor(@Inject(OrderRepository) private readonly orders: OrderRepository) {}

  private connection(): DataSource {
    const db = this.orders.database();
    if (!db) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    return db;
  }

  async insertParent(input: InsertFnbParentInput): Promise<InsertedFnbParent> {
    const db = this.connection();
    const orderId = randomUUID();
    const orderNumber = `#${Math.floor(1000 + Math.random() * 9000)}`;
    const now = new Date().toISOString();
    const customerName = input.document.customer_name ?? 'Walk-in Customer';

    await db.transaction(async (manager) => {
        await manager.query(
        `INSERT INTO public.store_orders (
            order_id, merchant_id, store_id, client_order_id,
            currency, timezone, order_number, customer_name, order_type,
            payment_status, tip_amount, request_payload, order_status, status_history,
            set_paid, status,
            subtotal, discount_total, fee_total, tax_total, total, grand_total,
            line_items, fee_lines, coupon_lines, tax_lines, payments, meta_data
        ) VALUES (
            $1::uuid, $2::uuid, $3::uuid, $4,
            $5, $6, $7, $8, $9,
            'PENDING', 0, $10::jsonb, 'CREATED', $11::jsonb,
            false, 'processing',
            0, 0, 0, 0, 0, 0,
            '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb
        )`,
        [
            orderId,
            input.merchantId,
            input.storeId,
            input.document.client_order_id,
            input.currency,
            input.timezone,
            orderNumber,
            customerName,
            storeChannel(input.document.order_type),
            JSON.stringify(input.document.original_payload ?? {}),
            JSON.stringify([{ from: 'NONE', to: 'CREATED', at: now, reason: 'F&B parent created' }]),
        ],
        );

        await manager.query(
        `INSERT INTO public.store_orders_meta (order_id, meta_key, meta_value)
        VALUES
            ($1::uuid, 'fnb_order', $2::jsonb),
            ($1::uuid, 'order_vertical', '"fnb"'::jsonb)`,
        [orderId, JSON.stringify(input.document)],
        );
    });

    return { orderId, orderNumber, document: input.document };
    }

    async findParent(storeId: string, orderId: string): Promise<FnbParentRecord | null> {
      const db = this.connection();
      const rows = await db.query(
        `SELECT sale.order_id::text AS order_id,
                sale.order_number,
                sale.status,
                sale.order_status,
                sale.payment_status,
                doc.meta_value AS document
          FROM public.store_orders AS sale
          JOIN public.store_orders_meta AS doc
            ON doc.order_id = sale.order_id
            AND doc.meta_key = 'fnb_order'
          JOIN public.store_orders_meta AS vertical
            ON vertical.order_id = sale.order_id
            AND vertical.meta_key = 'order_vertical'
            AND vertical.meta_value = '"fnb"'::jsonb
          WHERE sale.store_id = $1::uuid
            AND sale.order_id = $2::uuid
          LIMIT 1`,
        [storeId, orderId],
      );
      const row = rows[0] as {
        order_id: string;
        order_number: string;
        status: string;
        order_status: string;
        payment_status: string;
        document: FnbOrderDocument | string;
      } | undefined;
      if (!row) return null;
      const document = typeof row.document === 'string'
        ? JSON.parse(row.document) as FnbOrderDocument
        : row.document;
      return {
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        document,
      };
    }

    async listParents(query: ListFnbParentsQuery): Promise<{ rows: FnbParentListRow[]; total: number }> {
      const db = this.connection();
      const page = Math.max(1, query.page ?? 1);
      const limit = Math.min(100, Math.max(1, query.limit ?? 50));
      const offset = (page - 1) * limit;
      const filters = [query.storeId, query.status ?? null, query.orderType ?? null, query.tableId ?? null, query.date ?? null];
      const where = `
        WHERE sale.store_id = $1::uuid
          AND ($2::text IS NULL OR sale.status = $2)
          AND ($3::text IS NULL OR doc.meta_value->>'order_type' = $3)
          AND ($4::text IS NULL OR doc.meta_value->>'table_id' = $4)
          AND ($5::date IS NULL OR (sale.created_at AT TIME ZONE sale.timezone)::date = $5::date)
      `;
      const from = `
        FROM public.store_orders AS sale
        JOIN public.store_orders_meta AS doc
          ON doc.order_id = sale.order_id
        AND doc.meta_key = 'fnb_order'
        JOIN public.store_orders_meta AS vertical
          ON vertical.order_id = sale.order_id
        AND vertical.meta_key = 'order_vertical'
        AND vertical.meta_value = '"fnb"'::jsonb
        ${where}
      `;
      const countRows = await db.query(`SELECT count(*)::int AS total ${from}`, filters);
      const total = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
      const rows = await db.query(
        `SELECT sale.order_id::text AS order_id,
                sale.order_number,
                sale.status,
                sale.order_status,
                sale.payment_status,
                sale.total::text AS total,
                sale.created_at,
                doc.meta_value->>'order_type' AS order_type,
                doc.meta_value->>'table_id' AS table_id,
                doc.meta_value->>'table_name' AS table_name,
                doc.meta_value->>'zone_id' AS zone_id,
                doc.meta_value->>'zone_name' AS zone_name,
                doc.meta_value->>'guest_count' AS guest_count,
                doc.meta_value->>'order_datetime' AS order_datetime,
                jsonb_array_length(COALESCE(doc.meta_value->'kots', '[]'::jsonb))::int AS kot_count
        ${from}
        ORDER BY sale.created_at DESC
        LIMIT $6 OFFSET $7`,
        [...filters, limit, offset],
      );
      return {
        total,
        rows: (rows as Array<Record<string, unknown>>).map((row) => ({
          orderId: String(row.order_id),
          orderNumber: String(row.order_number ?? ''),
          status: String(row.status),
          orderStatus: String(row.order_status),
          paymentStatus: String(row.payment_status),
          total: String(row.total ?? '0'),
          createdAt: new Date(String(row.created_at)).toISOString(),
          orderType: row.order_type == null ? null : String(row.order_type),
          tableId: row.table_id == null ? null : String(row.table_id),
          tableName: row.table_name == null ? null : String(row.table_name),
          zoneId: row.zone_id == null ? null : String(row.zone_id),
          zoneName: row.zone_name == null ? null : String(row.zone_name),
          guestCount: row.guest_count == null ? null : Number(row.guest_count),
          orderDatetime: row.order_datetime == null ? null : String(row.order_datetime),
          kotCount: Number(row.kot_count ?? 0),
        })),
      };
    }


    async updateParentDetails(input: {
      storeId: string;
      orderId: string;
      expectedRevision: number;
      patch: UpdateFnbParentPatch;
    }): Promise<FnbParentRecord | null> {
      const db = this.connection();
      return db.transaction(async (manager) => {
        const locked = await manager.query(
          `SELECT sale.order_id::text AS order_id,
                  sale.order_number,
                  sale.status,
                  sale.order_status,
                  sale.payment_status
            FROM public.store_orders AS sale
            WHERE sale.store_id = $1::uuid
              AND sale.order_id = $2::uuid
            FOR UPDATE`,
          [input.storeId, input.orderId],
        );
        const row = locked[0] as {
          order_id: string;
          order_number: string;
          status: string;
          order_status: string;
          payment_status: string;
        } | undefined;
        if (!row) return null;
        if (row.status === 'completed' || row.status === 'cancelled') {
          throw new ConflictException(`F&B order '${input.orderId}' can no longer be updated`);
        }

        const meta = await manager.query(
          `SELECT doc.meta_value AS document
            FROM public.store_orders_meta AS doc
            JOIN public.store_orders_meta AS vertical
              ON vertical.order_id = doc.order_id
              AND vertical.meta_key = 'order_vertical'
              AND vertical.meta_value = '"fnb"'::jsonb
            WHERE doc.order_id = $1::uuid
              AND doc.meta_key = 'fnb_order'`,
          [input.orderId],
        );
        if (!meta.length) return null;
        const document = meta[0].document as FnbOrderDocument;
        if (document.revisions.length !== input.expectedRevision) {
          throw new ConflictException(`F&B order revision is ${document.revisions.length}`);
        }

        const patch = input.patch;
        if (patch.tableId !== undefined) document.table_id = patch.tableId;
        if (patch.tableName !== undefined) document.table_name = patch.tableName;
        if (patch.zoneId !== undefined) document.zone_id = patch.zoneId;
        if (patch.zoneName !== undefined) document.zone_name = patch.zoneName;
        if (patch.guestCount !== undefined) {
          if (patch.guestCount !== null && (!Number.isInteger(patch.guestCount) || patch.guestCount < 1)) {
            throw new BadRequestException('guest_count must be a positive integer');
          }
          document.guest_count = patch.guestCount;
        }
        if (patch.captainId !== undefined) document.captain_id = patch.captainId;
        if (patch.customerName !== undefined) document.customer_name = patch.customerName;
        if (patch.customerNote !== undefined) document.customer_note = patch.customerNote;
        if (patch.reservationId !== undefined) document.reservation_id = patch.reservationId;

        if (document.order_type === 'dine_in' && (!document.table_id || !document.zone_id)) {
          throw new BadRequestException('dine_in requires table_id and zone_id');
        }
        if (document.order_type === 'dine_in' && document.table_id) {
          const open = await manager.query(
            `SELECT sale.order_id
              FROM public.store_orders AS sale
              JOIN public.store_orders_meta AS doc
                ON doc.order_id = sale.order_id
                AND doc.meta_key = 'fnb_order'
              WHERE sale.store_id = $1::uuid
                AND sale.order_id <> $2::uuid
                AND sale.status = 'processing'
                AND doc.meta_value->>'order_type' = 'dine_in'
                AND doc.meta_value->>'table_id' = $3
              LIMIT 1`,
            [input.storeId, input.orderId, document.table_id],
          );
          if (open.length) throw new ConflictException(`Table '${document.table_id}' already has an open F&B check`);
        }

        document.revisions.push({
          revision: document.revisions.length + 1,
          action: 'update_parent',
          kot_id: null,
          at: new Date().toISOString(),
          actor: document.captain_id,
        });

        await manager.query(
          `UPDATE public.store_orders_meta
              SET meta_value = $2::jsonb, updated_at = now()
            WHERE order_id = $1::uuid
              AND meta_key = 'fnb_order'`,
          [input.orderId, JSON.stringify(document)],
        );
        if (patch.customerName !== undefined) {
          await manager.query(
            `UPDATE public.store_orders
                SET customer_name = $2, updated_at = now()
              WHERE order_id = $1::uuid`,
            [input.orderId, document.customer_name ?? 'Walk-in Customer'],
          );
        }

        return {
          orderId: row.order_id,
          orderNumber: row.order_number,
          status: row.status,
          orderStatus: row.order_status,
          paymentStatus: row.payment_status,
          document,
        };
      });
    }
    
    async addKot(input: {
      storeId: string;
      orderId: string;
      expectedRevision?: number;
      kot: FnbKot;
      actor?: string | null;
    }): Promise<FnbParentRecord | null> {
      const db = this.connection();
      return db.transaction(async (manager) => {
        const locked = await manager.query(
          `SELECT sale.order_id::text AS order_id,
                  sale.order_number,
                  sale.status,
                  sale.order_status,
                  sale.payment_status
            FROM public.store_orders AS sale
            WHERE sale.store_id = $1::uuid
              AND sale.order_id = $2::uuid
            FOR UPDATE`,
          [input.storeId, input.orderId],
        );
        const row = locked[0] as {
          order_id: string;
          order_number: string;
          status: string;
          order_status: string;
          payment_status: string;
        } | undefined;
        if (!row) return null;
        if (row.status === 'completed' || row.status === 'cancelled') {
          throw new ConflictException(`F&B order '${input.orderId}' can no longer be updated`);
        }

        const meta = await manager.query(
          `SELECT doc.meta_value AS document
            FROM public.store_orders_meta AS doc
            JOIN public.store_orders_meta AS vertical
              ON vertical.order_id = doc.order_id
              AND vertical.meta_key = 'order_vertical'
              AND vertical.meta_value = '"fnb"'::jsonb
            WHERE doc.order_id = $1::uuid
              AND doc.meta_key = 'fnb_order'`,
          [input.orderId],
        );
        if (!meta.length) return null;
        const document = meta[0].document as FnbOrderDocument;
        if (input.expectedRevision != null && document.revisions.length !== input.expectedRevision) {
          throw new ConflictException(`F&B order revision is ${document.revisions.length}`);
        }
        const duplicate = document.kots.some(
          (existing) => existing.kot_id.toLowerCase() === input.kot.kot_id.toLowerCase(),
        );
        if (duplicate) throw new ConflictException(`KOT '${input.kot.kot_id}' already exists`);

        const nextNumber = document.kots.reduce((max, kot) => Math.max(max, kot.kot_number), 0) + 1;
        const kot = input.kot;
        kot.kot_number = nextNumber;
        kot.kot_label = `KOT#${String(nextNumber).padStart(4, '0')}`;
        document.kots.push(kot);
        document.revisions.push({
          revision: document.revisions.length + 1,
          action: 'create_kot',
          kot_id: kot.kot_id,
          at: new Date().toISOString(),
          actor: input.actor ?? document.captain_id,
        });

        await manager.query(
          `UPDATE public.store_orders_meta
              SET meta_value = $2::jsonb, updated_at = now()
            WHERE order_id = $1::uuid
              AND meta_key = 'fnb_order'`,
          [input.orderId, JSON.stringify(document)],
        );

        return {
          orderId: row.order_id,
          orderNumber: row.order_number,
          status: row.status,
          orderStatus: row.order_status,
          paymentStatus: row.payment_status,
          document,
        };
      });
    }

  async updateKotLines(input: {
    storeId: string;
    orderId: string;
    kotId: string;
    expectedRevision?: number;
    lineItems: FnbLineItem[];
    note?: string | null;
    kotTotal?: number | null;
    actor?: string | null;
  }): Promise<FnbParentRecord | null> {
    if (!input.lineItems.length) {
      throw new BadRequestException('A KOT requires at least one line item');
    }
    const db = this.connection();
    return db.transaction(async (manager) => {
      const locked = await manager.query(
        `SELECT sale.order_id::text AS order_id,
                sale.order_number,
                sale.status,
                sale.order_status,
                sale.payment_status
          FROM public.store_orders AS sale
          WHERE sale.store_id = $1::uuid
            AND sale.order_id = $2::uuid
          FOR UPDATE`,
        [input.storeId, input.orderId],
      );
      const row = locked[0] as {
        order_id: string;
        order_number: string;
        status: string;
        order_status: string;
        payment_status: string;
      } | undefined;
      if (!row) return null;
      if (row.status === 'completed' || row.status === 'cancelled') {
        throw new ConflictException(`F&B order '${input.orderId}' can no longer be updated`);
      }

      const meta = await manager.query(
        `SELECT doc.meta_value AS document
          FROM public.store_orders_meta AS doc
          JOIN public.store_orders_meta AS vertical
            ON vertical.order_id = doc.order_id
            AND vertical.meta_key = 'order_vertical'
            AND vertical.meta_value = '"fnb"'::jsonb
          WHERE doc.order_id = $1::uuid
            AND doc.meta_key = 'fnb_order'`,
        [input.orderId],
      );
      if (!meta.length) return null;
      const document = meta[0].document as FnbOrderDocument;
      if (input.expectedRevision != null && document.revisions.length !== input.expectedRevision) {
        throw new ConflictException(`F&B order revision is ${document.revisions.length}`);
      }

      const key = input.kotId.trim().toLowerCase();
      const kot = document.kots.find((item) =>
        String(item.kot_number) === input.kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!kot) throw new NotFoundException(`KOT '${input.kotId}' was not found`);
      assertKotEditable(kot.status);

      kot.line_items = input.lineItems;
      if (input.note !== undefined) kot.note = input.note;
      if (input.kotTotal !== undefined) kot.kot_total = input.kotTotal;
      kot.revision += 1;
      document.revisions.push({
        revision: document.revisions.length + 1,
        action: 'update_kot',
        kot_id: kot.kot_id,
        at: new Date().toISOString(),
        actor: input.actor ?? document.captain_id,
      });

      await manager.query(
        `UPDATE public.store_orders_meta
            SET meta_value = $2::jsonb, updated_at = now()
          WHERE order_id = $1::uuid
            AND meta_key = 'fnb_order'`,
        [input.orderId, JSON.stringify(document)],
      );

      return {
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        document,
      };
    });
  }

  async updateKotStatus(input: {
    storeId: string;
    orderId: string;
    kotId: string;
    status: FnbKotStatus;
    expectedRevision?: number;
    actor?: string | null;
  }): Promise<FnbParentRecord | null> {
    const db = this.connection();
    return db.transaction(async (manager) => {
      const locked = await manager.query(
        `SELECT sale.order_id::text AS order_id,
                sale.order_number,
                sale.status,
                sale.order_status,
                sale.payment_status
          FROM public.store_orders AS sale
          WHERE sale.store_id = $1::uuid
            AND sale.order_id = $2::uuid
          FOR UPDATE`,
        [input.storeId, input.orderId],
      );
      const row = locked[0] as {
        order_id: string;
        order_number: string;
        status: string;
        order_status: string;
        payment_status: string;
      } | undefined;
      if (!row) return null;
      if (row.status === 'completed' || row.status === 'cancelled') {
        throw new ConflictException(`F&B order '${input.orderId}' can no longer be updated`);
      }

      const meta = await manager.query(
        `SELECT doc.meta_value AS document
          FROM public.store_orders_meta AS doc
          JOIN public.store_orders_meta AS vertical
            ON vertical.order_id = doc.order_id
            AND vertical.meta_key = 'order_vertical'
            AND vertical.meta_value = '"fnb"'::jsonb
          WHERE doc.order_id = $1::uuid
            AND doc.meta_key = 'fnb_order'`,
        [input.orderId],
      );
      if (!meta.length) return null;
      const document = meta[0].document as FnbOrderDocument;
      if (input.expectedRevision != null && document.revisions.length !== input.expectedRevision) {
        throw new ConflictException(`F&B order revision is ${document.revisions.length}`);
      }

      const key = input.kotId.trim().toLowerCase();
      const kot = document.kots.find((item) =>
        String(item.kot_number) === input.kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!kot) throw new NotFoundException(`KOT '${input.kotId}' was not found`);
      if (kot.status === input.status) {
        return {
          orderId: row.order_id,
          orderNumber: row.order_number,
          status: row.status,
          orderStatus: row.order_status,
          paymentStatus: row.payment_status,
          document,
        };
      }

      const previous = kot.status;
      kot.status = input.status;
      kot.include_in_totals = includeKotInTotals(input.status);
      kot.revision += 1;
      kot.status_history.push({
        from: previous,
        to: input.status,
        at: new Date().toISOString(),
        actor: input.actor ?? document.captain_id,
        reason: 'KOT status updated',
      });
      document.revisions.push({
        revision: document.revisions.length + 1,
        action: 'update_kot_status',
        kot_id: kot.kot_id,
        at: new Date().toISOString(),
        actor: input.actor ?? document.captain_id,
      });

      await manager.query(
        `UPDATE public.store_orders_meta
            SET meta_value = $2::jsonb, updated_at = now()
          WHERE order_id = $1::uuid
            AND meta_key = 'fnb_order'`,
        [input.orderId, JSON.stringify(document)],
      );

      return {
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        document,
      };
    });
  }

  async markKotItemsServed(input: {
    storeId: string;
    orderId: string;
    kotId: string;
    itemIds: string[];
    expectedRevision?: number;
    actor?: string | null;
  }): Promise<FnbParentRecord | null> {
    if (!input.itemIds.length) throw new BadRequestException('items is required');
    const db = this.connection();
    return db.transaction(async (manager) => {
      const locked = await manager.query(
        `SELECT sale.order_id::text AS order_id,
                sale.order_number,
                sale.status,
                sale.order_status,
                sale.payment_status
          FROM public.store_orders AS sale
          WHERE sale.store_id = $1::uuid
            AND sale.order_id = $2::uuid
          FOR UPDATE`,
        [input.storeId, input.orderId],
      );
      const row = locked[0] as {
        order_id: string;
        order_number: string;
        status: string;
        order_status: string;
        payment_status: string;
      } | undefined;
      if (!row) return null;
      if (row.status === 'completed' || row.status === 'cancelled') {
        throw new ConflictException(`F&B order '${input.orderId}' can no longer be updated`);
      }

      const meta = await manager.query(
        `SELECT doc.meta_value AS document
          FROM public.store_orders_meta AS doc
          JOIN public.store_orders_meta AS vertical
            ON vertical.order_id = doc.order_id
            AND vertical.meta_key = 'order_vertical'
            AND vertical.meta_value = '"fnb"'::jsonb
          WHERE doc.order_id = $1::uuid
            AND doc.meta_key = 'fnb_order'`,
        [input.orderId],
      );
      if (!meta.length) return null;
      const document = meta[0].document as FnbOrderDocument;
      if (input.expectedRevision != null && document.revisions.length !== input.expectedRevision) {
        throw new ConflictException(`F&B order revision is ${document.revisions.length}`);
      }

      const key = input.kotId.trim().toLowerCase();
      const kot = document.kots.find((item) =>
        String(item.kot_number) === input.kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!kot) throw new NotFoundException(`KOT '${input.kotId}' was not found`);
      if (kot.status === 'cancelled') throw new ConflictException(`KOT '${input.kotId}' is cancelled`);

      let changed = false;
      let matched = false;
      for (const raw of input.itemIds) {
        const token = raw.trim().toLowerCase();
        const indexNumber = Number(token);
        kot.line_items.forEach((line, index) => {
          const hit = (line.item_id != null && line.item_id.toLowerCase() === token)
            || line.product_id.toLowerCase() === token
            || (Number.isInteger(indexNumber) && indexNumber === index + 1);
          if (!hit) return;
          matched = true;
          if (line.item_status !== 'served') {
            line.item_status = 'served';
            changed = true;
          }
        });
      }
      if (!matched) throw new NotFoundException(`KOT item was not found`);

      const record = {
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        document,
      };
      if (!changed) return record;

      const actor = input.actor ?? document.captain_id;
      const at = new Date().toISOString();
      const allServed = kot.line_items.every((line) => line.item_status === 'served');
      if (allServed && kot.status !== 'served' && kot.status !== 'completed') {
        const previous = kot.status;
        kot.status = 'served';
        kot.include_in_totals = includeKotInTotals('served');
        kot.status_history.push({
          from: previous,
          to: 'served',
          at,
          actor,
          reason: 'All items served',
        });
      }
      kot.revision += 1;
      document.revisions.push({
        revision: document.revisions.length + 1,
        action: 'serve_kot_item',
        kot_id: kot.kot_id,
        at,
        actor,
      });

      await manager.query(
        `UPDATE public.store_orders_meta
            SET meta_value = $2::jsonb, updated_at = now()
          WHERE order_id = $1::uuid
            AND meta_key = 'fnb_order'`,
        [input.orderId, JSON.stringify(document)],
      );
      return record;
    });
  }
}
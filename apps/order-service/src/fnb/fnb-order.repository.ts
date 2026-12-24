import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, InternalServerErrorException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { OrderRepository } from '../order.repository';
import { assertKotEditable, FnbKot, FnbKotStatus, FnbLineItem, FnbOrderDocument, FnbOrderType, FnbValidationError, includeKotInTotals } from './fnb-order.document';
import {
  normalizeFnbModifierRequests,
  readFnbTaxConfiguration,
  resolveFnbCatalogProduct,
  resolveFnbModifiers,
  type FnbCatalogModifier,
  type FnbCatalogModifierRow,
  type FnbCatalogProductRow,
  type FnbCatalogSelection,
  type FnbModifierRequest,
  type FnbTaxConfiguration,
} from './fnb-pricing';
import { fnbParentCancelBlocker, fnbParentCompleteBlocker, type FnbStoredCoupon } from './fnb-adjust';
import { calculateFnbParentBill } from './fnb-parent.calculate';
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
  createdVia: string;
  document: FnbOrderDocument | null;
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

  /**
   * Loads one store catalog product and resolves its price.
   * A product UUID loads that row. A variation UUID alone finds the parent that owns it.
   */
  async findCatalogProduct(input: {
    storeId: string;
    productId?: string | null;
    variationId?: string | null;
    now?: Date;
  }): Promise<FnbCatalogSelection> {
    const db = this.connection();
    const storeId = catalogUuid(input.storeId, 'store_id', 'store_id must be a PCH UUID');
    const productId = catalogText(input.productId);
    const variationId = catalogText(input.variationId);
    if (!productId && !variationId) {
      throw new FnbValidationError('product_id', 'product_id or variation_id is required');
    }

    if (productId) {
      if (!CATALOG_UUID.test(productId)) {
        throw new FnbValidationError('product_id', 'product_id must be a PCH UUID');
      }
      const rows = await db.query(CATALOG_PRODUCT_SQL, [storeId, productId.toLowerCase()]);
      return resolveFnbCatalogProduct({
        storeId,
        productId,
        variationId,
        product: rows[0] ? mapCatalogProductRow(rows[0]) : null,
        now: input.now,
      });
    }

    if (!CATALOG_UUID.test(variationId)) {
      throw new FnbValidationError('variation_id', 'variation_id must be a PCH UUID');
    }
    const matches = await db.query(CATALOG_VARIATION_SQL, [storeId, variationId.toLowerCase()]);
    if (matches.length > 1) {
      throw new ConflictException(`Variation '${variationId}' matches more than one product`);
    }
    if (!matches.length) {
      throw new FnbValidationError('variation_id', `Variation '${variationId}' was not found`);
    }
    const product = mapCatalogProductRow(matches[0]);
    return resolveFnbCatalogProduct({
      storeId,
      productId: product.id,
      variationId,
      product,
      now: input.now,
    });
  }

  /**
   * Loads the selected modifiers for this store and prices them from the catalog.
   * A line with no modifiers returns an empty list.
   */
  async findCatalogModifiers(input: {
    storeId: string;
    modifiers: FnbModifierRequest[];
  }): Promise<FnbCatalogModifier[]> {
    const requests = normalizeFnbModifierRequests(input.modifiers);
    if (!requests.length) return [];
    const db = this.connection();
    const storeId = catalogUuid(input.storeId, 'store_id', 'store_id must be a PCH UUID');
    const rows = await db.query(CATALOG_MODIFIER_SQL, [storeId, requests.map((request) => request.modifierId)]);
    return resolveFnbModifiers({
      storeId,
      requests,
      rows: (rows as Record<string, unknown>[]).map(mapCatalogModifierRow),
    });
  }

  /**
   * Loads this store's currency and tax settings.
   * A store with no tax settings is rejected so a KOT is not priced at zero by mistake.
   */
  async findStoreTaxConfiguration(storeId: string): Promise<FnbTaxConfiguration> {
    const db = this.connection();
    const store = catalogUuid(storeId, 'store_id', 'store_id must be a PCH UUID');
    let rows: Array<{ configurationValue?: unknown }> = [];
    try {
      rows = await db.query(STORE_TAX_SQL, [store]);
    } catch (error: unknown) {
      const code = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code === '42P01' || code === '42703') {
        throw new FnbValidationError('tax', 'Store tax settings are not configured');
      }
      throw error;
    }
    const value = rows[0]?.configurationValue;
    const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
    return readFnbTaxConfiguration(parsed ?? null);
  }

  async findStoreCoupon(storeId: string, code: string): Promise<FnbStoredCoupon | null> {
    const db = this.connection();
    const store = catalogUuid(storeId, 'store_id', 'store_id must be a PCH UUID');
    const couponCode = code.trim();
    if (!couponCode) throw new FnbValidationError('coupon_lines', 'Coupon code is required');
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = await db.query(
        `SELECT code,
                amount::text AS amount,
                discount_type AS "discountType",
                date_expires AS "dateExpires",
                product_ids AS "productIds",
                minimum_amount::text AS "minimumAmount",
                maximum_amount::text AS "maximumAmount",
                usage_limit AS "usageLimit",
                usage_count AS "usageCount",
                exclude_sale_items AS "excludeSaleItems"
           FROM public.store_coupons
          WHERE store_id = $1::uuid
            AND lower(code) = lower($2)
            AND deleted_at IS NULL
          LIMIT 1`,
        [store, couponCode],
      );
    } catch (error: unknown) {
      const codeValue = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (codeValue === '42P01' || codeValue === '42703') {
        throw new FnbValidationError('coupon_lines', 'The coupon code is invalid.');
      }
      throw error;
    }
    const row = rows[0];
    if (!row) return null;
    return {
      code: String(row.code),
      discountType: String(row.discountType ?? 'fixed_cart'),
      amount: Number(row.amount ?? 0),
      productIds: textList(row.productIds),
      dateExpires: row.dateExpires ? new Date(String(row.dateExpires)) : null,
      minimumAmount: Number(row.minimumAmount ?? 0),
      maximumAmount: Number(row.maximumAmount ?? 0),
      usageLimit: row.usageLimit == null ? null : Number(row.usageLimit),
      usageCount: Number(row.usageCount ?? 0),
      excludeSaleItems: row.excludeSaleItems === true,
    };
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
        if (input.document.order_type === 'dine_in' && input.document.table_id) {
          const blocked = await manager.query(
            `UPDATE public.store_tables
                SET status = 'OCCUPIED',
                    updated_at = now()
              WHERE uuid = $1::uuid
                AND store_id = $2::uuid
                AND COALESCE(is_deleted, false) = false
                AND status = 'AVAILABLE'
              RETURNING uuid::text AS uuid`,
            [input.document.table_id, input.storeId],
          );
          if (!blocked.length) {
            throw new ConflictException(`Table '${input.document.table_id}' is not available`);
          }
        }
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
      const createdVia = "lower(COALESCE(NULLIF(sale.request_payload->>'created_via', ''), NULLIF(doc.meta_value->>'created_via', ''), NULLIF((SELECT entry->>'value' FROM jsonb_array_elements(COALESCE(sale.meta_data, '[]'::jsonb)) AS entry WHERE entry->>'key' IN ('order_created_via', 'created_via') LIMIT 1), ''), 'rest-api'))";
      const listStatus = `CASE WHEN doc.meta_value->>'order_type' IN ('dine_in', 'takeaway')
        AND sale.status = 'processing' AND sale.payment_status = 'PAID'
        THEN 'completed' ELSE sale.status END`;
      const listOrderStatus = `CASE WHEN doc.meta_value->>'order_type' IN ('dine_in', 'takeaway')
        AND sale.status = 'processing' AND sale.payment_status = 'PAID'
        THEN 'COMPLETED' ELSE sale.order_status END`;
      const filters = [query.storeId, query.status ?? null, query.orderType ?? null, query.tableId ?? null, query.date ?? null];
      const where = `
        WHERE sale.store_id = $1::uuid
          AND ($2::text IS NULL OR ${listStatus} = $2)
          AND ($3::text IS NULL OR COALESCE(doc.meta_value->>'order_type', CASE WHEN ${createdVia} IN ('orderout', 'online') THEN 'online' END) = $3)
          AND ($4::text IS NULL OR doc.meta_value->>'table_id' = $4)
          AND ($5::date IS NULL OR (sale.created_at AT TIME ZONE sale.timezone)::date = $5::date)
      `;
      const from = `
        FROM public.store_orders AS sale
        LEFT JOIN public.store_orders_meta AS doc
          ON doc.order_id = sale.order_id
        AND doc.meta_key = 'fnb_order'
        LEFT JOIN public.store_orders_meta AS vertical
          ON vertical.order_id = sale.order_id
        AND vertical.meta_key = 'order_vertical'
        AND vertical.meta_value = '"fnb"'::jsonb
        ${where}
          AND ((doc.order_id IS NOT NULL AND vertical.order_id IS NOT NULL) OR ${createdVia} IN ('orderout', 'online'))
      `;
      const countRows = await db.query(`SELECT count(*)::int AS total ${from}`, filters);
      const total = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
      const rows = await db.query(
        `SELECT sale.order_id::text AS order_id,
                sale.order_number,
                doc.meta_value AS document,
                ${createdVia} AS created_via,
                ${listStatus} AS status,
                ${listOrderStatus} AS order_status,
                sale.payment_status,
                sale.total::text AS total,
                sale.created_at,
                COALESCE(doc.meta_value->>'order_type', CASE WHEN ${createdVia} IN ('orderout', 'online') THEN 'online' END) AS order_type,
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
          createdVia: String(row.created_via ?? 'rest-api'),
          document: row.document as FnbOrderDocument,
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

        const isKioskDineIn = document.order_type === 'dine_in'
          && String(document.created_via ?? '').trim().toLowerCase() === 'kioskapp';
        if (document.order_type === 'dine_in' && !isKioskDineIn && (!document.table_id || !document.zone_id)) {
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
                AND COALESCE(sale.payment_status, 'PENDING') <> 'PAID'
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

    async applyParentAdjustment(input: {
      storeId: string;
      orderId: string;
      expectedRevision?: number;
      actor?: string | null;
      change: (document: FnbOrderDocument, gross: number) => void | Promise<void>;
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

        const configuration = await loadTaxConfiguration(manager, input.storeId);
        const gross = calculateFnbParentBill({ document, configuration }).grossTotal;
        await input.change(document, gross);

        document.revisions.push({
          revision: document.revisions.length + 1,
          action: 'update_parent',
          kot_id: null,
          at: new Date().toISOString(),
          actor: input.actor ?? document.captain_id,
        });
        await syncFnbParentBill(manager, input.storeId, input.orderId, document);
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

    async completeParent(input: {
      storeId: string;
      orderId: string;
      expectedRevision: number;
      actor?: string | null;
      zoneId?: string | null;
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
        if (input.zoneId && document.zone_id && input.zoneId !== document.zone_id) {
          throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
        }
        const blocked = fnbParentCompleteBlocker(document);
        if (blocked) throw new BadRequestException(blocked);

        const at = new Date().toISOString();
        document.revisions.push({
          revision: document.revisions.length + 1,
          action: 'complete_parent',
          kot_id: null,
          at,
          actor: input.actor ?? document.captain_id,
        });
        await manager.query(
          `UPDATE public.store_orders_meta
              SET meta_value = $2::jsonb, updated_at = now()
            WHERE order_id = $1::uuid
              AND meta_key = 'fnb_order'`,
          [input.orderId, JSON.stringify(document)],
        );
        await manager.query(
          `UPDATE public.store_orders
              SET status = 'completed',
                  order_status = 'COMPLETED',
                  status_history = COALESCE(status_history, '[]'::jsonb) || $2::jsonb,
                  updated_at = now()
            WHERE order_id = $1::uuid`,
          [input.orderId, JSON.stringify([{ from: row.order_status, to: 'COMPLETED', at, reason: 'F&B parent completed' }])],
        );
        const couponCode = document.coupon_lines[0]?.code?.trim();
        if (couponCode) await countCouponUse(manager, input.storeId, couponCode);
        if (document.order_type === 'dine_in' && document.table_id) {
          await manager.query(
            `UPDATE public.store_tables
                SET status = 'AVAILABLE',
                    updated_at = now()
              WHERE uuid = $1::uuid
                AND store_id = $2::uuid
                AND COALESCE(is_deleted, false) = false
                AND status IN ('OCCUPIED', 'DINE_IN', 'READY_TO_PAY')
                AND NOT EXISTS (
                  SELECT 1
                    FROM public.store_orders AS sale
                    JOIN public.store_orders_meta AS other
                      ON other.order_id = sale.order_id
                    AND other.meta_key = 'fnb_order'
                  WHERE sale.store_id = $2::uuid
                    AND sale.order_id <> $3::uuid
                    AND sale.status = 'processing'
                    AND COALESCE(sale.payment_status, 'PENDING') <> 'PAID'
                    AND other.meta_value->>'order_type' = 'dine_in'
                    AND other.meta_value->>'table_id' = $1
                )`,
            [document.table_id, input.storeId, input.orderId],
          );
        }
        return {
          orderId: row.order_id,
          orderNumber: row.order_number,
          status: 'completed',
          orderStatus: 'COMPLETED',
          paymentStatus: row.payment_status,
          document,
        };
      });
    }

    async cancelParent(input: {
      storeId: string;
      orderId: string;
      expectedRevision: number;
      mode: 'parent' | 'takeaway' | 'completed';
      actor?: string | null;
      zoneId?: string | null;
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
        if (row.status === 'cancelled') {
          throw new ConflictException(`F&B order '${input.orderId}' can no longer be updated`);
        }
        if (input.mode !== 'completed' && row.status === 'completed') {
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
        if (input.zoneId && document.zone_id && input.zoneId !== document.zone_id) {
          throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
        }
        if (input.mode === 'parent' && document.order_type === 'takeaway') {
          throw new ForbiddenException('Please select valid parent order id.');
        }
        if (input.mode === 'takeaway' && document.order_type !== 'takeaway') {
          throw new ForbiddenException('Please select valid parent order id.');
        }
        if (input.mode === 'parent') {
          const blocked = fnbParentCancelBlocker(document);
          if (blocked) throw new ForbiddenException(blocked);
        }
        if (input.mode === 'completed') {
          const at = new Date().toISOString();
          for (const kot of document.kots) {
            if (kot.status === 'cancelled') continue;
            const previous = kot.status;
            kot.status = 'cancelled';
            kot.include_in_totals = includeKotInTotals('cancelled');
            kot.revision += 1;
            kot.status_history.push({
              from: previous,
              to: 'cancelled',
              at,
              actor: input.actor ?? document.captain_id,
              reason: 'Parent order cancelled',
            });
          }
        }

        const at = new Date().toISOString();
        document.revisions.push({
          revision: document.revisions.length + 1,
          action: 'cancel_parent',
          kot_id: null,
          at,
          actor: input.actor ?? document.captain_id,
        });
        await manager.query(
          `UPDATE public.store_orders_meta
              SET meta_value = $2::jsonb, updated_at = now()
            WHERE order_id = $1::uuid
              AND meta_key = 'fnb_order'`,
          [input.orderId, JSON.stringify(document)],
        );
        await manager.query(
          `UPDATE public.store_orders
              SET status = 'cancelled',
                  order_status = 'CANCELLED',
                  status_history = COALESCE(status_history, '[]'::jsonb) || $2::jsonb,
                  updated_at = now()
            WHERE order_id = $1::uuid`,
          [input.orderId, JSON.stringify([{ from: row.order_status, to: 'CANCELLED', at, reason: 'F&B parent cancelled' }])],
        );
        if (document.order_type === 'dine_in' && document.table_id) {
          await manager.query(
            `UPDATE public.store_tables
                SET status = 'AVAILABLE',
                    updated_at = now()
              WHERE uuid = $1::uuid
                AND store_id = $2::uuid
                AND COALESCE(is_deleted, false) = false
                AND status IN ('OCCUPIED', 'DINE_IN', 'READY_TO_PAY')
                AND NOT EXISTS (
                  SELECT 1
                    FROM public.store_orders AS sale
                    JOIN public.store_orders_meta AS other
                      ON other.order_id = sale.order_id
                    AND other.meta_key = 'fnb_order'
                  WHERE sale.store_id = $2::uuid
                    AND sale.order_id <> $3::uuid
                    AND sale.status = 'processing'
                    AND COALESCE(sale.payment_status, 'PENDING') <> 'PAID'
                    AND other.meta_value->>'order_type' = 'dine_in'
                    AND other.meta_value->>'table_id' = $1
                )`,
            [document.table_id, input.storeId, input.orderId],
          );
        }
        return {
          orderId: row.order_id,
          orderNumber: row.order_number,
          status: 'cancelled',
          orderStatus: 'CANCELLED',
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

        await syncFnbParentBill(manager, input.storeId, input.orderId, document);
        await manager.query(
          `UPDATE public.store_orders_meta
              SET meta_value = $2::jsonb, updated_at = now()
            WHERE order_id = $1::uuid
              AND meta_key = 'fnb_order'`,
          [input.orderId, JSON.stringify(document)],
        );

        if (
          nextNumber === 1 &&
          document.order_type === 'dine_in' &&
          document.table_id
        ) {
          await manager.query(
            `UPDATE public.store_tables
                SET status = 'DINE_IN',
                    updated_at = now()
              WHERE uuid = $1::uuid
                AND store_id = $2::uuid
                AND COALESCE(is_deleted, false) = false
                AND status IN ('AVAILABLE', 'OCCUPIED')`,
            [document.table_id, input.storeId],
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

  async updateKotLines(input: {
    storeId: string;
    orderId: string;
    kotId: string;
    expectedRevision?: number;
    lineItems: FnbLineItem[];
    note?: string | null;
    kotSubtotal?: number | null;
    kotTaxTotal?: number | null;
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

      const previousSubtotal = kot.kot_subtotal ?? null;
      const previousTax = kot.kot_tax_total ?? null;
      const previousTotal = kot.kot_total;
      kot.line_items = input.lineItems;
      if (input.note !== undefined) kot.note = input.note;
      if (input.kotSubtotal !== undefined) kot.kot_subtotal = input.kotSubtotal;
      if (input.kotTaxTotal !== undefined) kot.kot_tax_total = input.kotTaxTotal;
      if (input.kotTotal !== undefined) kot.kot_total = input.kotTotal;
      kot.revision += 1;
      document.revisions.push({
        revision: document.revisions.length + 1,
        action: 'update_kot',
        kot_id: kot.kot_id,
        at: new Date().toISOString(),
        actor: input.actor ?? document.captain_id,
        previous_kot_subtotal: previousSubtotal,
        previous_kot_tax_total: previousTax,
        previous_kot_total: previousTotal,
      });

      await syncFnbParentBill(manager, input.storeId, input.orderId, document);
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
      const includedBefore = kot.include_in_totals;
      kot.status = input.status;
      if (previous === 'served' && input.status === 'received') {
        for (const line of kot.line_items) {
          if (line.item_status === 'served') line.item_status = null;
        }
      }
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

      if (includedBefore !== kot.include_in_totals) {
        await syncFnbParentBill(manager, input.storeId, input.orderId, document);
      }
      const persistedRows = await manager.query(
        `UPDATE public.store_orders_meta
            SET meta_value = $2::jsonb, updated_at = now()
          WHERE order_id = $1::uuid
            AND meta_key = 'fnb_order'
          RETURNING meta_value AS document`,
        [input.orderId, JSON.stringify(document)],
      ) as [Array<{ document: FnbOrderDocument }>, number];
      // TypeORM returns [rows, affectedCount] for PostgreSQL UPDATE queries.
      const persistedDocument = persistedRows[0]?.[0]?.document;
      if (!persistedDocument) throw new InternalServerErrorException('KOT status was not saved');

      return {
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        document: persistedDocument,
      };
    });
  }

  async markKotItemsServed(input: {
    storeId: string;
    orderId: string;
    kotId: string;
    itemIds: string[];
    itemUpdates?: Array<{ id: string; served: boolean }>;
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
      const updates = input.itemUpdates ?? input.itemIds.map((id) => ({ id, served: true }));
      for (const update of updates) {
        const token = update.id.trim().toLowerCase();
        const indexNumber = Number(token);
        const matches = kot.line_items.filter((line, index) => {
          return (line.item_id != null && line.item_id.toLowerCase() === token)
            || line.product_id.toLowerCase() === token
            || (line.variation_id != null && line.variation_id.toLowerCase() === token)
            || (Number.isInteger(indexNumber) && indexNumber === index + 1);
        });
        if (!matches.length) throw new NotFoundException(`KOT item '${update.id}' was not found`);
        for (const line of matches) {
          if (line.item_status === 'cancelled') {
            throw new ConflictException('Cancelled KOT items cannot be marked served');
          }
          if (kot.status === 'completed' && !update.served) {
            throw new ConflictException('Completed KOT items cannot be changed');
          }
          const next = update.served ? 'served' : null;
          if ((line.item_status ?? null) !== next) {
            line.item_status = next;
            changed = true;
          }
        }
      }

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
      const remainingLines = kot.line_items.filter((line) => line.item_status !== 'cancelled');
      const allServed = remainingLines.length > 0 && remainingLines.every((line) => line.item_status === 'served');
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
      } else if (!allServed && kot.status === 'served') {
        const previous = kot.status_history.at(-1)?.from;
        const next = previous === 'ready' || previous === 'preparing' ? previous : 'preparing';
        kot.status = next;
        kot.status_history.push({ from: 'served', to: next, at, actor, reason: 'KOT item marked unserved' });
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

  async cancelKotItems(input: {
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

      const requested = [...new Set(input.itemIds.map((id) => id.trim().toLowerCase()).filter(Boolean))];
      const selected = kot.line_items.filter((line) =>
        (line.item_id != null && requested.includes(line.item_id.toLowerCase()))
        || requested.includes(line.product_id.toLowerCase())
        || (line.variation_id != null && requested.includes(line.variation_id.toLowerCase())),
      );
      if (!selected.length) throw new NotFoundException('KOT item was not found');
      const selectedIds = new Set(selected.flatMap((line) => [line.item_id?.toLowerCase(), line.product_id.toLowerCase(), line.variation_id?.toLowerCase()].filter((id): id is string => !!id)));
      const missingIds = requested.filter((id) => !selectedIds.has(id));
      if (missingIds.length) throw new NotFoundException(`KOT item(s) not found: ${missingIds.join(', ')}`);
      if (selected.some((line) => line.item_status === 'served')) {
        throw new ConflictException('Served KOT items cannot be cancelled');
      }
      const changed = selected.filter((line) => line.item_status !== 'cancelled');
      if (!changed.length) {
        return {
          orderId: row.order_id,
          orderNumber: row.order_number,
          status: row.status,
          orderStatus: row.order_status,
          paymentStatus: row.payment_status,
          document,
        };
      }

      for (const line of changed) line.item_status = 'cancelled';
      const actor = input.actor ?? document.captain_id;
      const at = new Date().toISOString();
      const remaining = kot.line_items.filter((line) => line.item_status !== 'cancelled');
      const cents = (value: unknown) => Math.round((Number(value) || 0) * 100);
      const kotSubtotalCents = remaining.reduce((sum, line) => sum + cents(line.subtotal ?? line.total) + cents(fnbLineModifierAmount(line)), 0);
      const kotTaxCents = remaining.reduce((sum, line) => sum + cents(line.total_tax ?? line.subtotal_tax), 0);
      kot.kot_subtotal = kotSubtotalCents / 100;
      kot.kot_tax_total = kotTaxCents / 100;
      kot.kot_total = (kotSubtotalCents + kotTaxCents) / 100;
      kot.revision += 1;

      if (remaining.length === 0) {
        const previous = kot.status;
        kot.status = 'cancelled';
        kot.include_in_totals = false;
        kot.status_history.push({ from: previous, to: 'cancelled', at, actor, reason: 'All KOT items cancelled' });
      } else if (remaining.every((line) => line.item_status === 'served') && kot.status !== 'served' && kot.status !== 'completed') {
        const previous = kot.status;
        kot.status = 'served';
        kot.include_in_totals = includeKotInTotals('served');
        kot.status_history.push({ from: previous, to: 'served', at, actor, reason: 'All remaining KOT items served' });
      }
      document.revisions.push({
        revision: document.revisions.length + 1,
        action: 'cancel_kot_item',
        kot_id: kot.kot_id,
        item_ids: changed.map((line) => line.item_id!).sort(),
        at,
        actor,
      });

      await syncFnbParentBill(manager, input.storeId, input.orderId, document);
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

  async listKitchenDocuments(input: {
      storeId: string;
      orderType?: string | null;
      zoneId?: string | null;
      date?: string | null;
    }): Promise<FnbParentRecord[]> {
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
            AND sale.status = 'processing'
            AND ($2::text IS NULL OR doc.meta_value->>'order_type' = $2)
            AND ($3::text IS NULL OR doc.meta_value->>'zone_id' = $3)
            AND ($4::date IS NULL OR (sale.created_at AT TIME ZONE sale.timezone)::date = $4::date)
          ORDER BY sale.created_at DESC`,
        [input.storeId, input.orderType ?? null, input.zoneId ?? null, input.date ?? null],
      );
      return (rows as Array<{
        order_id: string;
        order_number: string;
        status: string;
        order_status: string;
        payment_status: string;
        document: FnbOrderDocument | string;
      }>).map((row) => ({
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        document: typeof row.document === 'string' ? JSON.parse(row.document) as FnbOrderDocument : row.document,
      }));
    }
}

const CATALOG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CATALOG_PRODUCT_COLUMNS = `id::text AS id,
       store_id::text AS "storeId",
       name,
       product_type AS "productType",
       status,
       regular_price::text AS "regularPrice",
       sale_price::text AS "salePrice",
       COALESCE(is_deleted, false) AS "isDeleted",
       payload`;

const CATALOG_PRODUCT_SQL = `SELECT ${CATALOG_PRODUCT_COLUMNS}
  FROM public.store_product_items
 WHERE store_id = $1::uuid
   AND id = $2::uuid
 LIMIT 1`;

const CATALOG_VARIATION_SQL = `SELECT ${CATALOG_PRODUCT_COLUMNS}
  FROM public.store_product_items
 WHERE store_id = $1::uuid
   AND COALESCE(is_deleted, false) = false
   AND lower(product_type) = 'variable'
   AND EXISTS (
     SELECT 1
       FROM jsonb_array_elements(
         CASE
           WHEN jsonb_typeof(payload->'variations') = 'array' THEN payload->'variations'
           ELSE '[]'::jsonb
         END
       ) AS variation
      WHERE lower(variation->>'id') = $2
   )
 LIMIT 2`;

function catalogText(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function textList(value: unknown): string[] {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => String(item).trim()).filter(Boolean);
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return [];
  }
}

function catalogUuid(value: string, field: string, message: string): string {
  const id = value.trim().toLowerCase();
  if (!CATALOG_UUID.test(id)) throw new FnbValidationError(field, message);
  return id;
}

const STORE_TAX_SQL = `SELECT configuration_value AS "configurationValue"
  FROM public.store_pos_configurations
 WHERE store_id = $1::uuid
   AND configuration_name = 'currency_taxes'
 LIMIT 1`;

function fnbLineModifierAmount(line: FnbLineItem): number {
  const recorded = line.meta_data.find((entry) => entry.key === '_extra_modifier_amount')?.value;
  if (typeof recorded === 'number' && Number.isFinite(recorded)) return recorded;
  if (typeof recorded === 'string' && Number.isFinite(Number(recorded))) return Number(recorded);
  return line.meta_data
    .filter((entry) => entry.key === '_addons' || entry.key === '_modifiers')
    .reduce((sum, entry) => {
      if (!Array.isArray(entry.value)) return sum;
      return sum + entry.value.reduce((amount, raw) => {
        if (!raw || typeof raw !== 'object') return amount;
        const total = (raw as { total?: unknown }).total;
        return amount + (typeof total === 'number' && Number.isFinite(total) ? total : 0);
      }, 0);
    }, 0);
}

async function syncFnbParentBill(
  manager: EntityManager,
  storeId: string,
  orderId: string,
  document: FnbOrderDocument,
): Promise<void> {
  const configuration = await loadTaxConfiguration(manager, storeId);
  const bill = calculateFnbParentBill({ document, configuration });
  document.summary = {
    gross_total: bill.grossTotal,
    item_tax: bill.itemTax,
    coupon_total: bill.couponTotal,
    merchant_discount: bill.merchantDiscount,
    service_charge: bill.serviceCharge,
    tip: bill.tip,
    round_off: bill.roundOff,
    net_total: bill.netTotal,
  };
  const coupon = document.coupon_lines[0];
  if (coupon) {
    coupon.discount = bill.couponTotal;
    coupon.discount_tax = bill.couponTax;
  }
  if (document.merchant_discount) document.merchant_discount.amount = bill.merchantDiscount;
  if (document.service_charge) document.service_charge.amount = bill.serviceCharge;
  document.tip = bill.tip;
  document.round_off = bill.roundOff;
  await manager.query(
    `UPDATE public.store_orders
        SET subtotal = $2,
            discount_total = $3,
            fee_total = $4,
            tax_total = $5,
            tip_amount = $6,
            total = $7,
            grand_total = $7,
            updated_at = now()
      WHERE order_id = $1::uuid`,
    [
      orderId,
      bill.grossTotal,
      bill.couponTotal + bill.merchantDiscount,
      bill.serviceCharge + bill.tip,
      bill.itemTax,
      bill.tip,
      bill.netTotal,
    ],
  );
}

async function countCouponUse(manager: EntityManager, storeId: string, code: string): Promise<void> {
  try {
    await manager.query(
      `UPDATE public.store_coupons
          SET usage_count = COALESCE(usage_count, 0) + 1,
              updated_at = now()
        WHERE store_id = $1::uuid
          AND lower(code) = lower($2)
          AND deleted_at IS NULL`,
      [storeId, code],
    );
  } catch (error: unknown) {
    const driverCode = error && typeof error === 'object'
      ? (error as { driverError?: { code?: string } }).driverError?.code
      : undefined;
    if (driverCode === '42P01' || driverCode === '42703') return;
    throw error;
  }
}

async function loadTaxConfiguration(manager: EntityManager, storeId: string) {
  const store = catalogUuid(storeId, 'store_id', 'store_id must be a PCH UUID');
  let rows: Array<{ configurationValue?: unknown }> = [];
  try {
    rows = await manager.query(STORE_TAX_SQL, [store]);
  } catch (error: unknown) {
    const code = error && typeof error === 'object'
      ? (error as { driverError?: { code?: string } }).driverError?.code
      : undefined;
    if (code === '42P01' || code === '42703') {
      throw new FnbValidationError('tax', 'Store tax settings are not configured');
    }
    throw error;
  }
  const value = rows[0]?.configurationValue;
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  return readFnbTaxConfiguration(parsed ?? null);
}

const CATALOG_MODIFIER_SQL = `SELECT id::text AS id,
       store_id::text AS "storeId",
       COALESCE(is_deleted, false) AS "isDeleted",
       json_data AS "jsonData"
  FROM public.store_pos_modifiers
 WHERE store_id = $1::uuid
   AND id::text = ANY($2::text[])`;

function mapCatalogProductRow(row: Record<string, unknown>): FnbCatalogProductRow {
  const payload = row.payload;
  let parsed: Record<string, unknown> = {};
  if (typeof payload === 'string') {
    const value = JSON.parse(payload) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    parsed = payload as Record<string, unknown>;
  }
  return {
    id: String(row.id),
    storeId: String(row.storeId),
    name: String(row.name ?? ''),
    productType: String(row.productType ?? ''),
    status: String(row.status ?? ''),
    regularPrice: row.regularPrice == null ? null : String(row.regularPrice),
    salePrice: row.salePrice == null ? null : String(row.salePrice),
    isDeleted: row.isDeleted === true || row.isDeleted === 't' || row.isDeleted === 'true',
    payload: parsed,
  };
}

function mapCatalogModifierRow(row: Record<string, unknown>): FnbCatalogModifierRow {
  return {
    id: String(row.id),
    storeId: String(row.storeId),
    isDeleted: row.isDeleted === true || row.isDeleted === 't' || row.isDeleted === 'true',
    jsonData: jsonObject(row.jsonData),
  };
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return {};
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

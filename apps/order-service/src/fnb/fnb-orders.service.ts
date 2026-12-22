import { presentFnbParentSummary } from './fnb-parent.calculate';
import { displayCreatedVia } from '../responses/created-via.presenter';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { OrderRepository } from '../order.repository';
import { OrderListPresenter } from '../responses/order-list.presenter';
import { CreateFnbOrderDto } from './dto/create-fnb-order.dto';
import {
  assertFnbCouponApplicable,
  couponLineFromRule,
  couponMatchesBill,
  fnbHasBillableLines,
  readIsNc,
  readMerchantDiscountInput,
  readServiceChargePercentage,
  readTipAmount,
} from './fnb-adjust';
import { ApplyFnbCouponDto, AddFnbDiscountDto, AddFnbTipDto, FnbOrderIdRevisionDto, RemoveFnbDiscountDto, UpdateFnbServiceChargeDto } from './dto/fnb-adjustment.dto';
import { CompleteFnbOrderDto } from './dto/complete-fnb-order.dto';
import { FnbValidationError, type FnbKot, type FnbLineItem, type FnbOrderDocument, type FnbOrderType } from './fnb-order.document';
import { FnbOrderRepository } from './fnb-order.repository';
import { restaurantDashboard, todayRestaurantOverview, type DashboardOrderRow } from './restaurant-dashboard';
import { normalizeFnbCreateOrder, normalizeFnbKot, normalizeFnbKotStatus } from './fnb-order.normalize';
import { validateParentSnapshot } from './fnb-parent.calculate';
import { QueryFailedError } from 'typeorm';
import { UpdateFnbOrderDto } from './dto/update-fnb-order.dto';
import { AddFnbKotDto } from './dto/add-fnb-kot.dto';
import { validateKotSnapshot } from './fnb-kot.calculate';
import { buildPricedFnbKot, readFnbPricingLine } from './fnb-pricing';
import { UpdateFnbKotDto } from './dto/update-fnb-kot.dto';
import { UpdateFnbKotStatusDto } from './dto/update-fnb-kot-status.dto';
import { CancelFnbKotDto } from './dto/cancel-fnb-kot.dto';
import { ServeFnbKotItemsDto } from './dto/serve-fnb-kot-items.dto';

export interface CreateFnbParentCommand {
  body: CreateFnbOrderDto;
  storeId: string;
  merchantId?: string | null;
}

export interface CreatedFnbParent {
  orderId: string;
  orderNumber: string;
  status: 'processing';
  orderStatus: 'CREATED';
  paymentStatus: 'PENDING';
  orderType: FnbOrderType;
  tableId: string | null;
    tableName: string | null;
    zoneId: string | null;
    zoneName: string | null;
  guestCount: number | null;
}

@Injectable()
export class FnbOrdersService {
  constructor(
    @Inject(FnbOrderRepository) private readonly fnbOrders: FnbOrderRepository,
    @Inject(OrderRepository) private readonly orders: OrderRepository,
    @Inject(OrderListPresenter) private readonly orderLists: OrderListPresenter = new OrderListPresenter(),
  ) {}

  async getStatusWiseCount(storeId: string, restaurantId?: string) {
    if (!restaurantId?.trim()) throw new BadRequestException('restaurant_id is required');
    if (restaurantId.trim().toLowerCase() !== storeId.toLowerCase()) {
      throw new ForbiddenException('restaurant_id must match the authorized store');
    }
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    const rows: DashboardOrderRow[] = await db.query(
      `SELECT doc.meta_value AS document, sale.status, sale.payment_status, sale.tip_amount,
              ((sale.created_at AT TIME ZONE COALESCE(NULLIF(store.timezone, ''), 'UTC'))::date
                = (now() AT TIME ZONE COALESCE(NULLIF(store.timezone, ''), 'UTC'))::date) AS is_today,
              CASE WHEN doc.meta_value IS NULL THEN 'online' ELSE doc.meta_value->>'order_type' END AS order_type
         FROM public.store_orders AS sale
         LEFT JOIN LATERAL (
           SELECT meta_value FROM public.store_orders_meta
            WHERE order_id = sale.order_id AND meta_key = 'fnb_order'
            LIMIT 1
         ) AS doc ON true
         JOIN public.stores AS store ON store.id = sale.store_id
        WHERE sale.store_id = $1::uuid
          AND (doc.meta_value IS NOT NULL OR lower(COALESCE(
            NULLIF(sale.request_payload->>'created_via', ''),
            (SELECT entry->>'value' FROM jsonb_array_elements(COALESCE(sale.meta_data, '[]'::jsonb)) entry
              WHERE entry->>'key' IN ('order_created_via', 'created_via') LIMIT 1),
            '')) IN ('orderout', 'online'))`,
      [storeId],
    );
    const [resources] = await db.query(
      `SELECT
        (SELECT (now() AT TIME ZONE COALESCE(NULLIF(timezone, ''), 'UTC'))::date::text
           FROM public.stores WHERE id = $1::uuid) AS date,
        (SELECT count(*)::int FROM public.store_customers
          WHERE store_id = $1::uuid AND customer_role = 'customer') AS customer_profiles,
        (SELECT count(*)::int FROM public.store_vendor_payments p
          JOIN public.stores s ON s.id = p.store_id
          WHERE p.store_id = $1::uuid AND COALESCE(p.is_deleted, false) = false
            AND upper(p.status::text) = 'ACTIVE'
            AND (p.created_at AT TIME ZONE COALESCE(NULLIF(s.timezone, ''), 'UTC'))::date
              = (now() AT TIME ZONE COALESCE(NULLIF(s.timezone, ''), 'UTC'))::date) AS vendor_payments_today`,
      [storeId],
    );
    const overview = todayRestaurantOverview(rows);
    return {
      success: true,
      data: { ...overview, dashboard: restaurantDashboard(rows, resources) },
    };
  }

  async createParent(command: CreateFnbParentCommand): Promise<CreatedFnbParent> {
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');

    const stores = await db.query(
      `SELECT id::text AS id, merchant_id::text AS merchant_id, currency, timezone
         FROM public.stores
        WHERE id = $1::uuid
          AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [command.storeId],
    );
    if (!stores.length) throw new BadRequestException(`Store '${command.storeId}' was not found`);
    const store = stores[0] as { id: string; merchant_id: string; currency: string | null; timezone: string | null };
    if (command.merchantId && command.merchantId.toLowerCase() !== store.merchant_id.toLowerCase()) {
      throw new ForbiddenException('Merchant does not own the requested store');
    }

    let document;
    try {
      document = normalizeFnbCreateOrder(command.body);
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      throw error;
    }

    if (document.order_type === 'dine_in' && document.table_id) {
      const open = await db.query(
        `SELECT sale.order_id::text AS order_id
           FROM public.store_orders AS sale
           JOIN public.store_orders_meta AS doc
             ON doc.order_id = sale.order_id
            AND doc.meta_key = 'fnb_order'
          WHERE sale.store_id = $1::uuid
            AND sale.status = 'processing'
            AND COALESCE(sale.payment_status, 'PENDING') <> 'PAID'
            AND doc.meta_value->>'order_type' = 'dine_in'
            AND doc.meta_value->>'table_id' = $2
          LIMIT 1`,
        [store.id, document.table_id],
      );
      if (open.length) {
        throw new ConflictException(`Table '${document.table_id}' already has an open F&B check`);
      }
    }

    const snapshot = validateParentSnapshot(document);
    if (!snapshot.ok) throw new UnprocessableEntityException(snapshot.message);

    const saved = await this.fnbOrders.insertParent({
      merchantId: store.merchant_id,
      storeId: store.id,
      currency: store.currency || 'USD',
      timezone: store.timezone || 'UTC',
      document,
    });

    return {
      orderId: saved.orderId,
      orderNumber: saved.orderNumber,
      status: 'processing',
      orderStatus: 'CREATED',
      paymentStatus: 'PENDING',
      orderType: document.order_type,
      tableId: document.table_id,
        tableName: document.table_name,
        zoneId: document.zone_id,
        zoneName: document.zone_name,
      guestCount: document.guest_count,
    };
  }

  async getParent(storeId: string, orderId: string) {
    try {
      const found = await this.fnbOrders.findParent(storeId, orderId);
      if (!found) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const document = found.document;
      return {
        success: true,
        order_id: found.orderId,
        order_number: found.orderNumber,
        status: found.status,
        order_status: found.orderStatus,
        payment_status: found.paymentStatus,
        revision: document.revisions.length,
        order_type: document.order_type,
        table_id: document.table_id,
        table_name: document.table_name,
        zone_id: document.zone_id,
        zone_name: document.zone_name,
        kots: document.kots,
        guest_count: document.guest_count,
        order_datetime: document.order_datetime,
        summary: presentFnbParentSummary(document),
        kot_orders: document.kots,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async getParentKotOrders(
    storeId: string,
    query: { parentOrderId?: string; restaurantId?: string; zoneId?: string },
  ) {
    const parentOrderId = String(query.parentOrderId ?? '').trim();
    if (!parentOrderId) throw new BadRequestException('Missing parent_order_id');
    if (!isPchUuid(parentOrderId)) throw new BadRequestException('parent_order_id must be a PCH order UUID');

    let found: Awaited<ReturnType<FnbOrderRepository['findParent']>>;
    try {
      found = await this.fnbOrders.findParent(storeId, parentOrderId);
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException('Invalid parent order ID');
      throw error;
    }
    if (!found) throw new NotFoundException('Invalid parent order ID');

    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    const rows = await db.query(
      `SELECT sale.store_id::text AS store_id,
              sale.merchant_id::text AS merchant_id,
              sale.total::text AS total,
              sale.customer_name,
              sale.status,
              COALESCE(zone.zone_name, doc.meta_value->>'zone_name', '') AS zone_name,
              COALESCE(table_row.table_name, doc.meta_value->>'table_name', '') AS table_name
         FROM public.store_orders AS sale
         JOIN public.store_orders_meta AS doc
           ON doc.order_id = sale.order_id AND doc.meta_key = 'fnb_order'
         JOIN public.store_orders_meta AS vertical
           ON vertical.order_id = sale.order_id
          AND vertical.meta_key = 'order_vertical'
          AND vertical.meta_value = '"fnb"'::jsonb
         LEFT JOIN public.store_zones AS zone
           ON zone.uuid::text = doc.meta_value->>'zone_id'
          AND zone.store_id = sale.store_id
          AND COALESCE(zone.is_deleted, false) = false
         LEFT JOIN public.store_tables AS table_row
           ON table_row.uuid::text = doc.meta_value->>'table_id'
          AND table_row.store_id = sale.store_id
          AND COALESCE(table_row.is_deleted, false) = false
        WHERE sale.store_id = $1::uuid AND sale.order_id = $2::uuid
        LIMIT 1`,
      [storeId, parentOrderId],
    ) as Array<Record<string, unknown>>;
    const parentRow = rows[0];
    if (!parentRow) throw new NotFoundException('Invalid parent order ID');

    const orderType = found.document.order_type;
    const requestedRestaurantId = String(query.restaurantId ?? '').trim();
    const requestedZoneId = String(query.zoneId ?? '').trim();
    const restaurantMatches = requestedRestaurantId.toLowerCase() === String(parentRow.store_id).toLowerCase();
    const zoneMatches = requestedZoneId.toLowerCase() === String(found.document.zone_id ?? '').toLowerCase();
    if (!restaurantMatches || (orderType === 'dine_in' && !zoneMatches)) {
      const message = orderType === 'dine_in'
        ? 'Restaurant or Zone ID does not match with order Restaurant or Zone ID.'
        : 'Restaurant ID does not match with order Restaurant ID.';
      throw new ForbiddenException(message);
    }

    const allLines = found.document.kots.flatMap((kot) => kot.line_items);
    const productIds = [...new Set(allLines.map((line) => line.product_id).filter(isPchUuid))];
    const modifierIds = [...new Set(allLines.flatMap((line) => modifierReferences(line.meta_data)))];
    const [products, modifiers] = await Promise.all([
      productIds.length
        ? db.query(
          `SELECT id::text AS id, name, product_type, regular_price::text AS regular_price,
                  sale_price::text AS sale_price, payload, COALESCE(is_deleted, false) AS is_deleted
             FROM public.store_product_items
            WHERE store_id = $1::uuid AND id = ANY($2::uuid[])`,
          [storeId, productIds],
        ) as Promise<Array<Record<string, unknown>>>
        : Promise.resolve([] as Array<Record<string, unknown>>),
      modifierIds.length
        ? db.query(
          `SELECT id::text AS id, json_data->>'name' AS name
             FROM public.store_pos_modifiers
            WHERE store_id = $1::uuid AND id = ANY($2::uuid[])
              AND COALESCE(is_deleted, false) = false`,
          [storeId, modifierIds],
        ) as Promise<Array<Record<string, unknown>>>
        : Promise.resolve([] as Array<Record<string, unknown>>),
    ]);
    const productById = new Map(products.map((product) => [String(product.id).toLowerCase(), product]));
    const modifierById = new Map(modifiers.map((modifier) => [String(modifier.id).toLowerCase(), String(modifier.name ?? '')]));

    const kotOrders = found.document.kots
      .filter((kot) => kot.status !== 'cancelled' && kot.line_items.length > 0)
      .map((kot) => ({
        id: kot.kot_number,
        time: kotTime(kot.kot_created_time ?? kot.status_history[0]?.at ?? null),
        status: displayKotStatus(kot.status),
        total: Number(kot.kot_total ?? 0),
        kot_number: kot.kot_label,
        order_by: orderByName(parentRow.customer_name),
        line_items: kot.line_items.map((line) => {
          const product = productById.get(line.product_id.toLowerCase());
          const currentPrice = product && !isDatabaseTrue(product.is_deleted)
            ? currentProductPrice(product, line.variation_id)
            : 0;
          const cancelled = line.item_status === 'cancelled';
          const amount = Number(line.total ?? line.subtotal ?? 0) + fnbModifierAmount(line);
          return {
            id: line.item_id,
            product_id: line.product_id,
            item_name: line.name || String(product?.name ?? `Item ${line.product_id}`),
            quantity: line.quantity,
            price: cancelled ? 0 : currentPrice,
            original_price: currentPrice,
            amount,
            modifiers: modifierNames(line.meta_data, modifierById),
            combos: [],
            is_cancelled: cancelled ? 'yes' : 'no',
          };
        }),
      }));

    const response: Record<string, unknown> = {
      id: found.orderId,
      status: String(parentRow.status ?? found.status),
      order_type: orderType === 'dine_in' ? 'Dine In' : orderType === 'takeaway' ? 'Takeaways' : 'Online Orders',
      total: Number(parentRow.total ?? 0),
      zone_id: found.document.zone_id,
      zone_name: String(parentRow.zone_name ?? ''),
      restaurant_id: String(parentRow.store_id),
      kot_orders: kotOrders,
    };
    if (found.document.order_type === 'dine_in' || found.document.table_id) {
      response.table_id = found.document.table_id;
      response.table_name = String(parentRow.table_name ?? '');
    }
    if (found.document.reservation_id) response.reservation_id = found.document.reservation_id;
    return { parent_order: response };
  }

  async getCompletedOrders(
    storeId: string,
    query: {
      page?: string;
      perPage?: string;
      restaurantId?: string;
      orderId?: string;
      orderType?: string;
      fromDate?: string;
      toDate?: string;
      status?: string;
      prepTime?: string;
    },
  ) {
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');

    const pageValue = query.page?.trim();
    const perPageValue = query.perPage?.trim();
    const pageInput = !pageValue || isUnresolvedTemplateValue(pageValue) ? 1 : Number(pageValue);
    const perPageInput = !perPageValue || isUnresolvedTemplateValue(perPageValue) ? 20 : Number(perPageValue);
    if (!Number.isInteger(pageInput) || pageInput < 1) throw new BadRequestException('page must be a positive integer');
    if (!Number.isInteger(perPageInput) || perPageInput < 1) throw new BadRequestException('per_page must be a positive integer');
    const perPage = Math.min(100, perPageInput);
    const restaurantId = String(query.restaurantId ?? '').trim();
    if (restaurantId && restaurantId.toLowerCase() !== storeId.toLowerCase()) {
      throw new ForbiddenException('Restaurant ID does not match the authenticated store');
    }
    const orderId = String(query.orderId ?? '').trim();
    if (orderId && !isPchUuid(orderId)) throw new BadRequestException('order_id must be a PCH order UUID');

    let fromDate = query.fromDate?.trim() || null;
    let toDate = query.toDate?.trim() || null;
    if (fromDate && isUnresolvedTemplateValue(fromDate)) fromDate = null;
    if (toDate && isUnresolvedTemplateValue(toDate)) toDate = null;
    if (!fromDate && !toDate) {
      const storeRows = await db.query(
        `SELECT COALESCE(NULLIF(timezone, ''), 'UTC') AS timezone,
                to_char(now() AT TIME ZONE COALESCE(NULLIF(timezone, ''), 'UTC'), 'YYYY-MM-DD') AS today
           FROM public.stores
          WHERE id = $1::uuid AND COALESCE(is_deleted, false) = false
          LIMIT 1`,
        [storeId],
      ) as Array<{ timezone: string; today: string }>;
      if (!storeRows[0]) throw new NotFoundException('Store was not found');
      fromDate = storeRows[0].today;
      toDate = storeRows[0].today;
    }
    for (const [name, value] of [['from_date', fromDate], ['to_date', toDate]] as const) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new BadRequestException(`${name} must be YYYY-MM-DD`);
      }
    }
    if (fromDate && toDate && fromDate > toDate) throw new BadRequestException('from_date must be on or before to_date');

    const normalizedOrderType = kitchenOrderType(query.orderType);
    const statusFilter = String(query.status ?? '').trim().toLowerCase();
    const completionFilter = statusFilter === 'completed' || statusFilter === 'served';
    const cancellationFilter = statusFilter === 'cancelled' || statusFilter === 'canceled';
    const prepFilter = String(query.prepTime ?? '').trim();
    const prepMinutes = prepFilter && Number.isFinite(Number(prepFilter))
      ? (Number(prepFilter) === 0.5 ? 30 : Math.trunc(Number(prepFilter)) * 60)
      : null;

    const parentRows = await db.query(
      `SELECT sale.order_id::text AS order_id,
              sale.order_number,
              sale.status AS parent_status,
              sale.created_at,
              COALESCE(NULLIF(sale.timezone, ''), 'UTC') AS timezone,
              COALESCE(table_row.table_name, doc.meta_value->>'table_name', '-') AS table_name,
              doc.meta_value AS document
         FROM public.store_orders AS sale
         JOIN public.store_orders_meta AS doc
           ON doc.order_id = sale.order_id AND doc.meta_key = 'fnb_order'
         JOIN public.store_orders_meta AS vertical
           ON vertical.order_id = sale.order_id
          AND vertical.meta_key = 'order_vertical'
          AND vertical.meta_value = '"fnb"'::jsonb
         LEFT JOIN public.store_tables AS table_row
           ON table_row.uuid::text = doc.meta_value->>'table_id'
          AND table_row.store_id = sale.store_id
          AND COALESCE(table_row.is_deleted, false) = false
        WHERE sale.store_id = $1::uuid
          AND ($2::date IS NULL OR (sale.created_at AT TIME ZONE COALESCE(NULLIF(sale.timezone, ''), 'UTC'))::date >= $2::date)
          AND ($3::date IS NULL OR (sale.created_at AT TIME ZONE COALESCE(NULLIF(sale.timezone, ''), 'UTC'))::date <= $3::date)
          AND ($4::uuid IS NULL OR sale.order_id = $4::uuid)
          AND ($5::text IS NULL OR doc.meta_value->>'order_type' = $5::text)
        ORDER BY sale.created_at DESC`,
      [storeId, fromDate, toDate, orderId || null, normalizedOrderType],
    ) as Array<Record<string, unknown>>;

    const historyRows: Array<{
      sortAt: number;
      completed: boolean;
      cancelled: boolean;
      data: Record<string, unknown>;
    }> = [];
    for (const row of parentRows) {
      const document = jsonRecord(row.document) as Partial<FnbOrderDocument>;
      const kots = Array.isArray(document.kots) ? document.kots : [];
      for (const kot of kots) {
        const kotStatus = String(kot.status ?? '').toLowerCase();
        const completed = kotStatus === 'served' || kotStatus === 'completed';
        const cancelled = kotStatus === 'cancelled';
        if (!completed && !cancelled) continue;
        if (completionFilter && !completed) continue;
        if (cancellationFilter && !cancelled) continue;

        const createdAt = kot.kot_created_time ?? kot.status_history?.[0]?.at ?? null;
        const terminalAt = lastKotStatusTime(kot, completed ? ['served', 'completed'] : ['cancelled']);
        const finishedAt = cancelled ? createdAt : terminalAt;
        const timezone = String(row.timezone ?? 'UTC');
        const prepDuration = createdAt && terminalAt ? elapsedWholeMinutes(createdAt, terminalAt, timezone) : null;
        if (prepMinutes !== null && (cancelled || prepDuration === null || prepDuration > prepMinutes)) continue;

        const orderType = document.order_type;
        const tableId = orderType === 'dine_in' ? document.table_id ?? null : null;
        const data: Record<string, unknown> = {
          order_id: String(row.order_number ?? ''),
          order_type: orderType === 'dine_in' ? 'Dine In' : orderType === 'takeaway' ? 'Takeaways' : orderType === 'online' ? 'Online' : 'NA',
          table_id: tableId,
          table_name: tableId ? String(row.table_name ?? document.table_name ?? '-') : '-',
          kot_order_id: kot.kot_id,
          kot_number: kot.kot_label,
          finished_time: finishedAt ? historyTime(finishedAt, timezone) : '',
          prep_time: !completed || prepDuration === null ? '' : `${Math.max(1, prepDuration)} Min`,
          status: completed ? 'Completed' : 'Cancelled',
          restaurant_id: storeId,
          zone_id: document.zone_id ?? null,
          can_recall: kotStatus === 'served',
        };
        const updatedAt = lastKotStatusTime(kot, ['served', 'completed', 'cancelled']) ?? terminalAt ?? createdAt;
        historyRows.push({
          sortAt: updatedAt ? parseHistoryDate(updatedAt, timezone) || 0 : 0,
          completed,
          cancelled,
          data,
        });
      }
    }

    if (!normalizedOrderType || normalizedOrderType === 'online') {
      const onlineRows = await db.query(
        `SELECT sale.order_id::text AS order_id, sale.order_number, sale.client_order_id,
                sale.status, sale.status_history, sale.request_payload,
                COALESCE(NULLIF(sale.timezone, ''), 'UTC') AS timezone
           FROM public.store_orders AS sale
          WHERE sale.store_id = $1::uuid
            AND (sale.orderout_order_payload IS NOT NULL
                 OR lower(COALESCE(sale.request_payload->>'created_via', '')) IN ('orderout', 'online'))
            AND lower(sale.status) IN ('completed', 'cancelled')
            AND ($2::date IS NULL OR (sale.created_at AT TIME ZONE COALESCE(NULLIF(sale.timezone, ''), 'UTC'))::date >= $2::date)
            AND ($3::date IS NULL OR (sale.created_at AT TIME ZONE COALESCE(NULLIF(sale.timezone, ''), 'UTC'))::date <= $3::date)
            AND ($4::uuid IS NULL OR sale.order_id = $4::uuid)`,
        [storeId, fromDate, toDate, orderId || null],
      ) as Array<Record<string, unknown>>;
      for (const row of onlineRows) {
        const cancelled = String(row.status).toLowerCase() === 'cancelled';
        if (completionFilter && cancelled) continue;
        if (cancellationFilter && !cancelled) continue;
        const history = Array.isArray(row.status_history) ? row.status_history as Array<Record<string, unknown>> : [];
        const acceptedAt = [...history].reverse().find((event) =>
          String(event.toStatus ?? event.to_status ?? '').toUpperCase() === 'IN_PREPARATION')?.createdAt;
        const finishedAt = [...history].reverse().find((event) =>
          String(event.toStatus ?? event.to_status ?? '').toUpperCase() === (cancelled ? 'CANCELLED' : 'COMPLETED'))?.createdAt;
        const timezone = String(row.timezone ?? 'UTC');
        const payload = jsonRecord(row.request_payload);
        const storedMinutes = Number(payload.preparation_time_minutes);
        const prepDuration = Number.isFinite(storedMinutes) && payload.preparation_time_minutes != null
          ? storedMinutes : acceptedAt && finishedAt
            ? elapsedWholeMinutes(String(acceptedAt), String(finishedAt), timezone) : null;
        if (prepMinutes !== null && (cancelled || prepDuration === null || prepDuration > prepMinutes)) continue;
        historyRows.push({
          sortAt: finishedAt ? parseHistoryDate(String(finishedAt), timezone) || 0 : 0,
          completed: !cancelled,
          cancelled,
          data: {
            order_id: String(row.order_number ?? ''),
            order_type: 'Online',
            table_id: '',
            table_name: '-',
            kot_order_id: String(row.client_order_id ?? row.order_id),
            kot_number: String(row.order_number ?? ''),
            finished_time: finishedAt ? historyTime(String(finishedAt), timezone) : '',
            prep_time: cancelled || prepDuration === null ? '' : `${Math.max(1, prepDuration)} Min`,
            status: cancelled ? 'Cancelled' : 'Completed',
            restaurant_id: storeId,
            zone_id: '',
            can_recall: false,
          },
        });
      }
    }

    historyRows.sort((left, right) => right.sortAt - left.sortAt);
    const completedCount = historyRows.filter((row) => row.completed).length;
    const cancelledCount = historyRows.filter((row) => row.cancelled).length;
    const totalItems = completionFilter
      ? completedCount
      : cancellationFilter
        ? cancelledCount
        : completedCount + cancelledCount;
    const totalPages = Math.ceil(totalItems / perPage);
    const currentPage = Math.min(pageInput, Math.max(1, totalPages));
    const offset = (currentPage - 1) * perPage;
    const pageRows = historyRows.slice(offset, offset + perPage);

    return {
      success: true,
      current_page: currentPage,
      per_page: perPage,
      total_items: totalItems,
      total_pages: totalPages,
      total_kots: totalItems,
      completed_count: cancellationFilter ? 0 : completedCount,
      cancelled_count: completionFilter ? 0 : cancelledCount,
      data: pageRows.map((row) => row.data),
    };
  }
  

  async listParents(
    storeId: string,
    query: { status?: string; orderType?: string; tableId?: string; date?: string; page?: string; limit?: string },
  ) {
    const date = query.date?.trim() || null;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException('date must be YYYY-MM-DD');
    }
    const page = query.page ? Number(query.page) : 1;
    const limit = query.limit ? Number(query.limit) : 50;
    if (!Number.isInteger(page) || page < 1) throw new BadRequestException('page must be a positive integer');
    if (!Number.isInteger(limit) || limit < 1) throw new BadRequestException('limit must be a positive integer');

    const result = await this.fnbOrders.listParents({
      storeId,
      status: query.status?.trim() || null,
      orderType: query.orderType?.trim() || null,
      tableId: query.tableId?.trim() || null,
      date,
      page,
      limit,
    });

    const orderIds = result.rows.map((row) => row.orderId);
    const formatted = new Map<string, ReturnType<OrderListPresenter['present']>['orders_data'][number]>();
    const detailsById = new Map<string, NonNullable<Awaited<ReturnType<OrderRepository['getOrderDetails']>>>>();
    if (orderIds.length) {
      const details = [];
      for (let offset = 0; offset < orderIds.length; offset += 10) {
        const batch = await Promise.all(orderIds.slice(offset, offset + 10).map(async (id) => {
          const detail = await this.orders.getOrderDetails(id, storeId);
          if (!detail) throw new InternalServerErrorException('F&B order could not be loaded');
          const refunds = await this.orders.getOrderRefunds(id);
          return { ...detail, refunds, products: new Map<string, unknown>() };
        }));
        details.push(...batch);
      }
      details.forEach((detail) => detailsById.set(detail.order.id, detail));
      const transactions = await this.orders.getOrderPaymentTransactions(orderIds);
      const settings = await this.orders.loyaltyRedemptionSettings([storeId]);
      const rows = this.orderLists.present(page, Math.min(100, limit), result.total, details, settings, transactions).orders_data;
      rows.forEach((row) => { if (row.order_id) formatted.set(row.order_id, row); });
    }

    return {
      success: true,
      page,
      limit: Math.min(100, limit),
      total: result.total,
      orders: result.rows.map((row) => {
        const order = formatted.get(row.orderId);
        if (!order) throw new InternalServerErrorException('F&B order could not be loaded');
        const detail = detailsById.get(row.orderId);
        const stored = detail?.storeOrder;
        const summary = row.document?.summary;
        const online = row.createdVia === 'orderout' || row.createdVia === 'online' || row.orderType === 'online';
        const total = Number(stored?.total ?? detail?.order.totalAmount ?? 0);
        return {
          ...order,
          order_uuid: row.orderId,
          restaurant_id: storeId,
          customer_name: stored?.customerName ?? null,
          customer_phone: stored?.customerPhone ?? null,
          payment_method: stored?.paymentMethod ?? stored?.paymentMethodCode ?? null,
          payment_method_title: stored?.paymentMethodTitle ?? null,
          external_order_id: online ? stored?.clientOrderId ?? null : null,
          is_parent: true,
          gross_total: summary?.gross_total ?? Number(stored?.subtotal ?? total),
          sub_total: Number(stored?.subtotal ?? total),
          net_total: summary?.net_total ?? total,
          net_payable: summary?.net_total ?? total,
          amount: total,
          merchant_discount: summary?.merchant_discount ?? 0,
          round_off: summary?.round_off ?? 0,
          service_charge_value: row.document?.service_charge?.amount ?? summary?.service_charge ?? 0,
          service_charge_percentage: row.document?.service_charge?.percentage ?? 0,
          tip_amt: row.document?.tip ?? Number(stored?.tipAmount ?? 0),
          coupon_details: (order.coupon_lines ?? []).flatMap((entry) => {
            if (!entry || typeof entry !== 'object') return [];
            const coupon = entry as Record<string, unknown>;
            return [{ code: String(coupon.code ?? ''), value: Number(coupon.discount ?? coupon.value ?? 0) }];
          }),
          created_via: fnbListCreatedVia(row.orderType, row.createdVia),
          order_type: row.orderType,
          order_number: row.orderNumber,
          status: row.status,
          created_at: row.createdAt,
          order_status: row.orderStatus,
          payment_status: row.paymentStatus,
          table_id: row.tableId,
          table_name: row.tableName,
          zone_id: row.zoneId,
          zone_name: row.zoneName,
          guest_count: row.guestCount,
          order_datetime: row.orderDatetime,
          kot_count: row.createdVia === 'orderout' || row.createdVia === 'online' || row.orderType === 'online' ? 0 : row.kotCount,
          kot_orders: (row.createdVia === 'orderout' || row.createdVia === 'online' || row.orderType === 'online' ? [] : (row.document?.kots ?? [])).map((kot) => {
            const ticket = toFlutterKot(row.orderId, row.guestCount, row.document?.captain_id ?? null, kot);
            return {
              ...ticket,
              id: kot.kot_id,
              kot_id: kot.kot_id,
              parent_order_id: row.orderId,
              client_order_id: order.id,
              order_id: row.orderId,
              created_via: fnbListCreatedVia(row.orderType, row.createdVia),
              order_type: row.orderType,
              table_name: row.tableName,
              zone_id: row.zoneId,
              zone_name: row.zoneName,
              kot_status: displayKotStatus(kot.status),
              kot_order_status: kot.revision > 1 ? 'Running' : 'New',
              kot_order_by: orderByName(row.document?.customer_name),
              kot_time: kot.kot_created_time ?? kot.status_history[0]?.at ?? null,
              kot_created_time: kot.kot_created_time ?? kot.status_history[0]?.at ?? null,
              kot_number: kot.kot_number,
              kot_label: kot.kot_label,
              status_history: kot.status_history,
              placed_by_name: kot.status_history[0]?.actor ?? row.document?.captain_id ?? null,
              kot_items: ticket.line_items,
            };
          }),
        };
      }),
    };
  }

  async updateParent(storeId: string, orderId: string, body: UpdateFnbOrderDto) {
    try {
      const updated = await this.fnbOrders.updateParentDetails({
        storeId,
        orderId,
        expectedRevision: body.revision,
        patch: {
          tableId: body.table_id,
          tableName: body.table_name,
          zoneId: body.zone_id,
          zoneName: body.zone_name,
          guestCount: body.guest_count,
          captainId: body.captain_id,
          customerName: body.customer_name,
          customerNote: body.customer_note,
          reservationId: body.reservation_id,
        },
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const document = updated.document;
      return {
        success: true,
        order_id: updated.orderId,
        order_number: updated.orderNumber,
        revision: document.revisions.length,
        status: updated.status,
        order_status: updated.orderStatus,
        payment_status: updated.paymentStatus,
        order_type: document.order_type,
        table_id: document.table_id,
        table_name: document.table_name,
        zone_id: document.zone_id,
        zone_name: document.zone_name,
        guest_count: document.guest_count,
        customer_name: document.customer_name,
        customer_note: document.customer_note,
        captain_id: document.captain_id,
        reservation_id: document.reservation_id,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async addKot(storeId: string, orderId: string, body: AddFnbKotDto) {
    if (body.flag_type && body.flag_type !== 'kot_order') {
      throw new BadRequestException('flag_type must be kot_order');
    }
    if (body.parent_order_id && body.parent_order_id !== orderId) {
      throw new BadRequestException('parent_order_id does not match the order in the URL');
    }

    let kot;
    try {
      kot = normalizeFnbKot(
        body,
        { kotNumber: 1, actor: body.captain_id },
      );
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      throw error;
    }

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }
      const priced = await this.priceIncomingLines(storeId, current.document.modifiers_taxable === true, body.line_items);
      kot.line_items = priced.lineItems;
      kot.kot_subtotal = priced.kotSubtotal;
      kot.kot_tax_total = priced.kotTaxTotal;
      kot.kot_total = priced.kotTotal;
      const snapshot = validateKotSnapshot(kot);
      if (!snapshot.ok) throw new UnprocessableEntityException(snapshot.message);

      const updated = await this.fnbOrders.addKot({
        storeId,
        orderId,
        expectedRevision: body.revision,
        kot,
        actor: body.captain_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const saved = updated.document.kots[updated.document.kots.length - 1];
      return {
        kot_id: saved.kot_number,
        id: saved.kot_number,
        kot_number: saved.kot_label,
        parent_order_id: updated.orderId,
        captain_id: Number(body.captain_id),
        status: saved.status,
        time: kotClock(new Date()),
        items: saved.line_items.map((line) => {
          const price = line.product_price ?? line.total ?? line.subtotal ?? 0;
          const productId = Number(line.product_id);
          const variationId = line.variation_id == null ? null : Number(line.variation_id);
          return {
            id: line.item_id,
            product_id: Number.isFinite(productId) ? productId : line.product_id,
            variation_id: line.variation_id == null ? null : (Number.isFinite(variationId) ? variationId : line.variation_id),
            name: line.name,
            quantity: line.quantity,
            is_veg: line.is_veg,
            price,
            amount: price * line.quantity,
            meta_data: line.meta_data,
          };
        }),
        revision: updated.document.revisions.length,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (error instanceof FnbValidationError) throw new UnprocessableEntityException(error.message);
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async listKots(storeId: string, orderId: string) {
    try {
      const found = await this.fnbOrders.findParent(storeId, orderId);
      if (!found) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const document = found.document;
      const kotOrders = document.kots
        .filter((kot) => kot.status !== 'cancelled')
        .map((kot) => toFlutterKot(found.orderId, document.guest_count, document.captain_id, kot));
      return {
        order_id: found.orderId,
        order_number: found.orderNumber,
        guest_count: document.guest_count,
        revision: document.revisions.length,
        table_id: document.table_id,
        table_name: document.table_name,
        zone_id: document.zone_id,
        zone_name: document.zone_name,
        kot_orders: kotOrders,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async getKot(storeId: string, orderId: string, kotId: string) {
    try {
      const found = await this.fnbOrders.findParent(storeId, orderId);
      if (!found) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const key = kotId.trim().toLowerCase();
      const kot = found.document.kots.find((item) =>
        String(item.kot_number) === kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!kot) throw new NotFoundException(`KOT '${kotId}' was not found`);
      return {
        ...toFlutterKot(found.orderId, found.document.guest_count, found.document.captain_id, kot),
        revision: found.document.revisions.length,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async updateKot(storeId: string, orderId: string, kotId: string, body: UpdateFnbKotDto) {
    if (body.flag_type && body.flag_type !== 'update_kot_order') {
      throw new BadRequestException('flag_type must be update_kot_order');
    }
    if (body.parent_order_id && body.parent_order_id !== orderId) {
      throw new BadRequestException('parent_order_id does not match the order in the URL');
    }
    if (body.revision == null) throw new BadRequestException('revision is required');

    let parsed;
    try {
      parsed = normalizeFnbKot(
        { kot_id: kotId, status: 'pending', line_items: body.line_items, note: body.note },
        { kotNumber: 1, actor: body.captain_id },
      );
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      throw error;
    }

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }
      const priced = await this.priceIncomingLines(storeId, current.document.modifiers_taxable === true, body.line_items);
      const snapshot = validateKotSnapshot({ ...parsed, line_items: priced.lineItems, kot_total: priced.kotTotal });
      if (!snapshot.ok) throw new UnprocessableEntityException(snapshot.message);

      const updated = await this.fnbOrders.updateKotLines({
        storeId,
        orderId,
        kotId,
        expectedRevision: body.revision,
        lineItems: priced.lineItems,
        note: body.note !== undefined ? parsed.note : undefined,
        kotSubtotal: priced.kotSubtotal,
        kotTaxTotal: priced.kotTaxTotal,
        kotTotal: priced.kotTotal,
        actor: body.captain_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const key = kotId.trim().toLowerCase();
      const saved = updated.document.kots.find((item) =>
        String(item.kot_number) === kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!saved) throw new NotFoundException(`KOT '${kotId}' was not found`);
      return {
        ...toFlutterKot(updated.orderId, updated.document.guest_count, updated.document.captain_id, saved),
        revision: updated.document.revisions.length,
      };
    } catch (error) {
      if (error instanceof FnbValidationError) throw new UnprocessableEntityException(error.message);
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  private async priceIncomingLines(storeId: string, modifiersTaxable: boolean, rawLines: unknown[]) {
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw new FnbValidationError('line_items', 'A KOT requires at least one line item');
    }
    const configuration = await this.fnbOrders.findStoreTaxConfiguration(storeId);
    const lines = [];
    for (const [index, raw] of rawLines.entries()) {
      const request = readFnbPricingLine(raw, index);
      const product = await this.fnbOrders.findCatalogProduct({
        storeId,
        productId: request.productId,
        variationId: request.variationId,
      });
      const modifiers = await this.fnbOrders.findCatalogModifiers({
        storeId,
        modifiers: request.modifiers,
      });
      lines.push({
        itemId: request.itemId,
        product,
        quantity: request.quantity,
        modifiers,
      });
    }
    return buildPricedFnbKot({ lines, configuration, modifiersTaxable });
  }

  async authorizeStatusStore(storeId: string, merchantId: string): Promise<void> {
    if (!isPchUuid(storeId) || !isPchUuid(merchantId)) {
      throw new ForbiddenException('Store is not authorized for the requested merchant');
    }
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    const stores = await db.query(
      `SELECT 1 FROM public.stores
        WHERE id = $1::uuid AND merchant_id = $2::uuid
          AND COALESCE(is_deleted, false) = false LIMIT 1`,
      [storeId, merchantId],
    );
    if (!stores.length) throw new ForbiddenException('Store is not authorized for the requested merchant');
  }

  async updateKotOrOnlineStatus(
    storeId: string,
    orderId: string,
    kotOrClientId: string,
    body: UpdateFnbKotStatusDto,
    changedBy: string,
  ) {
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
      throw new BadRequestException('orderId must be a UUID');
    }
    const orderoutRequested = String(body.created_via ?? '').trim().toLowerCase() === 'orderout';
    const online = await db.query(
      `SELECT 1 FROM public.store_orders
        WHERE order_id = $1::uuid AND store_id = $2::uuid
          AND client_order_id = $3 AND (orderout_order_payload IS NOT NULL OR $4::boolean)
        LIMIT 1`,
      [orderId, storeId, kotOrClientId, orderoutRequested],
    );
    if (orderoutRequested && !online.length) {
      Logger.warn(`OrderOut status lookup missed: phase=initial order=${orderId} store=${storeId} client=${kotOrClientId}`, 'FnbOrdersService');
      throw new NotFoundException(`Online order '${kotOrClientId}' was not found`);
    }
    if (online.length) {
      if (body.flag_type && body.flag_type !== 'update_kot_status' && body.flag_type !== 'update_kot_order_status') {
        throw new BadRequestException('flag_type must be update_kot_status');
      }
      if (body.parent_order_id && body.parent_order_id !== orderId) {
        throw new BadRequestException('parent_order_id does not match the order in the URL');
      }
      const updated = await this.orders.updateOrderOutStatus({
        orderId,
        clientOrderId: kotOrClientId,
        storeId,
        status: body.status,
        orderoutConfirmed: orderoutRequested,
        changedBy,
      });
      if (!updated) {
        Logger.warn(`OrderOut status lookup missed: phase=update order=${orderId} store=${storeId} client=${kotOrClientId}`, 'FnbOrdersService');
        throw new NotFoundException(`Online order '${kotOrClientId}' was not found`);
      }
      const action = body.status.trim().toLowerCase();
      const webhook = action === 'accepted' || action === 'accept' || action === 'accepeted' ? 'ACCEPTED'
        : action === 'rejected' || action === 'reject' || action === 'cancelled' ? 'REJECTED'
          : action === 'preparing' ? 'READY' : null;
      if (webhook) await this.sendOrderOutStatusWebhook(storeId, orderId, kotOrClientId, webhook);
      const [saved] = await db.query(
        `SELECT order_number, created_at, timezone, total, line_items, status_history
           FROM public.store_orders
          WHERE order_id = $1::uuid AND store_id = $2::uuid
            AND client_order_id = $3`,
        [orderId, storeId, kotOrClientId],
      ) as Array<{
        order_number: string;
        created_at: Date;
        timezone: string;
        total: string;
        line_items: Record<string, unknown>[];
        status_history: unknown[];
      }>;
      if (!saved) {
        Logger.warn(`OrderOut status lookup missed: phase=response order=${orderId} store=${storeId} client=${kotOrClientId}`, 'FnbOrdersService');
        throw new NotFoundException(`Online order '${kotOrClientId}' was not found`);
      }
      const clientIdNumber = Number(kotOrClientId);
      const responseId = Number.isSafeInteger(clientIdNumber) && String(clientIdNumber) === kotOrClientId
        ? clientIdNumber : kotOrClientId;
      return {
        id: responseId,
        kot_id: responseId,
        kot_number: saved.order_number,
        time: historyTime(new Date(saved.created_at).toISOString(), saved.timezone || 'UTC'),
        status: updated.status,
        total: Number(saved.total || 0),
        parent_order_id: orderId,
        captain_id: null,
        guest_count: null,
        line_items: (Array.isArray(saved.line_items) ? saved.line_items : []).map((line, index) => {
          const quantity = Number(line.quantity || 0);
          const amount = Number(line.total ?? line.subtotal ?? 0);
          const price = line.price == null ? (quantity ? amount / quantity : 0) : Number(line.price);
          const name = String(line.name ?? line.item_name ?? '');
          return {
            id: line.id ?? `ITEM-${orderId}-${index + 1}`,
            product_id: line.product_id ?? null,
            variation_id: line.variation_id || null,
            name,
            item_name: name,
            quantity,
            is_veg: line.is_veg === true,
            is_served: line.is_served === true,
            is_cancelled: line.is_cancelled === true,
            price,
            amount,
            meta_data: Array.isArray(line.meta_data) ? line.meta_data : [],
          };
        }),
        revision: Array.isArray(saved.status_history) ? saved.status_history.length : 0,
      };
    }
    // Native KOT requests advance to the next status. OrderOut is handled above.
    const action = body.status.trim().toLowerCase();
    const nextStatus = action === 'accepted' || action === 'accepeted' ? 'preparing'
      : action === 'preparing' ? 'ready'
        : action === 'ready' ? 'served'
          : action === 'rejected' ? 'cancelled' : body.status;
    return this.updateKotStatus(storeId, orderId, kotOrClientId, { ...body, status: nextStatus }, true);
  }

  private async sendOrderOutStatusWebhook(storeId: string, orderId: string, clientOrderId: string, action: 'ACCEPTED' | 'REJECTED' | 'READY') {
    const db = this.orders.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    await db.transaction(async (manager) => {
      const rows = await manager.query(
        "SELECT request_payload FROM public.store_orders WHERE order_id = $1::uuid AND store_id = $2::uuid AND client_order_id = $3 FOR UPDATE",
        [orderId, storeId, clientOrderId],
      ) as Array<{ request_payload: Record<string, unknown> | null }>;
      if (!rows[0]) throw new NotFoundException('Online order was not found');
      const payload = rows[0].request_payload ?? {};
      if (action === 'READY' ? payload.orderout_ready_sent === true : payload.orderout_pos_status_sent === action) return;
      const key = process.env.ORDEROUT_API_KEY?.trim();
      if (!key) throw new ServiceUnavailableException('ORDEROUT_API_KEY is not configured');
      const base = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
      const url = action === 'READY' ? base + '/api/channel/order/' + encodeURIComponent(clientOrderId) + '/mark-ready' : base + '/api/pos/order/status';
      const method = action === 'READY' ? 'POST' : 'PUT';
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: { accept: 'application/json', 'content-type': 'application/json', 'api-key': key },
          ...(action === 'READY' ? {} : { body: JSON.stringify({ order_id: clientOrderId, status: action }) }),
          signal: AbortSignal.timeout(20000),
        });
      } catch { throw new BadGatewayException('OrderOut status webhook did not respond'); }
      if (!response.ok) throw new BadGatewayException('OrderOut status webhook returned HTTP ' + response.status);
      const marker = action === 'READY' ? { orderout_ready_sent: true } : { orderout_pos_status_sent: action };
      await manager.query(
        "UPDATE public.store_orders SET request_payload = COALESCE(request_payload, '{}'::jsonb) || $4::jsonb WHERE order_id = $1::uuid AND store_id = $2::uuid AND client_order_id = $3",
        [orderId, storeId, clientOrderId, JSON.stringify(marker)],
      );
    });
  }
  async updateKotStatus(
    storeId: string,
    orderId: string,
    kotId: string,
    body: UpdateFnbKotStatusDto,
    useLatestRevision = false,
  ) {
    if (body.flag_type && body.flag_type !== 'update_kot_status' && body.flag_type !== 'update_kot_order_status') {
      throw new BadRequestException('flag_type must be update_kot_status');
    }
    if (body.parent_order_id && body.parent_order_id !== orderId) {
      throw new BadRequestException('parent_order_id does not match the order in the URL');
    }

    let status;
    try {
      status = normalizeFnbKotStatus(body.status);
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      throw error;
    }

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }

      const updated = await this.fnbOrders.updateKotStatus({
        storeId,
        orderId,
        kotId,
        status,
        expectedRevision: useLatestRevision ? undefined : body.revision,
        actor: body.captain_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const key = kotId.trim().toLowerCase();
      const saved = updated.document.kots.find((item) =>
        String(item.kot_number) === kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!saved) throw new NotFoundException(`KOT '${kotId}' was not found`);
      return {
        ...toFlutterKot(updated.orderId, updated.document.guest_count, updated.document.captain_id, saved),
        revision: updated.document.revisions.length,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (error instanceof FnbValidationError) throw new UnprocessableEntityException(error.message);
      throw error;
    }
  }

  async recallKot(storeId: string, orderId: string, kotId: string) {
    const parent = await this.fnbOrders.findParent(storeId, orderId);
    if (!parent) throw new NotFoundException(`F&B order '${orderId}' was not found`);
    const key = kotId.trim().toLowerCase();
    const kot = parent.document.kots.find((item) =>
      String(item.kot_number) === kotId.trim() || item.kot_label.toLowerCase() === key || item.kot_id.toLowerCase() === key,
    );
    if (!kot) throw new NotFoundException(`KOT '${kotId}' was not found`);
    if (kot.status !== 'served' && kot.status !== 'received') {
      throw new ConflictException(`KOT '${kotId}' cannot be recalled from '${kot.status}'`);
    }
    return this.updateKotStatus(storeId, orderId, kotId, { status: 'received' }, true);
  }

  async cancelKot(storeId: string, orderId: string, kotId: string, body: CancelFnbKotDto) {
    const allowed = new Set(['cancel_kot', 'update_kot_status', 'cancel_completed_order']);
    if (body.flag_type && !allowed.has(body.flag_type)) {
      throw new BadRequestException('flag_type must be cancel_kot');
    }
    if (body.status && body.status.trim().toLowerCase() !== 'cancelled' && body.status.trim().toLowerCase() !== 'canceled') {
      throw new BadRequestException('cancel only accepts status cancelled');
    }
    if (body.parent_order_id && body.parent_order_id !== orderId) {
      throw new BadRequestException('parent_order_id does not match the order in the URL');
    }
    if (body.kot_order_id && body.kot_order_id !== kotId) {
      throw new BadRequestException('kot_order_id does not match the KOT in the URL');
    }

    return this.updateKotStatus(storeId, orderId, kotId, {
      flag_type: 'update_kot_status',
      parent_order_id: body.parent_order_id,
      restaurant_id: body.restaurant_id,
      zone_id: body.zone_id,
      captain_id: body.captain_id,
      status: 'cancelled',
    }, true);
  }

  async markKotItemsServed(storeId: string, orderId: string, kotId: string, body: ServeFnbKotItemsDto) {
    const parentId = body.parent_id ?? body.parent_order_id;
    if (parentId && parentId !== orderId) {
      throw new BadRequestException('parent_id does not match the order in the URL');
    }
    if (body.order_id && body.order_id !== kotId) {
      throw new BadRequestException('order_id does not match the KOT in the URL');
    }
    const itemUpdates = body.items.map((item) => {
      if (typeof item === 'string' || typeof item === 'number') {
        const id = String(item).trim();
        if (!id) throw new BadRequestException('Each item must include an id');
        return { id, served: true };
      }
      if (!item || typeof item !== 'object') throw new BadRequestException('Each item must include an id and served value');
      const entry = item as Record<string, unknown>;
      const id = String(entry.product_id ?? entry.id ?? entry.line_item_id ?? '').trim();
      if (entry.type != null && String(entry.type).toLowerCase() !== 'served') {
        throw new BadRequestException('Item type must be served');
      }
      const value = entry.served ?? entry.value;
      const normalized = typeof value === 'string' ? value.trim().toLowerCase() : value;
      if (!id || ![true, false, 'yes', 'no', 'true', 'false'].includes(normalized as never)) {
        throw new BadRequestException('Each item must include an id and a boolean or yes/no served value');
      }
      return { id, served: normalized === true || normalized === 'yes' || normalized === 'true' };
    });
    if (!itemUpdates.length) throw new BadRequestException('items is required');
    if (new Set(itemUpdates.map((item) => item.id.toLowerCase())).size !== itemUpdates.length) {
      throw new BadRequestException('Duplicate item ids are not allowed');
    }
    const itemIds = itemUpdates.map((item) => item.id);

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }

      const updated = await this.fnbOrders.markKotItemsServed({
        storeId,
        orderId,
        kotId,
        itemIds,
        itemUpdates,
        actor: body.captain_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const key = kotId.trim().toLowerCase();
      const saved = updated.document.kots.find((item) =>
        String(item.kot_number) === kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!saved) throw new NotFoundException(`KOT '${kotId}' was not found`);
      return {
        success: true,
        message: 'Order items updated successfully.',
        updated_items: itemIds,
        not_found: [],
        order_served: saved.status === 'served',
        order_status: saved.status,
        revision: updated.document.revisions.length,
        ...toFlutterKot(updated.orderId, updated.document.guest_count, updated.document.captain_id, saved),
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async cancelKotItems(storeId: string, orderId: string, kotId: string, body: ServeFnbKotItemsDto) {
    const parentId = body.parent_id ?? body.parent_order_id;
    if (parentId && parentId !== orderId) {
      throw new BadRequestException('parent_id does not match the order in the URL');
    }
    if (body.order_id && body.order_id !== kotId) {
      throw new BadRequestException('order_id does not match the KOT in the URL');
    }
    const itemIds = body.items
      .map((item) => item && typeof item === 'object'
        ? String((item as Record<string, unknown>).product_id ?? (item as Record<string, unknown>).id ?? '').trim()
        : (item === null || item === undefined ? '' : String(item).trim()))
      .filter((item) => item !== '');
    if (!itemIds.length) throw new BadRequestException('items is required');

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }

      const updated = await this.fnbOrders.cancelKotItems({
        storeId,
        orderId,
        kotId,
        itemIds,
        actor: body.captain_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      const key = kotId.trim().toLowerCase();
      const saved = updated.document.kots.find((item) =>
        String(item.kot_number) === kotId.trim()
        || item.kot_label.toLowerCase() === key
        || item.kot_id.toLowerCase() === key,
      );
      if (!saved) throw new NotFoundException(`KOT '${kotId}' was not found`);
      return {
        success: true,
        message: 'Selected KOT items cancelled successfully.',
        updated_items: itemIds,
        not_found: [],
        order_status: saved.status,
        revision: updated.document.revisions.length,
        ...toFlutterKot(updated.orderId, updated.document.guest_count, updated.document.captain_id, saved),
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async updateServiceCharge(storeId: string, body: UpdateFnbServiceChargeDto) {
    const percentage = this.readAdjustment(() => readServiceChargePercentage(body.service_charge_percentage));
    const updated = await this.adjustParent(storeId, body.order_id, body.revision, (document) => {
      document.service_charge = { percentage, amount: null };
    });
    return {
      success: true,
      order_id: updated.orderId,
      service_charge_percentage: percentage,
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  async deleteServiceCharge(storeId: string, body: FnbOrderIdRevisionDto) {
    const updated = await this.adjustParent(storeId, body.order_id, body.revision, (document) => {
      document.service_charge = null;
    });
    return {
      success: true,
      order_id: updated.orderId,
      service_charge_percentage: 0,
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  async discountCalculate(storeId: string, body: Record<string, unknown>) {
    const orderId = String(body.order_id ?? '').trim();
    if (!orderId) throw new BadRequestException('Order ID is required');
    const parent = await this.fnbOrders.findParent(storeId, orderId);
    if (!parent) throw new NotFoundException('Order not found');
    const type = parent.document.order_type;
    if (body.restaurant_id != null && String(body.restaurant_id) !== storeId) {
      throw new ForbiddenException('Restaurant ID does not match the order');
    }
    if (type === 'dine_in' && body.zone_id != null && String(body.zone_id) !== String(parent.document.zone_id ?? '')) {
      throw new ForbiddenException('Zone ID does not match the order');
    }
    if (body.order_amount == null || body.percent == null) throw new BadRequestException('Missing parameters. Required: order_amount, percent');
    const amount = Number(body.order_amount);
    const percent = Number(body.percent);
    if (!Number.isFinite(amount) || !Number.isFinite(percent) || amount < 0 || percent < 0) {
      throw new BadRequestException('order_amount and percent must be non-negative numbers.');
    }
    const actual = Number(parent.document.summary.net_total ?? 0);
    if (Math.round(amount * 100) !== Math.round(actual * 100)) {
      throw new BadRequestException({ error: 'Order amount mismatch', passed_total: amount, order_total: actual });
    }
    const name = String(body.discount_name || 'Others').trim();
    const discount = Math.round(amount * percent) / 100;
    return {
      restaurant_id: storeId,
      zone_id: parent.document.zone_id ?? null,
      order_id: orderId,
      fee_lines: [{ name: `${name.charAt(0).toUpperCase()}${name.slice(1)} (${percent}%)`, total: `-${discount}` }],
    };
  }

  async addDiscount(storeId: string, body: AddFnbDiscountDto) {
    const discount = this.readAdjustment(() => readMerchantDiscountInput({
      amount: body.amount,
      type: body.type,
      value: body.value,
      isNc: body.is_nc,
      reason: body.reason,
    }));
    const updated = await this.adjustParent(storeId, body.order_id, body.revision, (document) => {
      if (!fnbHasBillableLines(document)) {
        throw new BadRequestException('Merchant discount cannot be applied to an empty cart.');
      }
      const existing = document.merchant_discount;
      if (!discount.is_nc && existing && !existing.is_nc && (existing.value ?? 0) > 0) {
        throw new ConflictException('Merchant discount has already been applied to this order.');
      }
      if (!discount.is_nc) {
        const total = Number(document.summary.net_total ?? 0);
        const value = Number(discount.value ?? 0);
        const reduction = discount.type === 'percentage' ? Math.round(total * value) / 100 : value;
        if (Math.round((total - reduction) * 100) <= 0) {
          throw new BadRequestException('Discount amount cannot be greater than or equal to order total.');
        }
      }
      if (discount.is_nc) {
        document.merchant_discount = {
          type: existing?.type ?? null,
          amount: existing?.amount ?? null,
          value: existing?.value ?? null,
          reason: discount.reason,
          is_nc: true,
        };
        return;
      }
      document.merchant_discount = discount;
    });
    const saved = updated.document.merchant_discount;
    return {
      status: 'success',
      success: true,
      message: discount.is_nc ? 'No charges applied successfully' : 'Discount applied successfully',
      data: {
        order_id: updated.orderId,
        discount_amt: updated.document.summary.merchant_discount ?? 0,
        is_nocharge: saved?.is_nc ? 'yes' : 'no',
        discount_reason: saved?.reason ?? '',
      },
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  async removeDiscount(storeId: string, body: RemoveFnbDiscountDto) {
    const clearNc = readIsNc(body.is_nc);
    const updated = await this.adjustParent(storeId, body.order_id, body.revision, (document) => {
      const current = document.merchant_discount;
      if (!current) return;
      if (clearNc) {
        current.is_nc = false;
        current.reason = null;
        if (current.value == null && current.amount == null) document.merchant_discount = null;
        return;
      }
      if (current.is_nc) {
        current.type = null;
        current.value = null;
        current.amount = null;
        return;
      }
      document.merchant_discount = null;
    });
    return {
      status: 'success',
      success: true,
      message: clearNc ? 'No charges removed successfully' : 'Discount removed successfully',
      data: {
        order_id: updated.orderId,
        is_nocharge: 'no',
      },
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  async addTip(storeId: string, body: AddFnbTipDto) {
    const amount = this.readAdjustment(() => readTipAmount(body.amount));
    const updated = await this.adjustParent(storeId, body.order_id, body.revision, (document) => {
      if (!fnbHasBillableLines(document)) {
        throw new BadRequestException('Tip cannot be applied to an empty cart.');
      }
      if ((document.tip ?? 0) > 0) {
        throw new ConflictException('Tip already exists for this order.');
      }
      document.tip = amount;
    });
    return {
      message: 'Tip was added successfully',
      order_id: updated.orderId,
      tip_amount: updated.document.summary.tip ?? amount,
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  async removeTip(storeId: string, body: FnbOrderIdRevisionDto) {
    const updated = await this.adjustParent(storeId, body.order_id, body.revision, (document) => {
      document.tip = null;
    });
    return {
      status: 'success',
      message: 'Tip item removed successfully',
      data: { order_id: updated.orderId },
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  async cancelParent(storeId: string, orderId: string, body: CompleteFnbOrderDto) {
    const flag = body.flag_type?.trim();
    const mode = flag === 'cancel_parent_order'
      ? 'parent'
      : flag === 'cancel_takeaway_order'
        ? 'takeaway'
        : flag === 'cancel_completed_order'
          ? 'completed'
          : null;
    if (!mode) {
      throw new BadRequestException('flag_type must be cancel_parent_order, cancel_takeaway_order, or cancel_completed_order');
    }
    const parentId = body.parent_order_id ?? body.order_id;
    if (parentId && parentId !== orderId) {
      throw new BadRequestException('parent_order_id does not match the order in the URL');
    }
    try {
      const updated = await this.fnbOrders.cancelParent({
        storeId,
        orderId,
        expectedRevision: body.revision,
        mode,
        actor: body.captain_id,
        zoneId: body.zone_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      return {
        success: true,
        message: 'Order cancelled.',
        order_id: updated.orderId,
        order_number: updated.orderNumber,
        status: updated.status,
        order_status: updated.orderStatus,
        payment_status: updated.paymentStatus,
        revision: updated.document.revisions.length,
        summary: updated.document.summary,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async completeParent(storeId: string, orderId: string, body: CompleteFnbOrderDto) {
    const flag = body.flag_type?.trim();
    if (flag !== 'complete_parent_order' && flag !== 'complete_takeaway_order') {
      throw new BadRequestException('flag_type must be complete_parent_order or complete_takeaway_order');
    }
    const parentId = body.parent_order_id ?? body.order_id;
    if (parentId && parentId !== orderId) {
      throw new BadRequestException('parent_order_id does not match the order in the URL');
    }
    try {
      const updated = await this.fnbOrders.completeParent({
        storeId,
        orderId,
        expectedRevision: body.revision,
        actor: body.captain_id,
        zoneId: body.zone_id,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      return {
        success: true,
        message: 'All KOTs have been completed.',
        order_id: updated.orderId,
        order_number: updated.orderNumber,
        status: updated.status,
        order_status: updated.orderStatus,
        payment_status: updated.paymentStatus,
        revision: updated.document.revisions.length,
        summary: updated.document.summary,
      };
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async applyCoupon(storeId: string, orderId: string, body: ApplyFnbCouponDto) {
    if (!Array.isArray(body.coupon_lines) || body.coupon_lines.length !== 1) {
      throw new BadRequestException('Only one coupon can be applied.');
    }
    const entry = body.coupon_lines[0];
    if (!entry || typeof entry !== 'object') throw new BadRequestException('Coupon code is required');
    const source = entry as { code?: unknown; remove?: unknown };
    const code = String(source.code ?? '').trim();
    if (!code) throw new BadRequestException('Coupon code is required');
    const remove = source.remove === true || source.remove === 'true' || source.remove === 1 || source.remove === '1';

    const updated = await this.adjustParent(storeId, orderId, body.revision, async (document, gross) => {
      if (remove) {
        const current = document.coupon_lines[0];
        if (current && current.code.toLowerCase() !== code.toLowerCase()) {
          throw new FnbValidationError('coupon_lines', 'This coupon is not applicable to this order.');
        }
        document.coupon_lines = [];
        return;
      }
      if (!fnbHasBillableLines(document)) {
        throw new FnbValidationError('coupon_lines', 'A coupon cannot be applied to an empty cart.');
      }
      const coupon = await this.fnbOrders.findStoreCoupon(storeId, code);
      if (!coupon) throw new FnbValidationError('coupon_lines', 'The coupon code is invalid.');
      const hasSaleItem = coupon.excludeSaleItems ? await this.billHasSaleItem(storeId, document) : false;
      assertFnbCouponApplicable({
        coupon,
        gross,
        now: new Date(),
        hasSaleItem,
        matchesProduct: couponMatchesBill(document, coupon),
      });
      document.coupon_lines = [couponLineFromRule(coupon)];
    });
    const couponAmount = updated.document.summary.coupon_total ?? 0;
    return {
      success: true,
      message: remove ? 'Coupon removed successfully.' : 'Coupon applied successfully.',
      coupon_amount: couponAmount,
      discount_total: couponAmount,
      coupon_lines: updated.document.coupon_lines,
      order_id: updated.orderId,
      revision: updated.document.revisions.length,
      summary: updated.document.summary,
    };
  }

  private readAdjustment<T>(read: () => T): T {
    try {
      return read();
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private async billHasSaleItem(storeId: string, document: FnbOrderDocument): Promise<boolean> {
    for (const kot of document.kots) {
      if (!kot.include_in_totals) continue;
      for (const line of kot.line_items) {
        if (line.item_status === 'cancelled') continue;
        try {
          const selected = await this.fnbOrders.findCatalogProduct({
            storeId,
            productId: line.product_id,
            variationId: line.variation_id,
          });
          if (selected.onSale) return true;
        } catch (error) {
          if (error instanceof FnbValidationError || error instanceof ConflictException) continue;
          throw error;
        }
      }
    }
    return false;
  }

  private async adjustParent(
    storeId: string,
    orderId: string,
    revision: number | undefined,
    change: (document: FnbOrderDocument, gross: number) => void | Promise<void>,
  ) {
    try {
      const updated = await this.fnbOrders.applyParentAdjustment({
        storeId,
        orderId,
        expectedRevision: revision,
        change,
      });
      if (!updated) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      return updated;
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (error instanceof FnbValidationError) throw new UnprocessableEntityException(error.message);
      throw error;
    }
  }

    async getKitchenDisplayOrders(storeId: string, restaurantId?: string) {
      const db = this.orders.database();
      if (!db) throw new ServiceUnavailableException('Order database is unavailable');
      const requestedRestaurantId = String(restaurantId ?? '').trim();
      if (requestedRestaurantId && requestedRestaurantId.toLowerCase() !== storeId.toLowerCase()) {
        throw new ForbiddenException('Restaurant ID does not match the authenticated store');
      }

      const parents = await db.query(
        `SELECT sale.order_id::text AS order_id,
                sale.status,
                sale.total::text AS total,
                sale.customer_name,
                sale.created_at,
                COALESCE(NULLIF(sale.timezone, ''), 'UTC') AS timezone,
                COALESCE(table_row.table_name, doc.meta_value->>'table_name', '') AS table_name,
                COALESCE(zone.zone_name, doc.meta_value->>'zone_name', '') AS zone_name,
                doc.meta_value AS document
           FROM public.store_orders AS sale
           JOIN public.store_orders_meta AS doc
             ON doc.order_id = sale.order_id AND doc.meta_key = 'fnb_order'
           JOIN public.store_orders_meta AS vertical
             ON vertical.order_id = sale.order_id
            AND vertical.meta_key = 'order_vertical'
            AND vertical.meta_value = '"fnb"'::jsonb
           LEFT JOIN public.store_tables AS table_row
             ON table_row.uuid::text = doc.meta_value->>'table_id'
            AND table_row.store_id = sale.store_id
            AND COALESCE(table_row.is_deleted, false) = false
           LEFT JOIN public.store_zones AS zone
             ON zone.uuid::text = doc.meta_value->>'zone_id'
            AND zone.store_id = sale.store_id
            AND COALESCE(zone.is_deleted, false) = false
          WHERE sale.store_id = $1::uuid
            AND lower(sale.status) IN ('pending', 'processing', 'completed')
          ORDER BY sale.created_at DESC`,
        [storeId],
      ) as Array<Record<string, unknown>>;

      const activeParents = parents.map((row) => ({
        order_id: row.order_id,
        status: row.status,
        total: row.total,
        customer_name: row.customer_name,
        created_at: row.created_at,
        timezone: row.timezone,
        table_name: row.table_name,
        zone_name: row.zone_name,
        document: jsonRecord(row.document) as Partial<FnbOrderDocument>,
      }));
      const preparingKots = activeParents.flatMap((parent) =>
        (Array.isArray(parent.document.kots) ? parent.document.kots : [])
          .filter((kot) => kot.status === 'preparing')
          .map((kot) => ({ parent, kot })),
      );
      const allLines = preparingKots.flatMap(({ kot }) => kot.line_items.filter((line) => line.item_status !== 'cancelled'));
      const productIds = [...new Set(allLines.map((line) => line.product_id).filter(isPchUuid))];
      const modifierIds = [...new Set(allLines.flatMap((line) => modifierReferences(line.meta_data)))];
      const [products, categories, tags, modifiers, attributeTables] = await Promise.all([
        productIds.length
          ? db.query(
            `SELECT id::text AS id, name, product_type, regular_price::text AS regular_price,
                    sale_price::text AS sale_price, payload, COALESCE(is_deleted, false) AS is_deleted
               FROM public.store_product_items
              WHERE store_id = $1::uuid AND id = ANY($2::uuid[])`,
            [storeId, productIds],
          ) as Promise<Array<Record<string, unknown>>>
          : Promise.resolve([] as Array<Record<string, unknown>>),
        db.query(
          `SELECT id::text AS id,
                  COALESCE(to_jsonb(category)->>'name', to_jsonb(category)->>'category_name', '') AS name,
                  COALESCE(to_jsonb(category)->>'parent', to_jsonb(category)->>'parent_category_id') AS parent_id,
                  payload
             FROM public.store_product_categories AS category
            WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false`,
          [storeId],
        ) as Promise<Array<Record<string, unknown>>>,
        db.query(
          `SELECT id::text AS id,
                  COALESCE(to_jsonb(tag)->>'name', to_jsonb(tag)->>'tag_name', '') AS name
             FROM public.store_product_tags AS tag
            WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false`,
          [storeId],
        ) as Promise<Array<Record<string, unknown>>>,
        modifierIds.length
          ? db.query(
            `SELECT id::text AS id, json_data->>'name' AS name, json_data
               FROM public.store_pos_modifiers
              WHERE store_id = $1::uuid AND id = ANY($2::uuid[])
                AND COALESCE(is_deleted, false) = false`,
            [storeId, modifierIds],
          ) as Promise<Array<Record<string, unknown>>>
          : Promise.resolve([] as Array<Record<string, unknown>>),
        db.query(`SELECT to_regclass('public.store_product_attributes') AS attributes_table,
                         to_regclass('public.store_product_attribute_terms') AS terms_table`),
      ]);
      let terms: Array<Record<string, unknown>> = [];
      if (attributeTables[0]?.attributes_table && attributeTables[0]?.terms_table) {
        terms = await db.query(
          `SELECT term.id::text AS id, term.name, attribute.id::text AS attribute_id, attribute.name AS attribute_name
             FROM public.store_product_attribute_terms AS term
             JOIN public.store_product_attributes AS attribute ON attribute.id = term.attribute_id
            WHERE attribute.store_id = $1::uuid`,
          [storeId],
        ) as Array<Record<string, unknown>>;
      }

      const productById = new Map(products.map((product) => [String(product.id).toLowerCase(), product]));
      const modifierById = new Map(modifiers.map((modifier) => [String(modifier.id).toLowerCase(), String(modifier.name ?? '')]));
      const tagById = new Map(tags.map((tag) => [String(tag.id).toLowerCase(), String(tag.name ?? '')]));
      const categoryById = new Map(categories.map((category) => {
        const payload = jsonRecord(category.payload);
        return [String(category.id).toLowerCase(), {
          id: String(category.id),
          name: String(category.name || payload.name || ''),
          parentId: String(category.parent_id ?? payload.parent ?? payload.parent_id ?? ''),
        }];
      }));
      const categoryByName = new Map([...categoryById.values()].map((category) => [category.name.toLowerCase(), category.id]));
      const termById = new Map(terms.map((term) => [String(term.id).toLowerCase(), String(term.name ?? '')]));

      const response: Array<Record<string, unknown>> = [];
      const pendingByProduct = new Map<string, { productId: string; name: string; quantity: number; isVeg: boolean | null }>();
      for (const { parent, kot } of preparingKots) {
        const document = parent.document;
        const lineItems = kot.line_items
          .filter((line) => line.item_status !== 'cancelled')
          .map((line) => {
            const product = productById.get(line.product_id.toLowerCase());
            const payload = jsonRecord(product?.payload);
            const price = product && !isDatabaseTrue(product.is_deleted)
              ? currentProductPrice(product, line.variation_id)
              : 0;
            const vegFromTags = product ? productVegetarian(payload, tagById) : null;
            const lineItem: Record<string, unknown> = {
              id: line.item_id,
              product_id: line.product_id,
              item_name: line.name || (product ? latestProductDisplayName(product, line.variation_id, termById) : `Item ${line.product_id}`),
              is_served: line.item_status === 'served',
              is_veg: vegFromTags ?? line.is_veg,
              quantity: line.quantity,
              price,
              amount: Number(line.total ?? line.subtotal ?? 0) + fnbModifierAmount(line),
              modifiers: modifierNamesForMetaKey(line.meta_data, '_modifiers', modifierById),
              modifier_notes: modifierNote(line.meta_data),
              addons: modifierNamesForMetaKey(line.meta_data, '_addons', modifierById),
              combos: [],
            };
            return lineItem;
          });
        if (!lineItems.length) continue;

        response.push({
          order_id: String(parent.order_id),
          order_time: historyTime(String(parent.created_at ?? ''), String(parent.timezone ?? 'UTC')),
          order_type: document.order_type === 'dine_in' ? 'Dine In' : document.order_type === 'takeaway' ? 'Takeaways' : document.order_type === 'online' ? 'Online' : 'N/A',
          status: String(parent.status ?? ''),
          total: Number(parent.total ?? 0),
          restaurant_id: storeId,
          ...(document.order_type === 'dine_in' ? {
            table_id: document.table_id,
            table_name: String(parent.table_name ?? ''),
            zone_id: document.zone_id,
            zone_name: String(parent.zone_name ?? ''),
          } : {}),
          kot_id: kot.kot_id,
          kot_number: kot.kot_label,
          kot_order_status: kot.revision > 1 ? 'Running' : 'New',
          kot_time: historyTime(kot.kot_created_time ?? kot.status_history[0]?.at ?? '', String(parent.timezone ?? 'UTC')),
          kot_status: displayKotStatus(kot.status),
          kot_total: Number(kot.kot_total ?? 0),
          kot_order_by: orderByName(document.customer_name ?? parent.customer_name),
          kot_items: lineItems,
        });

        for (const line of kot.line_items) {
          if (line.item_status === 'cancelled') continue;
          const product = productById.get(line.product_id.toLowerCase());
          if (!product || isDatabaseTrue(product.is_deleted)) continue;
          const payload = jsonRecord(product.payload);
          const productId = String(product.id);
          const key = productId.toLowerCase();
          const currentVeg = productVegetarian(payload, tagById) ?? readOptionalBoolean(payload.is_veg);
          const displayName = latestProductDisplayName(product, line.variation_id, termById);
          const aggregate = pendingByProduct.get(key);
          if (aggregate) {
            aggregate.quantity += line.quantity;
            if (aggregate.isVeg === null) aggregate.isVeg = currentVeg;
          } else {
            pendingByProduct.set(key, { productId, name: displayName, quantity: line.quantity, isVeg: currentVeg });
          }
        }
      }

      const categoriesByTop = new Map<string, { categoryId: string; categoryName: string; quantity: number; products: Array<Record<string, unknown>> }>();
      for (const pending of pendingByProduct.values()) {
        const product = productById.get(pending.productId.toLowerCase());
        if (!product) continue;
        const payload = jsonRecord(product.payload);
        for (const categoryId of productCategoryIds(payload, categoryById, categoryByName)) {
          const top = topLevelCategory(categoryId, categoryById);
          if (!top || ['uncategorized', 'default'].includes(top.name.trim().toLowerCase())) continue;
          const group = categoriesByTop.get(top.id) ?? {
            categoryId: top.id,
            categoryName: top.name,
            quantity: 0,
            products: [],
          };
          group.products.push({
            product_id: pending.productId,
            item_name: pending.name,
            quantity: pending.quantity,
            is_veg: pending.isVeg,
          });
          group.quantity += pending.quantity;
          categoriesByTop.set(top.id, group);
        }
      }
      const categoryProducts = [...categoriesByTop.values()]
        .map((category) => ({
          category_id: category.categoryId,
          category_name: category.categoryName,
          quantity: category.quantity,
          products: category.products.sort((left, right) => String(left.item_name).localeCompare(String(right.item_name))),
        }))
        .sort((left, right) => left.category_name.localeCompare(right.category_name));

      return { category_products: categoryProducts, response };
    }

    async listKitchen(storeId: string, query: { orderType?: string; zoneId?: string; date?: string }) {
      const orderType = kitchenOrderType(query.orderType);
      const zoneId = query.zoneId?.trim() || null;
      const date = query.date?.trim() || null;
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new BadRequestException('date must be YYYY-MM-DD');
      }

      const parents = await this.fnbOrders.listKitchenDocuments({ storeId, orderType, zoneId, date });
      const queue = new Set(['received', 'pending', 'preparing', 'ready', 'recalled']);
      const rows = [];
      for (const parent of parents) {
        for (const kot of parent.document.kots) {
          if (!queue.has(kot.status)) continue;
          const ticket = toFlutterKot(parent.orderId, parent.document.guest_count, parent.document.captain_id, kot);
          rows.push({
            order_id: parent.orderId,
            order_number: parent.orderNumber,
            order_type: parent.document.order_type,
            status: parent.status,
            table_id: parent.document.table_id,
            table_name: parent.document.table_name,
            zone_id: parent.document.zone_id,
            zone_name: parent.document.zone_name,
            guest_count: parent.document.guest_count,
            kot_id: ticket.id,
            kot_number: ticket.kot_number,
            kot_status: ticket.status,
            kot_time: ticket.time,
            kot_total: ticket.total,
            captain_id: ticket.captain_id,
            kot_items: ticket.line_items,
          });
        }
      }
      return rows;
    }
}


function kitchenOrderType(value?: string): string | null {
  if (!value || !value.trim()) return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key === 'dine_in' || key === 'dinein') return 'dine_in';
  if (key === 'takeaway' || key === 'takeaways') return 'takeaway';
  if (key === 'online' || key === 'online_order' || key === 'online_orders' || key === 'delivery') return 'online';
  throw new BadRequestException('order_type must be dine_in, takeaway, or online');
}


function kotClock(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const hour = date.getHours();
  const hour12 = hour % 12 || 12;
  const suffix = hour >= 12 ? 'PM' : 'AM';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(hour12)}:${pad(date.getMinutes())} ${suffix}`;
}

function kotTime(value: string | null): string {
  if (!value) return kotClock(new Date());
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return kotClock(parsed);
}

function lastKotStatusTime(kot: FnbKot, statuses: string[]): string | null {
  const accepted = new Set(statuses.map((status) => status.toLowerCase()));
  for (const event of [...(kot.status_history ?? [])].reverse()) {
    if (accepted.has(String(event.to).toLowerCase()) && event.at) return event.at;
  }
  return null;
}

function elapsedWholeMinutes(start: string, end: string, timezone: string): number | null {
  const startAt = parseHistoryDate(start, timezone);
  const endAt = parseHistoryDate(end, timezone);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) return null;
  return Math.floor((endAt - startAt) / 60_000);
}

function historyTime(value: string, timezone: string): string {
  const date = new Date(parseHistoryDate(value, timezone));
  if (Number.isNaN(date.getTime())) return value;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).formatToParts(date);
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')} ${part('dayPeriod').toUpperCase()}`;
  } catch {
    return kotClock(date);
  }
}

function parseHistoryDate(value: string, timezone: string): number {
  if (/(?:z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return Date.parse(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*(AM|PM))?$/i.exec(value.trim());
  if (!match) return Date.parse(value);
  const [, year, month, day, hourText, minute, second = '0', fraction = '0', period] = match;
  let hour = Number(hourText);
  if (period) {
    hour %= 12;
    if (period.toUpperCase() === 'PM') hour += 12;
  }
  const millisecond = Number(`0.${fraction}`) * 1000;
  const localAsUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), hour, Number(minute), Number(second), millisecond);
  try {
    const offsetAt = (instant: number) => {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(instant));
      const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
      return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - instant;
    };
    let instant = localAsUtc - offsetAt(localAsUtc);
    instant = localAsUtc - offsetAt(instant);
    return instant;
  } catch {
    return Date.parse(value);
  }
}

function isPchUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isUnresolvedTemplateValue(value: string): boolean {
  return /^\{\{[^{}]+\}\}$/.test(value.trim());
}

function jsonRecord(value: unknown): Record<string, any> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function isDatabaseTrue(value: unknown): boolean {
  return value === true || value === 't' || value === 'true';
}

function orderByName(value: unknown): string {
  const name = String(value ?? '').trim();
  return !name || name.toLowerCase() === 'walk-in customer' ? 'guest' : name;
}

function modifierReferences(metaData: FnbLineItem['meta_data']): string[] {
  return metaData.flatMap((entry) => {
    if ((entry.key !== '_modifiers' && entry.key !== '_addons') || !Array.isArray(entry.value)) return [];
    return entry.value.flatMap((modifier) => {
      const value = jsonRecord(modifier);
      const id = value.modifier_id ?? value.modifierId ?? value.id;
      return isPchUuid(id) ? [id] : [];
    });
  });
}

function modifierNames(
  metaData: FnbLineItem['meta_data'],
  latestNames: Map<string, string>,
): string[] {
  return metaData.flatMap((entry) => {
    if ((entry.key !== '_modifiers' && entry.key !== '_addons') || !Array.isArray(entry.value)) return [];
    return entry.value.map((modifier) => {
      const value = jsonRecord(modifier);
      const id = String(value.modifier_id ?? value.modifierId ?? value.id ?? '').toLowerCase();
      return latestNames.get(id) || String(value.name ?? (id || ''));
    }).filter(Boolean);
  });
}

function modifierNamesForMetaKey(
  metaData: FnbLineItem['meta_data'],
  metaKey: '_addons' | '_modifiers',
  latestNames: Map<string, string>,
): string[] {
  return metaData
    .filter((entry) => entry.key === metaKey && Array.isArray(entry.value))
    .flatMap((entry) => (entry.value as unknown[]).map((modifier) => {
      const value = jsonRecord(modifier);
      const id = String(value.modifier_id ?? value.modifierId ?? value.id ?? '').toLowerCase();
      return latestNames.get(id) || String(value.name ?? (id || ''));
    }).filter(Boolean));
}

function modifierNote(metaData: FnbLineItem['meta_data']): unknown {
  const value = metaData.find((entry) => entry.key === '_modifier_notes')?.value;
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return value;
}

function productVegetarian(payload: Record<string, any>, latestTags: Map<string, string>): boolean | null {
  const tags = Array.isArray(payload.tags) ? payload.tags : Array.isArray(payload.product_tags) ? payload.product_tags : [];
  const names = tags.map((tag: unknown) => {
    const value = jsonRecord(tag);
    const id = String(value.id ?? value.tag_id ?? (typeof tag === 'string' ? tag : '')).toLowerCase();
    const fallbackName = typeof tag === 'string' && !isPchUuid(tag) ? tag : '';
    return String(value.name ?? latestTags.get(id) ?? fallbackName).toLowerCase();
  });
  if (names.some((name: string) => name.includes('non-vegetarian') || name.includes('non vegetarian') || name.includes('nonvegetarian'))) return false;
  if (names.some((name: string) => name.includes('vegetarian'))) return true;
  return null;
}

function readOptionalBoolean(value: unknown): boolean | null {
  if (value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true' || String(value).toLowerCase() === 'yes') return true;
  if (value === false || value === 0 || value === '0' || String(value).toLowerCase() === 'false' || String(value).toLowerCase() === 'no') return false;
  return null;
}

function productCategoryIds(
  payload: Record<string, any>,
  categoryById: Map<string, { id: string; name: string; parentId: string }>,
  categoryByName: Map<string, string>,
): string[] {
  const sources = [
    ...(Array.isArray(payload.categories) ? payload.categories : []),
    ...(Array.isArray(payload.category_ids) ? payload.category_ids : []),
    ...(payload.category_id != null ? [payload.category_id] : []),
  ];
  const ids = new Set<string>();
  for (const source of sources) {
    const value = jsonRecord(source);
    const rawId = String(value.id ?? value.category_id ?? (typeof source === 'string' || typeof source === 'number' ? source : '')).trim();
    const rawName = String(value.name ?? (typeof source === 'string' && !categoryById.has(rawId.toLowerCase()) ? source : '')).trim().toLowerCase();
    const category = categoryById.get(rawId.toLowerCase());
    const categoryId = category?.id ?? categoryByName.get(rawName);
    if (categoryId) ids.add(categoryId);
  }
  return [...ids];
}

function topLevelCategory(
  categoryId: string,
  categories: Map<string, { id: string; name: string; parentId: string }>,
): { id: string; name: string; parentId: string } | null {
  let current = categories.get(categoryId.toLowerCase()) ?? null;
  if (!current) return null;
  const seen = new Set<string>();
  while (current.parentId && current.parentId !== '0' && current.parentId.toLowerCase() !== 'null' && !seen.has(current.id.toLowerCase())) {
    seen.add(current.id.toLowerCase());
    const parent = categories.get(current.parentId.toLowerCase());
    if (!parent) break;
    current = parent;
  }
  return current;
}

function latestProductDisplayName(
  product: Record<string, unknown>,
  variationId: string | null,
  termNames: Map<string, string>,
): string {
  const name = String(product.name ?? '');
  if (!variationId) return name;
  const payload = jsonRecord(product.payload);
  const variations = Array.isArray(payload.variations) ? payload.variations : [];
  const variation = variations.map(jsonRecord).find((row) => String(row.id ?? '').toLowerCase() === variationId.toLowerCase());
  if (!variation) return name;
  if (variation.name) return String(variation.name);
  const options = (Array.isArray(variation.attributes) ? variation.attributes : []).flatMap((raw: unknown) => {
    const attribute = jsonRecord(raw);
    const option = attribute.option ?? attribute.term_id ?? attribute.termId;
    const optionName = typeof option === 'object' && option !== null
      ? String(jsonRecord(option).name ?? jsonRecord(option).value ?? '')
      : termNames.get(String(option ?? '').toLowerCase()) ?? String(option ?? '');
    return optionName ? [optionName] : [];
  });
  return options.length ? `${name} - ${options.join(' / ')}` : name;
}

function fnbModifierAmount(line: FnbLineItem): number {
  const recorded = line.meta_data.find((entry) => entry.key === '_extra_modifier_amount')?.value;
  const recordedAmount = Number(recorded);
  if (recorded != null && Number.isFinite(recordedAmount)) return recordedAmount;
  return line.meta_data
    .filter((entry) => entry.key === '_modifiers' || entry.key === '_addons')
    .flatMap((entry) => Array.isArray(entry.value) ? entry.value : [])
    .reduce((sum, modifier) => sum + (Number(jsonRecord(modifier).total) || 0), 0);
}

function currentProductPrice(product: Record<string, unknown>, variationId: string | null): number {
  const payload = jsonRecord(product.payload);
  let priceSource = payload;
  if (variationId) {
    const variations = Array.isArray(payload.variations) ? payload.variations : [];
    const variation = variations.map(jsonRecord).find((candidate) => String(candidate.id ?? '').toLowerCase() === variationId.toLowerCase());
    if (!variation) return 0;
    priceSource = variation;
  }
  const regular = Number(priceSource.regular_price ?? (variationId ? undefined : product.regular_price));
  if (!Number.isFinite(regular) || regular < 0) return 0;
  const saleValue = priceSource.sale_price ?? (variationId ? undefined : product.sale_price);
  const sale = saleValue == null || saleValue === '' ? Number.NaN : Number(saleValue);
  if (!Number.isFinite(sale) || sale < 0 || sale >= regular) return regular;
  const now = Date.now();
  const from = priceSource.date_on_sale_from_gmt ?? priceSource.date_on_sale_from;
  const to = priceSource.date_on_sale_to_gmt ?? priceSource.date_on_sale_to;
  if (from && Date.parse(String(from)) > now) return regular;
  if (to && Date.parse(String(to)) < now) return regular;
  return sale;
}

function fnbListCreatedVia(orderType: string | null | undefined, createdVia: string | null | undefined): string {
  if (createdVia === 'orderout' || orderType === 'online') return 'online';
  if (orderType === 'takeaway') return 'takeaway';
  if (orderType === 'dine_in') return 'rest-api';
  return displayCreatedVia(createdVia);
}

function displayKotStatus(status: FnbKot['status']): string {
  const labels: Record<FnbKot['status'], string> = {
    received: 'Received',
    pending: 'Pending',
    preparing: 'Preparing',
    ready: 'Ready',
    served: 'Served',
    completed: 'Completed',
    cancelled: 'Cancelled',
    recalled: 'Recalled',
  };
  return labels[status];
}

function toFlutterKot(orderId: string, guestCount: number | null, captainFallback: string | null, kot: FnbKot) {
  const actor = kot.status_history[0]?.actor ?? captainFallback;
  const captainId = actor != null && actor !== '' && Number.isFinite(Number(actor)) ? Number(actor) : null;
  return {
    id: kot.kot_number,
    kot_id: kot.kot_number,
    kot_number: kot.kot_label,
    time: kotTime(kot.kot_created_time ?? kot.status_history[0]?.at ?? null),
    status: kot.status,
    total: kot.kot_total ?? 0,
    parent_order_id: orderId,
    captain_id: captainId,
    guest_count: guestCount,
    line_items: kot.line_items.map((line) => {
      const price = line.product_price ?? line.total ?? line.subtotal ?? 0;
      const productId = Number(line.product_id);
      const variationId = line.variation_id == null ? null : Number(line.variation_id);
      return {
        id: line.item_id || line.variation_id || line.product_id,
        product_id: Number.isFinite(productId) ? productId : line.product_id,
        variation_id: line.variation_id == null ? null : (Number.isFinite(variationId) ? variationId : line.variation_id),
        name: line.name,
        item_name: line.name,
        quantity: line.quantity,
        is_veg: line.is_veg === true,
        is_served: line.item_status === 'served',
        is_cancelled: line.item_status === 'cancelled',
        price,
        amount: price * line.quantity,
        meta_data: line.meta_data,
      };
    }),
  };
  
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { OrderRepository } from '../order.repository';
import { CreateFnbOrderDto } from './dto/create-fnb-order.dto';
import { FnbValidationError, type FnbKot, type FnbOrderType } from './fnb-order.document';
import { FnbOrderRepository } from './fnb-order.repository';
import { normalizeFnbCreateOrder, normalizeFnbKot, normalizeFnbKotStatus } from './fnb-order.normalize';
import { validateParentSnapshot } from './fnb-parent.calculate';
import { QueryFailedError } from 'typeorm';
import { UpdateFnbOrderDto } from './dto/update-fnb-order.dto';
import { AddFnbKotDto } from './dto/add-fnb-kot.dto';
import { validateKotSnapshot } from './fnb-kot.calculate';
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
  ) {}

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
        order_type: document.order_type,
        table_id: document.table_id,
        table_name: document.table_name,
        zone_id: document.zone_id,
        zone_name: document.zone_name,
        kots: document.kots,
        guest_count: document.guest_count,
        order_datetime: document.order_datetime,
        summary: document.summary,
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

    return {
      success: true,
      page,
      limit: Math.min(100, limit),
      total: result.total,
      orders: result.rows.map((row) => ({
        order_id: row.orderId,
        order_number: row.orderNumber,
        order_type: row.orderType,
        status: row.status,
        order_status: row.orderStatus,
        payment_status: row.paymentStatus,
        total: row.total,
        table_id: row.tableId,
        table_name: row.tableName,
        zone_id: row.zoneId,
        zone_name: row.zoneName,
        guest_count: row.guestCount,
        order_datetime: row.orderDatetime,
        created_at: row.createdAt,
        kot_count: row.kotCount,
      })),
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
        { ...body, status: body.status ?? 'preparing' },
        { kotNumber: 1, actor: body.captain_id },
      );
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      throw error;
    }

    const snapshot = validateKotSnapshot(kot);
    if (!snapshot.ok) throw new UnprocessableEntityException(snapshot.message);

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }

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
      return toFlutterKot(found.orderId, found.document.guest_count, found.document.captain_id, kot);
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

    const snapshot = validateKotSnapshot(parsed);
    if (!snapshot.ok) throw new UnprocessableEntityException(snapshot.message);

    try {
      const current = await this.fnbOrders.findParent(storeId, orderId);
      if (!current) throw new NotFoundException(`F&B order '${orderId}' was not found`);
      if (body.zone_id && current.document.zone_id && body.zone_id !== current.document.zone_id) {
        throw new ForbiddenException('Restaurant or Zone ID does not match with order Restaurant or Zone ID.');
      }

      const updated = await this.fnbOrders.updateKotLines({
        storeId,
        orderId,
        kotId,
        expectedRevision: body.revision,
        lineItems: parsed.line_items,
        note: body.note !== undefined ? parsed.note : undefined,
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
      return toFlutterKot(updated.orderId, updated.document.guest_count, updated.document.captain_id, saved);
    } catch (error) {
      if (error instanceof FnbValidationError) throw new BadRequestException(error.message);
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
  }

  async updateKotStatus(storeId: string, orderId: string, kotId: string, body: UpdateFnbKotStatusDto) {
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
        expectedRevision: body.revision,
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
      return toFlutterKot(updated.orderId, updated.document.guest_count, updated.document.captain_id, saved);
    } catch (error) {
      const code = error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
      if (code === '22P02') throw new NotFoundException(`F&B order '${orderId}' was not found`);
      throw error;
    }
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
      revision: body.revision,
      status: 'cancelled',
    });
  }

  async markKotItemsServed(storeId: string, orderId: string, kotId: string, body: ServeFnbKotItemsDto) {
    const parentId = body.parent_id ?? body.parent_order_id;
    if (parentId && parentId !== orderId) {
      throw new BadRequestException('parent_id does not match the order in the URL');
    }
    if (body.order_id && body.order_id !== kotId) {
      throw new BadRequestException('order_id does not match the KOT in the URL');
    }
    const itemIds = body.items
      .map((item) => (item === null || item === undefined ? '' : String(item).trim()))
      .filter((item) => item !== '');
    if (!itemIds.length) throw new BadRequestException('items is required');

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
        expectedRevision: body.revision,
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
        id: line.item_id,
        product_id: Number.isFinite(productId) ? productId : line.product_id,
        variation_id: line.variation_id == null ? null : (Number.isFinite(variationId) ? variationId : line.variation_id),
        name: line.name,
        item_name: line.name,
        quantity: line.quantity,
        is_veg: line.is_veg === true,
        is_served: line.item_status === 'served',
        price,
        amount: price * line.quantity,
        meta_data: line.meta_data,
      };
    }),
  };
  
}
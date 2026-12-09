import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { OrderRepository } from '../order.repository';
import { CreateFnbOrderDto } from './dto/create-fnb-order.dto';
import { FnbValidationError, type FnbOrderType } from './fnb-order.document';
import { FnbOrderRepository } from './fnb-order.repository';
import { normalizeFnbCreateOrder } from './fnb-order.normalize';
import { validateParentSnapshot } from './fnb-parent.calculate';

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
  zoneId: string | null;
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
      zoneId: document.zone_id,
      guestCount: document.guest_count,
    };
  }
}
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OrderRepository } from '../order.repository';
import { FnbOrderDocument, FnbOrderType } from './fnb-order.document';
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
}
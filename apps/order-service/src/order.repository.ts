import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, OnApplicationShutdown, OnModuleInit, ServiceUnavailableException, NotFoundException } from '@nestjs/common';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { jwtSecret } from '@pch/auth';
import { DataSource, EntityManager, In, QueryFailedError, Repository } from 'typeorm';
import Redis from 'ioredis';
import { postgresConnectionOptions } from '@pinaka-delivery-hub/database';
import { OrderEntity, OrderType, PaymentMethod, PaymentStatus, OrderStatus } from './entities/order.entity';
import { OrderItemEntity } from './entities/order-item.entity';
import { OrderStatusHistoryEntity } from './entities/order-status-history.entity';
import { StoreOrderEntity } from './entities/store-order.entity';
import { StoreOrderMetaEntity } from './entities/store-order-meta.entity';
import { cashChangeReturned, isCashTender } from './calculations/order-change';
import { ensureStorePosPaymentsSchema } from './schemas/store-pos-payments.schema';
import { ensureStoreOrdersMetaSchema } from './schemas/store-orders-meta.schema';
import { orderDbRequired, orderSchemaChangesOnStartup } from './config/runtime-flags';
import {
  allocateRoundedTax,
  applyCouponDiscountToStoredLinesAndTax,
  applyMerchantDiscountToStoredTax,
  applyPosSaleCalculation,
  type SaleTaxConfiguration,
  adminOrderCounts,
  assignFixedCartCouponDiscounts,
  calculateDiscountTotal,
  couponToApply,
  recordAppliedCouponAmount,
  calculateStoreOrder,
  effectiveFeeTotal,
  feeLinesForCalculation,
  isTaxableSaleLine,
  listOrderTotal,
  orderTotalWithTax,
  representedCouponDiscount,
  sumCouponDiscounts,
  type StoreOrderCalculationInput,
  sumLineSubtotals,
  sumLineTotals,
  taxUnitsForMinor,
} from './calculations/store-order.calculations';
import {
  groupOrderPaymentTransactions,
  type CardPaymentTransactionRow,
  type OrderPaymentTransaction,
} from './responses/order-payment-transactions';

const CARD_PAYMENT_METHODS = new Set(['card', 'pos-card', 'credit', 'debit', 'credit-card', 'debit-card']);
const EBT_PAYMENT_METHODS = new Set(['ebt', 'pos-ebt', 'ebt-card']);

function paymentTenderFamily(method: unknown): 'card' | 'ebt' | null {
  const normalized = String(method || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (CARD_PAYMENT_METHODS.has(normalized)) return 'card';
  if (EBT_PAYMENT_METHODS.has(normalized)) return 'ebt';
  return null;
}

@Injectable()
export class OrderRepository implements OnModuleInit, OnApplicationShutdown {
  private dataSource?: DataSource;
  private loyaltyPaymentVoid?: (scope: { merchantId: string; storeId: string; orderId: string }) => Promise<void>;
  private loyaltyOrderCompleted?: (scope: { merchantId: string; storeId: string; orderId: string }) => Promise<void>;
  private storeOrderRepo?: Repository<StoreOrderEntity>;
  private itemRepo?: Repository<OrderItemEntity>;
  private historyRepo?: Repository<OrderStatusHistoryEntity>;
  private redisClient?: Redis;
  private isDbConnected = false;
  private isRedisConnected = false;

  private inMemoryOrders: OrderEntity[] = [];
  private inMemoryItems: OrderItemEntity[] = [];
  private inMemoryHistory: OrderStatusHistoryEntity[] = [];

  async onModuleInit() {
    // Startup DDL stays on for local dev (default). On ECS set ORDER_SERVICE_SCHEMA_ON_STARTUP=false
    // and run the one-off migrate task instead, so replicas never race on schema changes.
    const runSchema = orderSchemaChangesOnStartup();
    try {
      if (runSchema) {
        await this.migrateLegacyOrderIdsBeforeOrm();
        await this.migrateOrderColumnsToSnakeCase();
      }
      this.dataSource = new DataSource({
        ...postgresConnectionOptions([StoreOrderEntity, StoreOrderMetaEntity, OrderItemEntity, OrderStatusHistoryEntity]),
        synchronize: false,
      });
      await this.dataSource.initialize();
      if (runSchema) {
        await this.ensureOrderUuidSchema();
        await this.ensurePosOrderColumns();
        await this.ensureStoreOrdersTable();
        await ensureStorePosPaymentsSchema(this.dataSource);
        await ensureStoreOrdersMetaSchema(this.dataSource);
      } else {
        console.log('ℹ️ [Order Service DB] Startup schema changes skipped (ORDER_SERVICE_SCHEMA_ON_STARTUP=false).');
      }
      this.storeOrderRepo = this.dataSource.getRepository(StoreOrderEntity);
      this.itemRepo = this.dataSource.getRepository(OrderItemEntity);
      this.historyRepo = this.dataSource.getRepository(OrderStatusHistoryEntity);
      this.isDbConnected = true;
    } catch (err: any) {
      if (orderDbRequired()) {
        // On ECS an in-memory fallback would silently lose orders; fail so the task is replaced.
        console.error(`❌ [Order Service DB] Unavailable (${err.message}) and ORDER_SERVICE_REQUIRE_DB=true.`);
        throw err;
      }
      console.log(`⚠️ [Order Service DB] Offline (${err.message}). Using in-memory store fallback.`);
      this.isDbConnected = false;
    }

    try {
      this.redisClient = new Redis({
        host: process.env.REDIS_HOST || 'localhost',
        port: Number(process.env.REDIS_PORT) || 6379,
        lazyConnect: true,
        connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 3000,
        maxRetriesPerRequest: 1,
        // Do not hold Nest's startup open retrying an unavailable optional cache.
        retryStrategy: () => null,
      });
      const redisConnectTimeoutMs = Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 3000;
      let redisConnectTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.redisClient.connect(),
          new Promise<never>((_, reject) => {
            redisConnectTimer = setTimeout(
              () => reject(new Error(`Redis connection timed out after ${redisConnectTimeoutMs}ms`)),
              redisConnectTimeoutMs,
            );
          }),
        ]);
      } finally {
        if (redisConnectTimer) clearTimeout(redisConnectTimer);
      }
      this.isRedisConnected = true;
      console.log('⚡ [Order Service Redis] Connected to Redis Container');
    } catch (err: any) {
      this.redisClient?.disconnect();
      console.log(`⚠️ [Order Service Redis] Offline (${err.message}).`);
      this.isRedisConnected = false;
    }
  }

  /** Dependency status for GET /ready. Database is required; Redis is an optional cache. */
  async readiness(timeoutMs = 2000): Promise<{
    database: { ok: boolean; error?: string };
    redis: { ok: boolean; status: string };
  }> {
    let database: { ok: boolean; error?: string } = { ok: false, error: 'not connected' };
    if (this.isDbConnected && this.dataSource?.isInitialized) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.dataSource.query('SELECT 1'),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
          }),
        ]);
        database = { ok: true };
      } catch (err: any) {
        database = { ok: false, error: err?.message || 'query failed' };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const redisStatus = this.redisClient?.status || 'not configured';
    return { database, redis: { ok: this.isRedisConnected && redisStatus === 'ready', status: redisStatus } };
  }

  async onApplicationShutdown(signal?: string) {
    if (signal) console.log(`🛑 [Order Service] ${signal} received, closing connections.`);
    try {
      if (this.redisClient && this.redisClient.status !== 'end') await this.redisClient.quit();
    } catch {
      this.redisClient?.disconnect();
    }
    this.isRedisConnected = false;
    try {
      if (this.dataSource?.isInitialized) await this.dataSource.destroy();
    } catch (err: any) {
      console.error(`[Order Service DB] Error while closing: ${err?.message}`);
    }
    this.isDbConnected = false;
  }

  async calculate(input: StoreOrderCalculationInput = {}, storeId?: string) {
    const result = calculateStoreOrder(input);
    if (!input.includeCashbackFee) return { ...result, cashbackFee: 0 };
    const cashbackLine = (input.lineItems || []).find(
      (line) => String(line?.name || '').trim().toLowerCase() === 'cashback',
    );
    const amount = input.cashbackAmount ?? Math.abs(Number(cashbackLine?.total || 0));
    const cashbackFee = await this.cashbackFeeForAmount(storeId || '', amount);
    return { ...result, cashbackFee };
  }

  database() {
    return this.isDbConnected ? this.dataSource : undefined;
  }

  registerLoyaltyPaymentVoid(
    handler: (scope: { merchantId: string; storeId: string; orderId: string }) => Promise<void>,
  ): void {
    this.loyaltyPaymentVoid = handler;
  }

  registerLoyaltyOrderCompleted(
    handler: (scope: { merchantId: string; storeId: string; orderId: string }) => Promise<void>,
  ): void {
    this.loyaltyOrderCompleted = handler;
  }

  private async notifyLoyaltyCompleted(
    scope: { merchantId: string; storeId: string; orderId: string },
    status: unknown,
    orderStatus?: unknown,
    paymentStatus?: unknown,
  ): Promise<void> {
    const normalize = (value: unknown) => String(value || '').trim().toLowerCase().replace(/_/g, '-');
    const current = normalize(status);
    const internal = normalize(orderStatus);
    const closed = ['cancelled', 'canceled', 'refunded', 'failed'];
    const earns = !closed.includes(current) && !closed.includes(internal)
      && (current === 'completed' || internal === 'completed' || String(paymentStatus || '').trim().toUpperCase() === 'PAID');
    if (!earns || !this.loyaltyOrderCompleted || !scope.merchantId || !scope.storeId || !scope.orderId) return;
    try {
      await this.loyaltyOrderCompleted(scope);
    } catch (error) {
      console.error('[Loyalty] Completed order credit failed', error);
    }
  }

  async createOrder(orderData: any): Promise<{ order: OrderEntity; items: OrderItemEntity[]; storeOrder: StoreOrderEntity | null; duplicate: boolean }> {
    if (!this.isDbConnected || !this.dataSource || !this.storeOrderRepo) {
      throw new ServiceUnavailableException('Order database is unavailable; the order was not saved');
    }
    const originalPayload = JSON.parse(JSON.stringify(orderData.requestPayload || {}));
    orderData.requestPayload = originalPayload;
    const sourcePayload = JSON.parse(JSON.stringify(originalPayload));
    if (this.isDbConnected && this.dataSource) {
      const stores = await this.dataSource.query(
        `SELECT id, merchant_id, currency, timezone
         FROM public.stores
         WHERE id = $1::uuid AND COALESCE(is_deleted, false) = false
         LIMIT 1`,
        [orderData.storeId],
      );
      if (!stores.length) {
        throw new BadRequestException(`Store '${orderData.storeId}' was not found`);
      }
      const storeMerchantId = String(stores[0].merchant_id || '');
      if (orderData.authorizedStoreId
        && String(orderData.authorizedStoreId).toLowerCase() !== String(stores[0].id).toLowerCase()) {
        throw new ForbiddenException('Bearer token is not authorized for the requested store');
      }
      if (orderData.authorizedMerchantId
        && String(orderData.authorizedMerchantId).toLowerCase() !== storeMerchantId.toLowerCase()) {
        throw new ForbiddenException('Bearer token is not authorized for the requested store');
      }
      if (orderData.merchantId && String(orderData.merchantId).toLowerCase() !== storeMerchantId.toLowerCase()) {
        throw new ForbiddenException('Merchant does not own the requested store');
      }
      orderData.merchantId = storeMerchantId;
      orderData.currency = stores[0].currency || 'USD';
      orderData.timezone = stores[0].timezone || 'UTC';
    }
    const clientOrderId = String(orderData.clientOrderId || '').trim() || undefined;
    const requestHash = discountRequestHash(originalPayload);
    const confirmation = originalPayload.discountConfirmation !== undefined
      ? readDiscountConfirmation(originalPayload.discountConfirmation, String(orderData.storeId), clientOrderId || '', requestHash)
      : undefined;
    if (confirmation) {
      if (clientOrderId) {
        const existing = await this.findDuplicateClientOrder(orderData.storeId, clientOrderId);
        const graph = existing && await this.confirmedDiscountDuplicate(existing.orderId, requestHash);
        if (graph) return { order: graph.order, items: graph.items, storeOrder: graph.storeOrder, duplicate: true };
      }
      if (orderData.paymentStatus === PaymentStatus.PAID || hasChargedPayment(originalPayload)) {
        throw new HttpException({ requiresConfirmation: false, code: 'PAYMENT_ADJUSTMENT_REQUIRED',
          message: 'A charged payment requires adjustment or refund before repricing.' }, 409);
      }
      removeRejectedDiscounts(sourcePayload, confirmation.discounts);
      delete sourcePayload.discountConfirmation;
      sourcePayload._discount_confirmation_request_hash = requestHash;
      orderData.requestPayload = sourcePayload;
    }
    // A POS cancellation is sent through the create endpoint with the original
    // client order id. Resolve and cancel it before product/tax enrichment: the
    // navigation snapshot may contain stale coupon/item data, but cancellation
    // must only depend on the persisted order identity and requested status.
    const incomingStatus = String(orderData.orderStatus || orderData.status || sourcePayload?.status || '')
      .trim().replace(/-/g, '_').toUpperCase();
    if (clientOrderId && incomingStatus === OrderStatus.CANCELLED) {
      const duplicate = await this.findDuplicateClientOrder(orderData.storeId, clientOrderId);
      if (duplicate) {
        const cancelled = await this.cancelDuplicateIfRequested(duplicate.orderId, orderData, sourcePayload);
        if (!cancelled) throw new ServiceUnavailableException('The existing order could not be cancelled');
        return {
          order: cancelled.order,
          items: cancelled.items,
          storeOrder: cancelled.storeOrder,
          duplicate: true,
        };
      }
    }
    if (confirmation) await this.prepareDiscountConfirmationOrder(orderData, sourcePayload, confirmation.discounts);
    else await this.enrichWooCommerceCreateOrder(orderData, sourcePayload);
    if (clientOrderId) {
      const duplicate = await this.findDuplicateClientOrder(orderData.storeId, clientOrderId);
      if (duplicate) {
        const cancelled = await this.cancelDuplicateIfRequested(duplicate.orderId, orderData, sourcePayload);
        if (!cancelled) {
          throw new ConflictException(`An order with client order ID '${clientOrderId}' already exists`);
        }
        return {
          order: cancelled.order,
          items: cancelled.items,
          storeOrder: cancelled.storeOrder,
          duplicate: true,
        };
      }
    }
    const id = randomUUID();
    const orderNumber = `#${Math.floor(1000 + Math.random() * 9000)}`;

    let subtotal = 0;
    const items: OrderItemEntity[] = (orderData.items || []).map((i: any, idx: number) => {
      const lineTotal = i.totalPrice !== undefined
        ? Number(i.totalPrice)
        : Number(i.quantity || 1) * Number(i.unitPrice || 0);
      subtotal += lineTotal;
      return {
        id: `ITEM-${id}-${idx + 1}`,
        orderId: id,
        productId: i.productId || `PROD-${idx + 1}`,
        productName: i.productName || 'Sales Item',
        quantity: Number(i.quantity || 1),
        unitPrice: Number(i.unitPrice || 0),
        totalPrice: lineTotal,
        modifiers: i.modifiers || [],
      };
    });

    subtotal = orderData.subtotal !== undefined ? Number(orderData.subtotal) : subtotal;
    const taxAmount = orderData.taxAmount !== undefined ? Number(orderData.taxAmount) : Math.round(subtotal * 0.0825 * 100) / 100;
    const discountAmount = Number(orderData.discountAmount || 0);
    const tipAmount = Number(orderData.tipAmount || 0);
    const totalAmount = orderData.totalAmount !== undefined
      ? Number(orderData.totalAmount)
      : subtotal - discountAmount + tipAmount;

    const order: OrderEntity = {
      id,
      orderNumber,
      merchantId: orderData.merchantId,
      storeId: orderData.storeId,
      shiftId: orderData.shiftId,
      localShiftId: orderData.localShiftId,
      clientOrderId,
      offline: Boolean(orderData.offline),
      metadata: Array.isArray(orderData.metadata) ? orderData.metadata : [],
      requestPayload: orderData.requestPayload,
      customerName: orderData.customerName || 'Walk-in Customer',
      customerPhone: orderData.customerPhone || '',
      orderType: orderData.orderType || OrderType.IN_STORE_POS,
      paymentMethod: orderData.paymentMethod || PaymentMethod.CASH,
      paymentStatus: orderData.paymentStatus || PaymentStatus.PAID,
      subtotal,
      taxAmount,
      discountAmount,
      tipAmount,
      totalAmount,
      orderStatus: orderData.orderStatus || OrderStatus.CREATED,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const storeOrder = this.buildStoreOrder(id, orderData, sourcePayload);
    storeOrder.orderNumber = order.orderNumber;
    storeOrder.customerName = order.customerName;
    storeOrder.customerPhone = order.customerPhone;
    storeOrder.orderType = order.orderType;
    storeOrder.paymentMethodCode = order.paymentMethod;
    storeOrder.paymentStatus = order.paymentStatus;
    storeOrder.tipAmount = order.tipAmount;
    storeOrder.offline = order.offline;
    storeOrder.localShiftId = order.localShiftId;
    storeOrder.requestPayload = order.requestPayload;
    storeOrder.orderStatus = order.orderStatus;
    if (String(order.orderStatus).toUpperCase() === OrderStatus.CANCELLED) {
      this.ensureShiftOrderMetadata(storeOrder);
    }
    storeOrder.statusHistory = [{
      id: `HST-${Date.now()}`,
      orderId: id,
      fromStatus: 'NONE',
      toStatus: order.orderStatus,
      changedBy: 'POS System',
      reason: 'Initial Order Creation',
      createdAt: new Date(),
    }];
    if (this.isDbConnected && this.storeOrderRepo && this.dataSource) {
      let savedStoreOrder: StoreOrderEntity;
      try {
        const saved = await this.dataSource.transaction(async manager => {
          const storeOrderRepository = manager.getRepository(StoreOrderEntity);
          if (clientOrderId) {
            await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${orderData.storeId}:${clientOrderId}`]);
            const existing = await storeOrderRepository.findOne({ where: { storeId: orderData.storeId, clientOrderId } });
            if (existing) throw new ConflictException(`An order with client order ID '${clientOrderId}' already exists`);
          }
          // Lock and validate the catalog before any order or payment is saved.
          await this.recordCustomDiscountUsage(
            manager, orderData.storeId, id, order.paymentStatus, order.orderStatus,
            orderData.status, storeOrder.couponLines, storeOrder.metaData, storeOrder.lineItems, true,
          );
          if (confirmation && Math.round(Number(storeOrder.total) * 100) !== Math.round(confirmation.revisedTotal * 100)) {
            throw new DiscountLimitExceeded(confirmation.discounts);
          }
          const paymentRows = this.buildStorePosPaymentRows(id, order, orderData, sourcePayload, storeOrder);
          const persistedStoreOrder = await storeOrderRepository.save(storeOrderRepository.create(storeOrder));
          await this.recordCustomDiscountUsage(
            manager,
            orderData.storeId,
            id,
            order.paymentStatus,
            order.orderStatus,
            orderData.status,
            storeOrder.couponLines,
            storeOrder.metaData,
            storeOrder.lineItems,
          );
          await this.saveLineItems(manager, id, items, true);
          await this.saveStatusHistory(manager, storeOrder.statusHistory[0] as OrderStatusHistoryEntity);
          const rowsToInsert = await this.withoutDuplicateCardTenders(manager, id, paymentRows);
          if (rowsToInsert.length) {
            await manager.query(
              `INSERT INTO public.store_pos_payments (
                 order_id, merchant_id, store_id, local_id, client_order_id, device_id,
                 shift_id, user_id, payment_type, payment_method, payment_method_title,
                 amount, order_total, remaining, refundable_remaining, change_amount, refund_amount,
                 currency, status, entry_type, provider,
                 provider_transaction_id, payment_at, metadata
               ) VALUES ${rowsToInsert.map((_, index) => {
                 const offset = index * 24;
                 return `(${Array.from({ length: 24 }, (_value, column) => `$${offset + column + 1}`).join(', ')})`;
               }).join(', ')}
               ON CONFLICT DO NOTHING`,
              rowsToInsert.flat(),
            );
          }
          await this.collapseDuplicateCardTenders(manager, id);
          await this.saveStoreOrderMeta(manager, id, storeOrder.metaData);
          return { persistedStoreOrder };
        });
        savedStoreOrder = saved.persistedStoreOrder;
      } catch (error: unknown) {
        if (confirmation && clientOrderId && (error instanceof ConflictException
          || (error instanceof QueryFailedError && (error as any).driverError?.code === '23505'))) {
          const existing = await this.findDuplicateClientOrder(orderData.storeId, clientOrderId);
          const graph = existing && await this.confirmedDiscountDuplicate(existing.orderId, requestHash);
          if (graph) return { order: graph.order, items: graph.items, storeOrder: graph.storeOrder, duplicate: true };
        }
        if (error instanceof DiscountLimitExceeded) {
          const discounts = [...(confirmation?.discounts || [])];
          for (const discount of error.discounts) {
            if (!discounts.some((entry) => entry.group === discount.group && entry.id === discount.id)) discounts.push(discount);
          }
          const confirmationClientId = clientOrderId || randomUUID();
          const revisedPayload = JSON.parse(JSON.stringify(confirmation ? sourcePayload : originalPayload));
          delete revisedPayload.discountConfirmation;
          delete revisedPayload._discount_confirmation_request_hash;
          removeRejectedDiscounts(revisedPayload, discounts);
          const revisedData = { ...orderData, requestPayload: revisedPayload };
          await this.prepareDiscountConfirmationOrder(revisedData, revisedPayload, discounts);
          const revisedTotal = Number(revisedData.totalAmount ?? revisedPayload.total ?? 0);
          const revisedRequestHash = discountRequestHash(revisedPayload);
          const pricing = {
            currency: orderData.currency,
            original: { subtotal: order.subtotal, discount: order.discountAmount, tax: order.taxAmount, total: order.totalAmount },
            revised: { subtotal: Number(revisedData.subtotal || 0), discount: Number(revisedData.discountAmount || 0),
              tax: Number(revisedData.taxAmount || 0), total: revisedTotal },
          };
          if (order.paymentStatus === PaymentStatus.PAID || hasChargedPayment(originalPayload)) {
            throw new HttpException({ requiresConfirmation: false, code: 'PAYMENT_ADJUSTMENT_REQUIRED',
              rejectedDiscounts: discounts, pricing, message: 'A charged payment requires adjustment or refund before repricing.' }, 409);
          }
          throw new HttpException({ requiresConfirmation: true, code: 'DISCOUNT_LIMIT_EXCEEDED',
            rejectedDiscount: discounts[0], rejectedDiscounts: discounts, pricing, clientOrderId: confirmationClientId,
            revisedOrder: revisedPayload,
            confirmationReference: createDiscountConfirmation({ storeId: String(orderData.storeId),
              clientOrderId: confirmationClientId, requestHash: revisedRequestHash, discounts, revisedTotal }),
          }, 409);
        }
        if (error instanceof QueryFailedError && (error as any).driverError?.code === '22P02') {
          throw new BadRequestException(
            'Invalid UUID identifier. Send shift_id as the UUID value returned by pos_shifts.',
          );
        }
        if (error instanceof QueryFailedError && (error as any).driverError?.code === '23505' && clientOrderId) {
          throw new ConflictException(`An order with client order ID '${clientOrderId}' already exists`);
        }
        throw error;
      }
      const savedOrder = this.projectOrder(savedStoreOrder);
      await this.cacheOrder(savedOrder);
      await this.notifyLoyaltyCompleted({
        merchantId: savedStoreOrder.merchantId,
        storeId: savedStoreOrder.storeId,
        orderId: savedStoreOrder.orderId,
      }, savedStoreOrder.status, savedStoreOrder.orderStatus, savedStoreOrder.paymentStatus);
      console.log(`🛍️ [Order Created] Order ${savedOrder.orderNumber} ($${savedOrder.totalAmount}) created for Store ${savedOrder.storeId}`);
      return { order: savedOrder, items, storeOrder: savedStoreOrder, duplicate: false };
    } else {
      this.inMemoryOrders.unshift(order);
      this.inMemoryItems.push(...items);
      this.inMemoryHistory.push({
        id: `HST-${Date.now()}`,
        orderId: id,
        fromStatus: 'NONE',
        toStatus: order.orderStatus,
        changedBy: 'POS System',
        reason: 'Initial Order Creation',
        createdAt: new Date(),
      });
      await this.cacheOrder(order);
      console.log(`🛍️ [Order Created (InMemory)] Order ${order.orderNumber} ($${order.totalAmount}) created for Store ${order.storeId}`);
      return { order, items, storeOrder, duplicate: false };
    }
  }

  async findStoreOrderByClientOrderId(storeId: string, clientOrderId: string): Promise<StoreOrderEntity | null> {
    if (!this.isDbConnected || !this.storeOrderRepo || !clientOrderId) return null;
    return this.storeOrderRepo.findOne({ where: { storeId, clientOrderId } });
  }

  private async confirmedDiscountDuplicate(orderId: string, requestHash: string) {
    const graph = await this.getOrderById(orderId);
    return graph?.order.requestPayload?._discount_confirmation_request_hash === requestHash ? graph : null;
  }

  private async prepareDiscountConfirmationOrder(orderData: any, payload: Record<string, any>, discounts: RejectedDiscount[]): Promise<void> {
    const useItems = !Array.isArray(payload.line_items);
    if (useItems) {
      if (!Array.isArray(payload.items) || !payload.items.length) {
        throw new BadRequestException('Order items are required to recalculate discount pricing');
      }
      const remainingCodes = (Array.isArray(payload.meta_data) ? payload.meta_data : []).filter((entry: any) =>
        ['_pinaka_discount_code', 'pinaka_discount_code', 'discount_code', '_discount_code'].includes(String(entry?.key || '').toLowerCase()));
      if (remainingCodes.length) throw new BadRequestException('Itemized coupon amounts are required to recalculate multiple discounts');
      payload.line_items = payload.items.map((item: any) => {
        const quantity = Number(item.quantity || 1);
        const price = Number(item.unitPrice || 0);
        return { product_id: item.productId, name: item.productName || item.name, quantity, price,
          subtotal: price * quantity, total: item.totalPrice ?? price * quantity,
          meta_data: Array.isArray(item.modifiers) ? item.modifiers : [],
          ...(Array.isArray(item.taxes) ? { taxes: item.taxes } : {}), tax_status: item.tax_status, tax_class: item.tax_class };
      });
    }
    try {
      removeRejectedDiscounts(payload, discounts);
      await this.repriceDiscountConfirmation(orderData.storeId, payload);
      await this.enrichWooCommerceCreateOrder(orderData, payload);
      if (useItems) {
        payload.items = payload.items.map((item: any, index: number) => ({ ...item,
          unitPrice: orderData.items[index].unitPrice, totalPrice: orderData.items[index].totalPrice,
          modifiers: orderData.items[index].modifiers }));
        payload.subtotal = orderData.subtotal;
        payload.taxAmount = orderData.taxAmount;
        payload.discountAmount = orderData.discountAmount;
        payload.total = orderData.totalAmount;
        if (Array.isArray(payload.meta_data)) orderData.metadata = payload.meta_data;
      }
    } finally {
      if (useItems) delete payload.line_items;
    }
  }

  private async repriceDiscountConfirmation(storeId: string, payload: Record<string, any>): Promise<void> {
    const lines = Array.isArray(payload.line_items) ? payload.line_items : [];
    const ids = [...new Set<string>(lines.map((line: any) => String(line?.product_id || '').trim()).filter(Boolean))];
    if (!ids.length || !this.dataSource) return;
    const products: Array<{ id: string; product: Record<string, any> }> = await this.dataSource.query(
      `SELECT id::text AS id, payload AS product FROM public.store_product_items
        WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false AND id::text=ANY($2::text[])`,
      [storeId, ids],
    );
    const catalog = new Map(products.map((row) => [row.id, row.product]));
    for (const line of lines) {
      const product = catalog.get(String(line?.product_id || '').trim());
      if (!product) {
        if (line.product_id && String(line.type || '').toLowerCase() !== 'custom') {
          throw new BadRequestException('A product in the discount confirmation is no longer available');
        }
        continue;
      }
      const variation = line.variation_id && Array.isArray(product.variations)
        ? product.variations.find((entry: any) => String(entry.id) === String(line.variation_id)) : undefined;
      if (line.variation_id && !variation) throw new BadRequestException('A product variation is no longer available');
      const price = Number(variation?.price ?? product.price ?? product.sale_price ?? product.regular_price);
      const quantity = Number(line.quantity || 1);
      if (!Number.isFinite(price) || price < 0 || !Number.isFinite(quantity) || quantity <= 0) {
        throw new BadRequestException('Invalid catalog price or quantity for discount confirmation');
      }
      line.price = price.toFixed(2);
      line.unit_price = line.price;
      line.subtotal = (price * quantity).toFixed(2);
      line.total = line.subtotal;
    }
  }

  async saveOrderOutPayload(orderId: string, payload: Record<string, unknown>, keepExisting = false): Promise<void> {
    if (!this.isDbConnected || !this.dataSource) {
      throw new ServiceUnavailableException('Order database is unavailable; the OrderOut payload was not saved');
    }
    await this.dataSource.query(
      `UPDATE public.store_orders
          SET orderout_order_payload = ${keepExisting ? 'COALESCE(orderout_order_payload, $2::jsonb)' : '$2::jsonb'}
        WHERE order_id = $1::uuid`,
      [orderId, JSON.stringify(payload)],
    );
  }

  private async findDuplicateClientOrder(
    storeId: string,
    clientOrderId: string,
  ): Promise<{ orderId: string } | undefined> {
    const existing = this.isDbConnected && this.storeOrderRepo
      ? await this.storeOrderRepo.findOne({ where: { storeId, clientOrderId } })
      : this.inMemoryOrders.find(order => order.storeId === storeId && order.clientOrderId === clientOrderId);
    if (!existing) return undefined;
    return { orderId: 'orderId' in existing ? existing.orderId : existing.id };
  }

  private async cancelDuplicateIfRequested(orderId: string, orderData: any, sourcePayload: any) {
    const incomingStatus = String(orderData.orderStatus || orderData.status || sourcePayload?.status || '')
      .trim().replace(/-/g, '_').toUpperCase();
    if (incomingStatus !== OrderStatus.CANCELLED) return null;
    const updated = await this.updateOrderStatus(
      orderId,
      OrderStatus.CANCELLED,
      String(orderData.placedBy || 'POS System'),
      'Duplicate POS sync requested cancellation',
    );
    const graph = updated ? await this.getOrderById(updated.id) : null;
    if (!graph) throw new ServiceUnavailableException('The existing order could not be cancelled');
    return graph;
  }

  private buildStoreOrder(orderId: string, orderData: any, sourcePayload: any): StoreOrderEntity {
    const metadata = Array.isArray(sourcePayload?.meta_data)
      ? sourcePayload.meta_data
      : (Array.isArray(orderData.metadata) ? orderData.metadata : []);
    const posPayments = metadata.find((entry: any) => entry?.key === '_pos_payments')?.value;
    const metaText = (...keys: string[]) => {
      const value = metadata.find((entry: any) => keys.includes(String(entry?.key || '')))?.value;
      if (value === undefined || value === null || value === '') return undefined;
      return String(value);
    };
    const lineItems = Array.isArray(sourcePayload?.line_items)
      ? sourcePayload.line_items
      : (orderData.items || []).map((item: any) => ({
          product_id: item.productId,
          name: item.productName,
          quantity: item.quantity,
          subtotal: item.totalPrice,
          total: item.totalPrice,
          meta_data: item.modifiers || [],
        }));
    const feeLines = Array.isArray(sourcePayload?.fee_lines) ? sourcePayload.fee_lines : [];
    const couponLines = Array.isArray(sourcePayload?.coupon_lines) ? sourcePayload.coupon_lines : [];
    const taxTotal = Number(sourcePayload?.total_tax ?? orderData.taxAmount ?? 0);
    const total = Number(sourcePayload?.total ?? orderData.totalAmount ?? sumLineTotals(lineItems));
    const shippingTotal = Number(sourcePayload?.shipping_total ?? sourcePayload?.shippingTotal ?? 0);
    const tipAmount = Number(orderData.tipAmount || 0);
    const calculationFees = feeLinesForCalculation(lineItems, feeLines, 2, couponLines);
    const discountTotal = orderData.saleCalculated
      ? Number(orderData.discountAmount || 0)
      : calculateDiscountTotal(lineItems, couponLines, feeLines);
    const payLaterUserId = metaText('_pay_later_user_id', '_Pay_later_user_id');
    const payLaterValue = metadata.find((entry: any) => entry?.key === '_pay_later')?.value;
    return {
      id: randomUUID(),
      orderId,
      merchantId: orderData.merchantId,
      storeId: orderData.storeId,
      orderNumber: '',
      customerName: orderData.customerName || 'Walk-in Customer',
      customerPhone: orderData.customerPhone || undefined,
      orderType: orderData.orderType || 'IN_STORE_POS',
      paymentMethodCode: orderData.paymentMethod,
      paymentStatus: orderData.paymentStatus || 'PAID',
      tipAmount,
      offline: Boolean(orderData.offline),
      localShiftId: orderData.localShiftId,
      requestPayload: orderData.requestPayload,
      orderStatus: orderData.orderStatus || 'CREATED',
      statusHistory: [],
      clientOrderId: metaText('_pos_client_order_id') || orderData.clientOrderId || undefined,
      deviceId: orderData.deviceId || metaText('pos_device_id', '_pos_device_id', 'device_id'),
      placedBy: metaText('pos_placed_by'),
      shiftId: metaText('shift_id') || orderData.shiftId || undefined,
      currency: String(orderData.currency || 'USD').toUpperCase(),
      timezone: String(orderData.timezone || 'UTC'),
      paymentMethod: sourcePayload?.payment_method || undefined,
      paymentMethodTitle: sourcePayload?.payment_method_title || undefined,
      setPaid: Boolean(sourcePayload?.set_paid),
      status: String(sourcePayload?.status || orderData.orderStatus || 'processing').toLowerCase(),
      payLater: payLaterValue === true || payLaterValue === 1
        || ['true', '1'].includes(String(payLaterValue ?? '').trim().toLowerCase()),
      payLaterUserId,
      subtotal: sumLineSubtotals(lineItems),
      discountTotal,
      feeTotal: effectiveFeeTotal(orderData.saleCalculated ? feeLines : calculationFees),
      taxTotal,
      total,
      grandTotal: listOrderTotal({
        total,
        tax: taxTotal,
        taxLines: Array.isArray(sourcePayload?.tax_lines) ? sourcePayload.tax_lines : [],
        couponDiscount: sumCouponDiscounts(couponLines),
        lineItems,
        feeLines: calculationFees,
        shippingTotal,
        tip: tipAmount,
      }),
      lineItems,
      feeLines,
      couponLines,
      taxLines: Array.isArray(sourcePayload?.tax_lines) ? sourcePayload.tax_lines : [],
      payments: Array.isArray(sourcePayload?.payments)
        ? sourcePayload.payments
        : Array.isArray(orderData.payments) ? orderData.payments
          : Array.isArray(posPayments) ? posPayments : [],
      metaData: metadata,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  async recordPaidDiscountUsage(orderId: string): Promise<void> {
    if (!this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    await this.dataSource.transaction(async manager => {
      const order = await manager.getRepository(StoreOrderEntity).findOne({
        where: { orderId }, lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException('Order not found');
      await this.recordCustomDiscountUsage(manager, order.storeId, order.orderId,
        PaymentStatus.PAID, order.orderStatus as OrderStatus, order.status,
        order.couponLines, order.metaData, order.lineItems);
    });
  }

  private async recordCustomDiscountUsage(
    manager: EntityManager,
    storeId: string,
    orderId: string,
    paymentStatus: PaymentStatus,
    orderStatus: OrderStatus,
    sourceOrderStatus: unknown,
    couponLines: unknown,
    metadata: unknown,
    lineItems: unknown,
    validateOnly = false,
  ): Promise<void> {
    const normalizedPaymentStatus = String(paymentStatus).trim().toUpperCase();
    const normalizedOrderStatus = String(orderStatus).trim().toUpperCase();
    const normalizedSourceStatus = String(sourceOrderStatus ?? '').trim().toLowerCase();
    const eligible = (validateOnly || normalizedPaymentStatus === PaymentStatus.PAID)
      && !['CANCELLED', 'CANCELED', 'REFUNDED', 'FAILED'].includes(normalizedOrderStatus)
      && !['cancelled', 'canceled', 'refunded', 'failed'].includes(normalizedSourceStatus);
    const couponCodes = eligible && Array.isArray(couponLines)
      ? couponLines.map((line: any) => String(line?.code ?? '').trim().toLowerCase())
      : [];
    const metadataCodes = eligible && Array.isArray(metadata)
      ? metadata
        .filter((entry: any) => ['_pinaka_discount_code', 'pinaka_discount_code', 'discount_code', '_discount_code']
          .includes(String(entry?.key ?? '').trim().toLowerCase()))
        .map((entry: any) => String(entry?.value ?? '').trim().toLowerCase())
      : [];
    const metaEntries = (line: any) => {
      const raw = line?.meta_data ?? line?.metaData ?? line?.modifiers;
      return Array.isArray(raw) ? raw : [];
    };
    const metaValue = (entries: any[], keys: string[]) => entries.find((entry: any) =>
      keys.includes(String(entry?.key ?? '').trim().toLowerCase()))?.value;
    const ruleApplications: Array<{ id: string; count: number }> = [];
    const productApplications: Array<{ group: string; productId: string; count: number; amount: number; ruleId: string }> = [];
    if (eligible && Array.isArray(lineItems)) {
      for (const line of lineItems as any[]) {
        const entries = metaEntries(line);
        const explicitCount = Number(metaValue(entries, [
          '_pos_discount_application_count', 'pos_discount_application_count',
          'discount_application_count', 'application_count',
        ]));
        const count = Number.isFinite(explicitCount) && explicitCount > 0 ? Math.floor(explicitCount) : 1;
        const ruleId = String(metaValue(entries, [
          '_pos_discount_rule_id', 'pos_discount_rule_id', 'discount_rule_id',
        ]) ?? '').trim().toLowerCase();
        if (ruleId) ruleApplications.push({ id: ruleId, count });
        const discountType = String(metaValue(entries, [
          '_pos_discount_type', 'pos_discount_type',
        ]) ?? '').trim().toLowerCase();
        const autoAmount = Number(metaValue(entries, ['_pos_auto_discount', 'pos_auto_discount']));
        const group = discountType === 'mixmatch' || discountType === 'mix_match' ? 'mix_match'
          : discountType === 'multipack' ? 'multipack'
            : discountType === 'auto' || discountType === 'auto discount'
              || (Number.isFinite(autoAmount) && autoAmount > 0) ? 'auto'
              : '';
        if (group !== 'auto' || !(Number.isFinite(autoAmount) && autoAmount > 0)) continue;
        const productId = String(line?.product_id ?? line?.productId ?? '').trim();
        if (!productId) continue;
        productApplications.push({ group, productId, count, amount: autoAmount, ruleId });
      }
    }
    const codes = (couponCodes.length ? couponCodes : metadataCodes).filter(Boolean);
    const rejected: RejectedDiscount[] = [];
    if (validateOnly && codes.length) {
      const coupons: Array<{ coupon: Record<string, any> }> = await manager.query(
        `SELECT to_jsonb(coupon) AS coupon FROM public.store_coupons AS coupon
          WHERE coupon.store_id = $1::uuid AND lower(coupon.code) = ANY($2::text[])
            AND coupon.deleted_at IS NULL ORDER BY coupon.id FOR UPDATE`,
        [storeId, [...new Set(codes)]],
      );
      for (const { coupon } of coupons) {
        const count = Math.max(Number(coupon.usage_count || 0), 0);
        const limit = Number(coupon.usage_limit);
        const used = Array.isArray(coupon.coupon_metadata?.usage_order_ids)
          && coupon.coupon_metadata.usage_order_ids.includes(orderId);
        if (!used && Number.isFinite(limit) && limit > 0 && count + 1 > limit) {
          rejected.push({ group: 'coupon', id: String(coupon.id || coupon.code),
            code: String(coupon.code || '').trim().toLowerCase(), applications: 1, usageCount: count, usageLimit: limit });
        }
      }
    }
    // Store coupons are consumed by completed paid orders. Keep order IDs in
    // coupon metadata so order retries do not increment usage twice.
    if (codes.length && !validateOnly) {
      await manager.query(
        `UPDATE public.store_coupons AS coupon
            SET usage_count = COALESCE(coupon.usage_count, 0) + 1,
                coupon_metadata = jsonb_set(
                  COALESCE(coupon.coupon_metadata, '{}'::jsonb),
                  '{usage_order_ids}',
                  COALESCE(coupon.coupon_metadata->'usage_order_ids', '[]'::jsonb) || to_jsonb(ARRAY[$3::text]),
                  true
                ),
                updated_at = now()
          WHERE coupon.store_id = $1::uuid
            AND lower(coupon.code) = ANY($2::text[])
            AND coupon.deleted_at IS NULL
            AND NOT (COALESCE(coupon.coupon_metadata->'usage_order_ids', '[]'::jsonb) @> to_jsonb(ARRAY[$3::text]))`,
        [storeId, [...new Set(codes)], orderId],
      ).catch((error: unknown) => {
        const code = error && typeof error === 'object' ? (error as any).driverError?.code : undefined;
        if (code !== '42P01' && code !== '42703') throw error;
      });
    }
    const rows = await manager.query(
      `SELECT payload FROM public.store_discounts
        WHERE store_id=$1::uuid AND COALESCE(is_deleted,false)=false FOR UPDATE`,
      [storeId],
    ).catch((error: unknown) => {
      const code = error && typeof error === 'object' ? (error as any).driverError?.code : undefined;
      if (code === '42P01' || code === '42703') return [];
      throw error;
    });
    const payload = rows[0]?.payload;
    if (!payload) {
      if (rejected.length) throw new DiscountLimitExceeded(rejected);
      if (validateOnly && ruleApplications.length) {
        throw new BadRequestException({ code: 'DISCOUNT_RULE_NOT_FOUND', message: 'A discount rule was not found for this store.' });
      }
      return;
    }
    const ruleMatchesRecord = (ruleId: string, record: any, group: string) => {
      const recordIds = [record.id, record.pchId, record.wordpressId]
        .filter((value: unknown) => value !== undefined && value !== null)
        .map((value: unknown) => String(value).trim().toLowerCase());
      const rulePrefix = group === 'auto' ? 'auto_' : group === 'mix_match' ? 'mm_' : 'mp_';
      if (!ruleId.startsWith(rulePrefix)) return false;
      const suffix = ruleId.slice(rulePrefix.length);
      return recordIds.some(recordId => recordId === suffix || recordId === ruleId || recordId.endsWith(`:${suffix}`));
    };
    const matchedRuleIds = new Set<string>();
    for (const group of ['auto', 'mix_match', 'multipack']) {
      for (const record of Array.isArray(payload[group]) ? payload[group] : []) {
        for (const application of ruleApplications) {
          if (ruleMatchesRecord(application.id, record, group)) matchedRuleIds.add(application.id);
        }
      }
    }
    if (validateOnly && ruleApplications.some(({ id }) => !matchedRuleIds.has(id))) {
      throw new BadRequestException({ code: 'DISCOUNT_RULE_NOT_FOUND', message: 'A discount rule was not found for this store.' });
    }
    const productUsage = new Map<string, number>();
    const sameAmount = (left: unknown, right: number) => {
      const value = Number(left);
      return Number.isFinite(value) && Math.abs(value - right) < 0.001;
    };
    for (const application of productApplications) {
      if (application.ruleId && matchedRuleIds.has(application.ruleId)) continue;
      const records = Array.isArray(payload[application.group]) ? payload[application.group] : [];
      const candidates = records.filter((record: any) => [record?.product_id, record?.main_product_id]
        .some((value: unknown) => value !== undefined && value !== null && String(value).trim() === application.productId));
      const amountMatches = candidates.filter((record: any) =>
        sameAmount(record?.coupon_amount ?? record?.amount ?? record?.discount, application.amount));
      const chosen = (amountMatches.length ? amountMatches : candidates)[0];
      if (!chosen) continue;
      const key = `${application.group}:${String(chosen.id ?? chosen.wordpressId ?? chosen.pchId ?? '')}`;
      productUsage.set(key, (productUsage.get(key) || 0) + application.count);
    }
    let changed = false;
    for (const group of ['auto', 'mix_match', 'multipack']) {
      const records = Array.isArray(payload[group]) ? payload[group] : [];
      for (const record of records) {
        const code = String(record.code ?? record.discount_code ?? record.name ?? '').trim().toLowerCase();
        const matchingRuleApplications = ruleApplications
          .filter(({ id }) => ruleMatchesRecord(id, record, group))
          .reduce((sum, application) => sum + application.count, 0);
        // The POS rule marker is the per-application signal. Coupon codes are a
        // fallback for coupon-based applications; don't count both representations
        // of the same application when an order contains both. If rule markers
        // are present, never let a same-named catalog record in another type
        // consume the coupon fallback.
        const productCount = productUsage.get(`${group}:${String(record.id ?? record.wordpressId ?? record.pchId ?? '')}`) || 0;
        const applications = eligible
          ? matchingRuleApplications || productCount || (!ruleApplications.length && !productApplications.length && code
            ? codes.filter(appliedCode => appliedCode === code).length
            : 0)
          : 0;
        const usedOrderIds: string[] = Array.isArray(record.pch_used_order_ids)
          ? record.pch_used_order_ids.map((value: unknown) => String(value))
          : [];
        const byOrder = record.pch_used_applications_by_order
          && typeof record.pch_used_applications_by_order === 'object'
          ? record.pch_used_applications_by_order as Record<string, number>
          : {};
        const hadOrder = Object.prototype.hasOwnProperty.call(byOrder, orderId);
        // Backfill old snapshots conservatively: the old implementation counted
        // each previously seen order once, so treat that as one prior application.
        const previousApplications = hadOrder
          ? Math.max(Number(byOrder[orderId]) || 0, 0)
          : usedOrderIds.includes(orderId) ? 1 : 0;
        if (applications === 0 && !usedOrderIds.includes(orderId) && !hadOrder) continue;
        if (applications === previousApplications) continue;
        const usageCount = Math.max(Number(record.usage_count ?? record.usageCount ?? 0), 0);
        const usageLimitValue = record.usage_limit ?? record.usageLimit;
        const usageLimit = usageLimitValue === null || usageLimitValue === undefined || usageLimitValue === ''
          ? null
          : Number(usageLimitValue);
        const nextUsage = Math.max(usageCount + applications - previousApplications, 0);
        if (applications > previousApplications
          && usageLimit !== null && Number.isFinite(usageLimit) && usageLimit > 0 && nextUsage > usageLimit) {
          if (validateOnly) {
            rejected.push({ group, id: String(record.id ?? record.wordpressId ?? record.pchId ?? ''), code,
              productId: String(record.product_id ?? record.main_product_id ?? '') || undefined,
              ruleIds: ruleApplications.filter(({ id }) => ruleMatchesRecord(id, record, group)).map(({ id }) => id),
              applications, usageCount, usageLimit });
            continue;
          }
          throw new BadRequestException(`Discount '${code || record.code || record.id}' has reached its usage limit`);
        }
        if (validateOnly) continue;
        if (applications > 0 && !usedOrderIds.includes(orderId)) usedOrderIds.push(orderId);
        if (applications > 0) byOrder[orderId] = applications;
        else delete byOrder[orderId];
        record.pch_used_order_ids = usedOrderIds.filter(id => id !== orderId || applications > 0);
        record.pch_used_applications_by_order = byOrder;
        record.usage_count = nextUsage;
        record.usageCount = nextUsage;
        record.pch_usage_sync_pending = true;
        changed = true;
      }
    }
    if (rejected.length) throw new DiscountLimitExceeded(rejected);
    if (changed) {
      await manager.query(
        `UPDATE public.store_discounts SET payload=$2::jsonb, updated_at=now()
          WHERE store_id=$1::uuid`,
        [storeId, JSON.stringify(payload)],
      );
    }
  }

  /**
   * create-payment and the order snapshot both store the same card tender.
   * The snapshot row is titled POS-CARD and has no gateway payload. Skip it
   * when that amount was already charged.
   */
  private async withoutDuplicateCardTenders(
    manager: EntityManager,
    orderId: string,
    paymentRows: any[][],
  ): Promise<any[][]> {
    const gatewayRows = paymentRows.filter((row) => paymentTenderFamily(row[9]));
    if (!gatewayRows.length) return paymentRows;
    const existing = await manager.query(
      `SELECT amount::text AS amount, payment_method, provider_transaction_id, payment_gateway_response
         FROM public.store_pos_payments
        WHERE order_id = $1::uuid
          AND entry_type = 'payment'
          AND deleted_at IS NULL
          AND is_void = false`,
      [orderId],
    );
    const taken = existing
      .map((row: { payment_method?: string; amount: string }) => ({
        family: paymentTenderFamily(row.payment_method),
        amount: Number(row.amount),
      }))
      .filter((row: { family: 'card' | 'ebt' | null }) => row.family);
    if (!taken.length) return paymentRows;
    return paymentRows.filter((row) => {
      const family = paymentTenderFamily(row[9]);
      if (!family) return true;
      const amount = Number(row[11]);
      const match = taken.findIndex((saved: { family: 'card' | 'ebt' | null; amount: number }) =>
        saved.family === family && Math.abs(saved.amount - amount) < 0.001);
      if (match < 0) return true;
      taken.splice(match, 1);
      return false;
    });
  }

  private async gatewayCardSnapshots(manager: EntityManager, orderId: string): Promise<Array<Record<string, unknown>>> {
    return manager.query(
      `SELECT amount::text AS amount, payment_method, provider, provider_transaction_id, payment_gateway_response, metadata
         FROM public.store_pos_payments
        WHERE order_id = $1::uuid
          AND entry_type = 'payment'
          AND deleted_at IS NULL
          AND is_void = false
          AND lower(replace(replace(payment_method, '_', '-'), ' ', '-')) IN ('card', 'pos-card', 'credit', 'debit', 'credit-card', 'debit-card', 'ebt', 'pos-ebt', 'ebt-card')
          AND (
            payment_gateway_response IS NOT NULL
            OR NULLIF(btrim(provider_transaction_id), '') IS NOT NULL
          )`,
      [orderId],
    );
  }

  private async restoreGatewayCardSnapshots(
    manager: EntityManager,
    orderId: string,
    snapshots: Array<Record<string, unknown>>,
  ): Promise<void> {
    for (const saved of snapshots) {
      const response = saved.payment_gateway_response == null
        ? null
        : JSON.stringify(saved.payment_gateway_response);
      await manager.query(
        `UPDATE public.store_pos_payments AS payment
            SET provider = COALESCE(payment.provider, $3),
                provider_transaction_id = COALESCE(NULLIF(btrim(payment.provider_transaction_id), ''), $4),
                payment_gateway_response = COALESCE(payment.payment_gateway_response, $5::jsonb),
                metadata = COALESCE(payment.metadata, '{}'::jsonb) || COALESCE($6::jsonb, '{}'::jsonb),
                updated_at = now()
          WHERE payment.id = (
            SELECT id
              FROM public.store_pos_payments
             WHERE order_id = $1::uuid
               AND entry_type = 'payment'
               AND deleted_at IS NULL
               AND amount = $2::numeric
               AND (
                 ($7 = 'ebt' AND lower(replace(replace(payment_method, '_', '-'), ' ', '-')) IN ('ebt', 'pos-ebt', 'ebt-card'))
                 OR ($7 = 'card' AND lower(replace(replace(payment_method, '_', '-'), ' ', '-')) IN ('card', 'pos-card', 'credit', 'debit', 'credit-card', 'debit-card'))
               )
             ORDER BY payment_gateway_response NULLS LAST, created_at
             LIMIT 1
          )`,
        [
          orderId,
          saved.amount,
          saved.provider ?? null,
          saved.provider_transaction_id ?? null,
          response,
          JSON.stringify(saved.metadata && typeof saved.metadata === 'object' ? saved.metadata : {}),
          paymentTenderFamily(saved.payment_method) ?? 'card',
        ],
      );
    }
  }

  private async collapseDuplicateCardTenders(manager: EntityManager, orderId: string): Promise<void> {
    await manager.query(
      `UPDATE public.store_pos_payments AS extra
          SET deleted_at = now(),
              updated_at = now(),
              status = 'cancelled',
              metadata = COALESCE(extra.metadata, '{}'::jsonb)
                || jsonb_build_object('duplicate_card_tender', true)
        WHERE extra.order_id = $1::uuid
          AND extra.entry_type = 'payment'
          AND extra.deleted_at IS NULL
          AND extra.is_void = false
          AND (
            (
              lower(replace(replace(extra.payment_method, '_', '-'), ' ', '-')) IN ('card', 'pos-card', 'credit', 'debit', 'credit-card', 'debit-card')
              AND EXISTS (
                SELECT 1
                  FROM public.store_pos_payments AS charged
                 WHERE charged.order_id = extra.order_id
                   AND charged.id <> extra.id
                   AND charged.deleted_at IS NULL
                   AND charged.entry_type = 'payment'
                   AND charged.is_void = false
                   AND charged.amount = extra.amount
                   AND lower(replace(replace(charged.payment_method, '_', '-'), ' ', '-')) IN ('card', 'pos-card', 'credit', 'debit', 'credit-card', 'debit-card')
                   AND (
                     charged.payment_gateway_response IS NOT NULL
                     OR NULLIF(btrim(charged.provider_transaction_id), '') IS NOT NULL
                   )
              )
            )
            OR (
              lower(replace(replace(extra.payment_method, '_', '-'), ' ', '-')) IN ('ebt', 'pos-ebt', 'ebt-card')
              AND EXISTS (
                SELECT 1
                  FROM public.store_pos_payments AS charged
                 WHERE charged.order_id = extra.order_id
                   AND charged.id <> extra.id
                   AND charged.deleted_at IS NULL
                   AND charged.entry_type = 'payment'
                   AND charged.is_void = false
                   AND charged.amount = extra.amount
                   AND lower(replace(replace(charged.payment_method, '_', '-'), ' ', '-')) IN ('ebt', 'pos-ebt', 'ebt-card')
                   AND (
                     charged.payment_gateway_response IS NOT NULL
                     OR NULLIF(btrim(charged.provider_transaction_id), '') IS NOT NULL
                   )
              )
            )
          )
          AND extra.payment_gateway_response IS NULL
          AND NULLIF(btrim(extra.provider_transaction_id), '') IS NULL`,
      [orderId],
    );
  }

  private buildStorePosPaymentRows(
    orderId: string,
    order: OrderEntity,
    orderData: any,
    sourcePayload: any,
    storeOrder: StoreOrderEntity,
  ): any[][] {
    const submittedPayments = Array.isArray(sourcePayload?.payments)
      ? sourcePayload.payments
      : Array.isArray(orderData?.payments) ? orderData.payments
        : (() => {
            const metadata = Array.isArray(sourcePayload?.meta_data)
              ? sourcePayload.meta_data
              : Array.isArray(orderData?.metadata) ? orderData.metadata : [];
            const value = metadata.find((entry: any) => entry?.key === '_pos_payments')?.value;
            return Array.isArray(value) ? value : [];
          })();
    const payments = submittedPayments.length
      ? submittedPayments
      : storeOrder.payLater
        ? []
        : [{
          method: sourcePayload?.payment_method || orderData?.paymentMethod || order.paymentMethod,
          method_title: sourcePayload?.payment_method_title || orderData?.paymentMethodTitle,
          amount: sourcePayload?.amount_paid ?? sourcePayload?.total ?? orderData?.totalAmount ?? order.totalAmount,
          status: sourcePayload?.set_paid === false ? 'pending' : 'completed',
          transaction_id: sourcePayload?.transaction_id ?? sourcePayload?.transactionId,
          provider: sourcePayload?.provider,
        }];

    const rawOrderTotal = Number(order.totalAmount || 0);
    const metadataEntries = Array.isArray(sourcePayload?.meta_data)
      ? sourcePayload.meta_data
      : Array.isArray(orderData?.metadata) ? orderData.metadata : [];
    const cashPaid = metadataEntries.find((entry: any) => entry?.key === 'pos_cash_paid' || entry?.key === '_pos_cash_paid')?.value;
    const change = cashChangeReturned({
      orderTotal: rawOrderTotal,
      cashPaid,
      payments: payments.map((payment: any) => ({
        method: payment?.payment_method ?? payment?.paymentMethod ?? payment?.method ?? sourcePayload?.payment_method ?? order.paymentMethod,
        amount: payment?.amount ?? payment?.total ?? payment?.value,
        status: payment?.status ?? (orderData?.paymentStatus === PaymentStatus.PENDING ? 'pending' : 'completed'),
      })),
    });
    this.upsertOrderMeta(storeOrder, [
      { key: 'pos_change_returned', value: change.change.toFixed(2) },
      { key: 'pos_cash_received', value: change.cashReceived.toFixed(2) },
    ]);
    order.metadata = storeOrder.metaData as OrderEntity['metadata'];
    let lastCashIndex = -1;
    payments.forEach((payment: any, index: number) => {
      const tender = payment?.payment_method ?? payment?.paymentMethod ?? payment?.method
        ?? sourcePayload?.payment_method ?? order.paymentMethod;
      if (isCashTender(tender)) lastCashIndex = index;
    });
    // Payout lines represent cash leaving the register, not a customer payment.
    // The order may therefore have a negative total, while the payment ledger
    // only stores non-negative captured/refundable amounts.
    const orderTotal = Number.isFinite(rawOrderTotal) ? Math.max(0, rawOrderTotal) : 0;
    const normalizedAmounts = payments.map((payment: any) => Number(
      payment?.amount ?? payment?.total ?? payment?.value ?? 0,
    ));
    const totalTendered = normalizedAmounts.reduce((sum: number, amount: number, index: number) => {
      const status = String(payments[index]?.status ?? 'completed').trim().toLowerCase();
      if (status && !['completed', 'pending'].includes(status)) return sum;
      return sum + (Number.isFinite(amount) ? Math.max(0, amount) : 0);
    }, 0);
    const orderStates = [sourcePayload?.status, order.orderStatus, storeOrder.status, orderData?.paymentStatus]
      .map((value) => String(value || '').trim().toLowerCase());
    const orderIsClosed = orderStates.some((status) =>
      ['completed', 'cancelled', 'canceled', 'refunded'].includes(status),
    );
    return payments.map((payment: any, index: number) => {
      const amount = normalizedAmounts[index];
      // A payout may be represented as a negative tender alongside a positive
      // EBT tender. It is cash leaving the drawer, not a captured customer
      // payment, so it must not create a negative payment-ledger balance.
      const capturedAmount = Number.isFinite(amount) ? Math.max(0, amount) : 0;
      const method = String(payment?.payment_method ?? payment?.paymentMethod ?? payment?.method ??
        sourcePayload?.payment_method ?? order.paymentMethod ?? 'cash').trim().toLowerCase();
      const paymentAtValue = payment?.payment_at ?? payment?.paymentAt ?? payment?.created_at ?? payment?.createdAt;
      const paymentAtText = String(paymentAtValue || '').trim();
      const parsedPaymentAt = paymentAtText && !Number.isNaN(Date.parse(paymentAtText))
        ? new Date(paymentAtText)
        : order.createdAt;
      // A timestamp without Z/offset is a client wall-clock value. Containers
      // parse it as UTC, which previously put payments hours into the future.
      // Preserve explicitly zoned and historical timestamps; for an unzoned
      // future value, the server capture time is the reliable instant.
      const hasExplicitOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(paymentAtText);
      const paymentAt = !hasExplicitOffset && parsedPaymentAt.getTime() > order.createdAt.getTime() + 5 * 60_000
        ? order.createdAt
        : parsedPaymentAt;
      const suppliedLocalId = payment?.local_id ?? payment?.localId ?? payment?.payment_id
        ?? payment?.paymentId ?? payment?.id;
      const localId = suppliedLocalId ?? `generated:${index + 1}`;
      const deviceId = payment?.device_id ?? payment?.deviceId ?? orderData?.device_id ?? orderData?.deviceId
        ?? storeOrder.deviceId ?? null;
      const sourceRemaining = payment?.remaining ?? payment?.balance_amount ?? payment?.balanceAmount;
      const parsedRemaining = Number(sourceRemaining);
      const remaining = orderIsClosed
        ? 0
        : sourceRemaining !== undefined && sourceRemaining !== null && Number.isFinite(parsedRemaining)
          ? Math.max(0, parsedRemaining)
          : Math.max(0, orderTotal - totalTendered);
      const refundableRemaining = capturedAmount;
      const changeAmount = index === lastCashIndex ? change.change : 0;
      const rawPayload = payment && typeof payment === 'object' ? payment : { value: payment };
      const metadata = {
        ...(payment?.metadata && typeof payment.metadata === 'object' ? payment.metadata : {}),
        source_payload: rawPayload,
        ...(index === lastCashIndex ? { pos_change_returned: change.change.toFixed(2) } : {}),
        ...((payment?.provider_response ?? payment?.providerResponse) == null
          ? {}
          : { provider_response: payment.provider_response ?? payment.providerResponse }),
        ...(suppliedLocalId == null ? { generated_local_id: true } : {}),
        ...(deviceId == null || String(deviceId).trim() === '' ? { device_id_missing_source: true } : {}),
      };

      return [
        orderId,
        order.merchantId,
        order.storeId,
        localId == null ? null : String(localId),
        payment?.client_order_id ?? payment?.clientOrderId ?? storeOrder.clientOrderId ?? null,
        deviceId == null || String(deviceId).trim() === '' ? null : String(deviceId).trim(),
        payment?.shift_id ?? payment?.shiftId ?? storeOrder.shiftId ?? null,
        payment?.user_id ?? payment?.userId ?? payment?.cashier_id ?? payment?.cashierId ?? storeOrder.placedBy ?? null,
        payment?.payment_type ?? payment?.paymentType ?? 'pos_payment',
        method,
        payment?.payment_method_title ?? payment?.paymentMethodTitle ?? payment?.method_title ?? payment?.methodTitle ??
          sourcePayload?.payment_method_title ?? orderData?.paymentMethodTitle ?? storeOrder.paymentMethodTitle ?? null,
        capturedAmount,
        orderTotal,
        remaining,
        refundableRemaining,
        changeAmount,
        0,
        String(payment?.currency ?? orderData?.currency ?? '').trim().toUpperCase() || null,
        String(payment?.status ?? (orderData?.paymentStatus === PaymentStatus.PENDING ? 'pending' : 'completed'))
          .trim().toLowerCase(),
        'payment',
        payment?.provider ?? null,
        payment?.provider_transaction_id ?? payment?.providerTransactionId ?? payment?.transaction_id ?? payment?.transactionId ?? null,
        paymentAt.toISOString(),
        JSON.stringify(metadata),
      ];
    });
  }

  /**
   * WooCommerce normally resolves a product id into its price and tax rules before
   * creating an order. The compatibility endpoint must do the same because POS
   * clients commonly send only product_id and quantity.
   */
  private async enrichWooCommerceCreateOrder(orderData: any, sourcePayload: any): Promise<void> {
    const lines = Array.isArray(sourcePayload?.line_items) ? sourcePayload.line_items : null;
    if (!lines?.length) return;
    if (!this.dataSource || !orderData.storeId) {
      const sale = await this.calculatePreparedSale(orderData, sourcePayload, lines, 2);
      this.recordPreparedCoupon(sourcePayload, sale, lines, 2);
      this.rememberSale(orderData, sourcePayload, sale);
      return;
    }

    const productIds = [...new Set(lines
      .map((line: any) => String(line?.product_id ?? '').trim())
      .filter(Boolean))];
    if (!productIds.length) {
      const sale = await this.calculatePreparedSale(orderData, sourcePayload, lines, 2);
      this.recordPreparedCoupon(sourcePayload, sale, lines, 2);
      this.rememberSale(orderData, sourcePayload, sale);
      return;
    }

    const productRows: Array<{ id?: string; product?: Record<string, unknown> }> = await this.dataSource.query(
      `SELECT catalog.id::text AS id, catalog.payload || jsonb_build_object('id', catalog.id) AS product
         FROM public.store_product_items AS catalog
        WHERE catalog.store_id = $1::uuid
          AND COALESCE(catalog.is_deleted, false) = false
          AND catalog.id::text = ANY($2::text[])`,
      [orderData.storeId, productIds],
    );
    const products = new Map(productRows.map((row) => [String(row.id), row.product || {}]));
    const unresolved = lines.filter((line: any) => {
      const id = String(line?.product_id ?? '').trim();
      const hasAmount = line?.total !== undefined || line?.subtotal !== undefined || line?.unitPrice !== undefined;
      return id && !products.has(id) && !hasAmount;
    });
    if (unresolved.length) {
      const ids = unresolved.map((line: any) => String(line.product_id)).join(', ');
      throw new BadRequestException(
        `Products ${ids} were not found in the store catalog. Sync the store products or send line subtotal/total explicitly.`,
      );
    }

    let taxSetting: any = null;
    let taxClasses: Array<{ name: string; rate: number | string }> = [];
    try {
      const configurations: Array<{ configuration_value?: Record<string, any> }> = await this.dataSource.query(
        `SELECT configuration_value
           FROM public.store_pos_configurations
          WHERE store_id = $1::uuid
            AND configuration_name = 'currency_taxes'
          LIMIT 1`,
        [orderData.storeId],
      );
      const configured = configurations[0]?.configuration_value;
      if (configured && typeof configured === 'object') {
        taxSetting = configured;
        taxClasses = Array.isArray(configured.taxClasses) ? configured.taxClasses : [];
      }
    } catch (error: unknown) {
      const code = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code !== '42P01' && code !== '42703') throw error;
    }

    const places = Number(taxSetting?.decimalPlaces ?? 2);
    const factor = 10 ** places;
    const taxClassKey = (value: unknown) => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    const classRates = new Map(taxClasses.map((entry) => [taxClassKey(entry.name), Number(entry.rate || 0)]));
    const defaultRate = taxSetting?.taxEnabled === false ? 0 : Number(taxSetting?.defaultTaxRate || 0);
    const explicitTax = sourcePayload.total_tax !== undefined || (Array.isArray(sourcePayload.tax_lines) && sourcePayload.tax_lines.length > 0);
    const taxGroups = new Map<number, number>();
    const pendingTax: Array<{ line: any; rate: number; units: number; subtotalUnits?: number }> = [];
    let normalizedCustomItem = false;

    lines.forEach((line: any) => {
      const customNormalization = this.normalizeCustomItemQuantity(line, places);
      normalizedCustomItem ||= customNormalization.applied;
      const product = products.get(String(line?.product_id ?? '').trim());
      if (!product) {
        if (String(line?.type || '').trim().toLowerCase() !== 'custom') return;
        const taxClass = taxClassKey(line.tax_class);
        const rate = taxClass ? (classRates.get(taxClass) ?? defaultRate) : defaultRate;
        const existingTax = Number(line.total_tax);
        if (Number.isFinite(existingTax)) {
          if (customNormalization.applied) {
            // WooCommerce line amounts and taxes are quantity-extended values. The POS
            // custom-item contract supplies unit values, so extend them exactly once here.
            const previousSubtotalTax = Number(line.subtotal_tax ?? existingTax);
            const subtotalTax = previousSubtotalTax * customNormalization.quantity;
            const totalTax = existingTax * customNormalization.quantity;
            line.subtotal_tax = subtotalTax.toFixed(places);
            line.total_tax = totalTax.toFixed(places);
            line.taxes = rate > 0 ? [{ id: rate, rate_percent: rate, total: line.total_tax, subtotal: line.subtotal_tax }] : [];
            const taxDeltaMinor = Math.round((totalTax - existingTax) * factor);
            if (taxDeltaMinor) taxGroups.set(rate, (taxGroups.get(rate) || 0) + taxDeltaMinor);
          }
          return;
        }
        const subtotalMinor = Math.round(Number(line.subtotal || 0) * factor);
        const totalMinor = Math.round(Number(line.total || 0) * factor);
        if (!(rate > 0)) {
          line.subtotal_tax = (0).toFixed(places);
          line.total_tax = (0).toFixed(places);
          line.taxes = [];
          return;
        }
        pendingTax.push({
          line,
          rate,
          units: taxUnitsForMinor(totalMinor, rate),
          subtotalUnits: subtotalMinor === totalMinor ? undefined : taxUnitsForMinor(subtotalMinor, rate),
        });
        return;
      }
      const variationId = String(line?.variation_id ?? '').trim();
      const catalogVariations = Array.isArray(product.variations)
        ? product.variations as Array<{ id?: unknown; useParentTax?: unknown; tax_status?: unknown; tax_class?: unknown }>
        : [];
      const variation = variationId
        ? catalogVariations.find((entry) => String(entry?.id ?? '').trim() === variationId)
        : undefined;
      const quantity = Number(line.quantity || 1);
      const price = Number(product.price ?? product.sale_price ?? product.regular_price ?? 0);
      if (line.name === undefined) line.name = String(product.name || 'Sales Item');
      if (line.subtotal === undefined) line.subtotal = (price * quantity).toFixed(places);
      if (line.total === undefined) line.total = String(line.subtotal);
      if (!variationId && line.tax_class === undefined) line.tax_class = String(product.tax_class || '');

      if (explicitTax) return;
      const ownTax = Boolean(variation) && variation?.useParentTax === false;
      const ownTaxStatus = String(variation?.tax_status || '').trim().toLowerCase();
      if (!(ownTax && ownTaxStatus === 'taxable') && !isTaxableSaleLine(line)) {
        line.subtotal_tax = (0).toFixed(places);
        line.total_tax = (0).toFixed(places);
        line.taxes = [];
        return;
      }
      const requestedTaxClass = taxClassKey(line.tax_class);
      const customTaxOverride = !variationId
        && String(line?.type || '').trim().toLowerCase() === 'custom'
        && Boolean(requestedTaxClass);
      const taxable = variationId
        ? (ownTax ? ownTaxStatus === 'taxable' : String(line.tax_status || '').trim().toLowerCase() === 'taxable')
        : (customTaxOverride || String(product.tax_status || '').toLowerCase() === 'taxable');
      const taxClass = variationId
        ? taxClassKey(ownTax ? variation?.tax_class : line.tax_class)
        : (customTaxOverride ? requestedTaxClass : taxClassKey(product.tax_class));
      const rate = taxable ? (taxClass ? (classRates.get(taxClass) ?? defaultRate) : defaultRate) : 0;
      const taxableMinor = Math.round(Number(line.total || 0) * factor);
      if (!(rate > 0) || !taxableMinor) {
        line.subtotal_tax = (0).toFixed(places);
        line.total_tax = (0).toFixed(places);
        line.taxes = [];
        return;
      }
      pendingTax.push({ line, rate, units: taxUnitsForMinor(taxableMinor, rate) });
    });

    const pendingByRate = new Map<number, typeof pendingTax>();
    pendingTax.forEach((entry) => {
      const group = pendingByRate.get(entry.rate) || [];
      group.push(entry);
      pendingByRate.set(entry.rate, group);
    });
    pendingByRate.forEach((group, rate) => {
      const allocated = allocateRoundedTax(group.map((entry) => entry.units));
      const minor = allocated.reduce((sum, value) => sum + value, 0);
      group.forEach((entry, index) => {
        const lineMinor = allocated[index];
        const subtotalMinor = entry.subtotalUnits === undefined
          ? lineMinor
          : allocateRoundedTax([entry.subtotalUnits])[0];
        entry.line.total_tax = (lineMinor / factor).toFixed(places);
        entry.line.subtotal_tax = (subtotalMinor / factor).toFixed(places);
        entry.line.taxes = lineMinor
          ? [{ id: rate, rate_percent: rate, total: entry.line.total_tax, subtotal: entry.line.subtotal_tax }]
          : [];
      });
      if (minor) taxGroups.set(rate, (taxGroups.get(rate) || 0) + minor);
    });

    if (!explicitTax) {
      sourcePayload.tax_lines = [...taxGroups.entries()].map(([rate, minor], index) => ({
        id: index + 1,
        rate_code: `POS-TAX-${index + 1}`,
        rate_id: index + 1,
        label: 'Tax',
        compound: false,
        tax_total: (minor / factor).toFixed(places),
        shipping_tax_total: (0).toFixed(places),
        rate_percent: rate,
        meta_data: [],
      }));
      sourcePayload.total_tax = ([...taxGroups.values()].reduce((sum, minor) => sum + minor, 0) / factor).toFixed(places);
      sourcePayload.cart_tax = sourcePayload.total_tax;
    } else if (taxGroups.size) {
      const addedTax = [...taxGroups.values()].reduce((sum, minor) => sum + minor, 0) / factor;
      sourcePayload.total_tax = (Number(sourcePayload.total_tax || 0) + addedTax).toFixed(places);
      sourcePayload.cart_tax = sourcePayload.total_tax;
      const existingTaxLines = Array.isArray(sourcePayload.tax_lines) ? sourcePayload.tax_lines : [];
      taxGroups.forEach((minor, rate) => {
        const amount = minor / factor;
        const matching = existingTaxLines.find((line: any) => Number(line?.rate_percent) === rate);
        if (matching) {
          matching.tax_total = (Number(matching.tax_total || 0) + amount).toFixed(places);
        } else {
          const id = existingTaxLines.length + 1;
          existingTaxLines.push({
            id,
            rate_code: `POS-TAX-${id}`,
            rate_id: id,
            label: 'Tax',
            compound: false,
            tax_total: amount.toFixed(places),
            shipping_tax_total: (0).toFixed(places),
            rate_percent: rate,
            meta_data: [],
          });
        }
      });
      sourcePayload.tax_lines = existingTaxLines;
    }

    const sale = await this.calculatePreparedSale(orderData, sourcePayload, lines, places, taxSetting);
    if (!sale) {
      const sourceFees = Array.isArray(sourcePayload.fee_lines) ? sourcePayload.fee_lines : [];
      const sourceCoupons = Array.isArray(sourcePayload.coupon_lines) ? sourcePayload.coupon_lines : [];
      const representedCoupon = representedCouponDiscount(lines, sourceFees, places, sourceCoupons);
      const calculationFees = feeLinesForCalculation(lines, sourceFees, places, sourceCoupons);
      const authoritativeCoupon = couponToApply(lines, sourceCoupons, sourceFees, places);
      applyCouponDiscountToStoredLinesAndTax(
        lines,
        authoritativeCoupon > 0
          ? [{ code: 'stored-coupon-discount', discount: authoritativeCoupon.toFixed(places) }]
          : [],
        sourcePayload,
        places,
        representedCoupon,
      );
      applyMerchantDiscountToStoredTax(
        lines,
        calculationFees,
        sourcePayload,
        places,
      );

      const couponDiscount = authoritativeCoupon;
      if (couponDiscount > 0 && Array.isArray(sourcePayload.fee_lines)) {
        sourcePayload.fee_lines = sourcePayload.fee_lines.map((fee: any) => {
          const name = String(fee?.name || fee?.fee_name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
          return name === 'coupon_discount'
            ? { ...fee, total: (-couponDiscount).toFixed(places) }
            : fee;
        });
      }

      const subtotal = lines.reduce((sum: number, line: any) => sum + Number(line.subtotal ?? line.total ?? 0), 0);
      const lineTotal = lines.reduce((sum: number, line: any) => sum + Number(line.total ?? line.subtotal ?? 0), 0);
      const feeTotal = effectiveFeeTotal(
        calculationFees,
        places,
      );
      const taxTotal = Number(sourcePayload.total_tax || 0);
      const shippingTotal = Number(sourcePayload.shipping_total || 0);
      if (sourcePayload.subtotal === undefined || normalizedCustomItem) sourcePayload.subtotal = subtotal.toFixed(places);
      const netBeforeTax = lineTotal + feeTotal + shippingTotal;
      sourcePayload.total = orderTotalWithTax({
        netBeforeTax,
        tax: taxTotal,
        pricesIncludeTax: Boolean(sourcePayload.prices_include_tax),
        decimalPlaces: places,
      }).toFixed(places);
    }
    this.recordPreparedCoupon(sourcePayload, sale, lines, places);
    this.rememberSale(orderData, sourcePayload, sale);
    if (!sale) {
      orderData.subtotal = lines.reduce((sum: number, line: any) => sum + Number(line.subtotal ?? line.total ?? 0), 0);
      orderData.taxAmount = Number(sourcePayload.total_tax || 0);
      orderData.totalAmount = Number(sourcePayload.total);
    }
  }

  private async calculatePreparedSale(
    orderData: any,
    sourcePayload: any,
    lines: any[],
    places: number,
    taxConfiguration?: SaleTaxConfiguration | null,
  ) {
    await this.applyLocalFixedCartCoupons(orderData, sourcePayload, places);
    const configuration = taxConfiguration === undefined
      ? await this.currencyTaxConfiguration(orderData?.storeId)
      : taxConfiguration || undefined;
    return applyPosSaleCalculation(lines, sourcePayload, places, configuration);
  }

  private async currencyTaxConfiguration(storeId: unknown): Promise<SaleTaxConfiguration | undefined> {
    if (!this.dataSource || !storeId) return undefined;
    try {
      const configurations: Array<{ configuration_value?: SaleTaxConfiguration }> = await this.dataSource.query(
        `SELECT configuration_value
           FROM public.store_pos_configurations
          WHERE store_id = $1::uuid
            AND configuration_name = 'currency_taxes'
          LIMIT 1`,
        [storeId],
      );
      const configured = configurations[0]?.configuration_value;
      return configured && typeof configured === 'object' ? configured : undefined;
    } catch (error: unknown) {
      const code = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code !== '42P01' && code !== '42703') throw error;
      return undefined;
    }
  }

  private async applyLocalFixedCartCoupons(orderData: any, sourcePayload: any, places: number): Promise<void> {
    const coupons = Array.isArray(sourcePayload?.coupon_lines) ? sourcePayload.coupon_lines : [];
    const records = new Map<string, Record<string, unknown> | null>();
    for (const coupon of coupons) {
      const code = String(coupon?.code || '').trim();
      if (!code || /^pos-discount(?:-\d+)?$/i.test(code)) continue;
      const stated = Number(coupon?.discount ?? coupon?.discount_amount ?? 0);
      if (Number.isFinite(stated) && stated > 0) continue;
      const key = code.toLowerCase();
      if (records.has(key)) continue;
      const row = orderData?.storeId ? await this.findStoreCoupon(orderData.storeId, code) : null;
      records.set(key, row);
    }
    assignFixedCartCouponDiscounts(sourcePayload, records, places);
  }

  private recordPreparedCoupon(sourcePayload: any, sale: { coupon: number } | null, lines: any[], places: number): void {
    const coupons = Array.isArray(sourcePayload.coupon_lines) ? sourcePayload.coupon_lines : [];
    const fees = Array.isArray(sourcePayload.fee_lines) ? sourcePayload.fee_lines : [];
    const applied = sale ? sale.coupon : couponToApply(lines, coupons, fees, places);
    recordAppliedCouponAmount(sourcePayload, applied, places);
  }

  private rememberSale(
    orderData: any,
    sourcePayload: any,
    sale: { subtotal: number; discountTotal: number; tax: number; total: number } | null,
  ): void {
    const lines = Array.isArray(sourcePayload?.line_items) ? sourcePayload.line_items : [];
    if (sale || lines.length) {
      orderData.items = lines.map((line: any) => {
        const quantity = Number(line.quantity || 1);
        const total = Number(line.total ?? line.subtotal ?? 0);
        const unitPrice = line.price !== undefined && line.price !== null && String(line.price).trim() !== ''
          ? Number(line.price)
          : (quantity ? Number(line.subtotal ?? total) / quantity : 0);
        return {
          productId: String(line.product_id ?? ''),
          productName: line.name || 'Sales Item',
          quantity,
          unitPrice,
          totalPrice: total,
          modifiers: Array.isArray(line.meta_data) ? line.meta_data : [],
        };
      });
    }
    if (!sale) return;
    orderData.subtotal = sale.subtotal;
    orderData.taxAmount = sale.tax;
    orderData.totalAmount = sale.total;
    orderData.discountAmount = sale.discountTotal;
    orderData.saleCalculated = true;
  }

  private async cashbackFeeForAmount(storeId: string, amount: number): Promise<number> {
    if (!this.dataSource || amount <= 0) return 0;
    try {
      const rows: Array<{ configuration_value?: Record<string, any> }> = await this.dataSource.query(
        `SELECT configuration_value
           FROM public.store_pos_configurations
          WHERE store_id = $1::uuid
            AND configuration_name = 'cashback_settings'
          LIMIT 1`,
        [storeId],
      );
      const settings = rows[0]?.configuration_value;
      if (!settings || settings.enabled === false) return 0;
      const maxCashback = Number(settings.maxCashback ?? settings.max_cashback ?? 0);
      if (maxCashback > 0 && amount > maxCashback) return 0;
      const tiers = Array.isArray(settings.tiers) ? settings.tiers : [];
      const match = tiers.find((tier: Record<string, any>) => {
        const from = Number(tier.from ?? tier.fromAmount);
        const to = Number(tier.to ?? tier.toAmount);
        return Number.isFinite(from) && Number.isFinite(to) && amount >= from && amount <= to;
      });
      return Number(match?.fee || 0);
    } catch {
      return 0;
    }
  }

  private async migrateLegacyOrderIdsBeforeOrm(): Promise<void> {
    const migrationDataSource = new DataSource({
      ...postgresConnectionOptions([]),
      synchronize: false,
      logging: false,
    });
    await migrationDataSource.initialize();
    try {
      await migrationDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(724621, 72)');
        const table = await manager.query(
          `SELECT to_regclass('public.orders') AS orders_table`,
        );
        if (!table[0]?.orders_table) return;
        const type = await manager.query(
          `SELECT data_type
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'id'`,
        );
        if (type[0]?.data_type === 'uuid') return;
        await manager.query(`
          CREATE TEMP TABLE order_uuid_migration (
            old_id varchar PRIMARY KEY,
            new_id uuid NOT NULL DEFAULT gen_random_uuid()
          ) ON COMMIT DROP
        `);
        await manager.query(`
          INSERT INTO order_uuid_migration (old_id)
          SELECT id FROM public.orders
          ON CONFLICT DO NOTHING
        `);
        await manager.query(`
          UPDATE public.order_line_items AS item
          SET "orderId" = mapping.new_id::text
          FROM order_uuid_migration AS mapping
          WHERE item."orderId" = mapping.old_id
        `);
        await manager.query(`
          UPDATE public.order_status_history AS history
          SET "orderId" = mapping.new_id::text
          FROM order_uuid_migration AS mapping
          WHERE history."orderId" = mapping.old_id
        `);
        await manager.query(`
          UPDATE public.orders AS orders
          SET id = mapping.new_id::text
          FROM order_uuid_migration AS mapping
          WHERE orders.id = mapping.old_id
        `);
        await manager.query(`
          ALTER TABLE public.orders
            ALTER COLUMN id TYPE uuid USING id::uuid,
            ALTER COLUMN id SET DEFAULT gen_random_uuid()
        `);
        await manager.query(`
          ALTER TABLE public.order_line_items
            ALTER COLUMN "orderId" TYPE uuid USING "orderId"::uuid
        `);
        await manager.query(`
          ALTER TABLE public.order_status_history
            ALTER COLUMN "orderId" TYPE uuid USING "orderId"::uuid
        `);
      });
    } finally {
      await migrationDataSource.destroy();
    }
  }

  private async migrateOrderColumnsToSnakeCase(): Promise<void> {
    const migrationDataSource = new DataSource({
      ...postgresConnectionOptions([]),
      synchronize: false,
      logging: false,
    });
    await migrationDataSource.initialize();
    try {
      await migrationDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(724621, 73)');
        const tables = await manager.query(`SELECT to_regclass('public.orders') AS orders_table`);
        if (!tables[0]?.orders_table) return;
        const renames: Array<[string, string, string]> = [
          ['orders', 'orderNumber', 'order_number'],
          ['orders', 'merchantId', 'merchant_id'],
          ['orders', 'storeId', 'store_id'],
          ['orders', 'shiftId', 'shift_id'],
          ['orders', 'localShiftId', 'local_shift_id'],
          ['orders', 'clientOrderId', 'client_order_id'],
          ['orders', 'requestPayload', 'request_payload'],
          ['orders', 'customerName', 'customer_name'],
          ['orders', 'customerPhone', 'customer_phone'],
          ['orders', 'orderType', 'order_type'],
          ['orders', 'paymentMethod', 'payment_method'],
          ['orders', 'paymentStatus', 'payment_status'],
          ['orders', 'taxAmount', 'tax_amount'],
          ['orders', 'discountAmount', 'discount_amount'],
          ['orders', 'tipAmount', 'tip_amount'],
          ['orders', 'totalAmount', 'total_amount'],
          ['orders', 'orderStatus', 'order_status'],
          ['orders', 'createdAt', 'created_at'],
          ['orders', 'updatedAt', 'updated_at'],
          ['order_line_items', 'orderId', 'order_id'],
          ['order_line_items', 'productId', 'product_id'],
          ['order_line_items', 'productName', 'product_name'],
          ['order_line_items', 'unitPrice', 'unit_price'],
          ['order_line_items', 'totalPrice', 'total_price'],
          ['order_status_history', 'orderId', 'order_id'],
          ['order_status_history', 'fromStatus', 'from_status'],
          ['order_status_history', 'toStatus', 'to_status'],
          ['order_status_history', 'changedBy', 'changed_by'],
          ['order_status_history', 'createdAt', 'created_at'],
        ];
        for (const [table, oldName, newName] of renames) {
          await manager.query(`
            DO $$ BEGIN
              IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}' AND column_name='${oldName}')
                 AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}' AND column_name='${newName}') THEN
                ALTER TABLE public."${table}" RENAME COLUMN "${oldName}" TO "${newName}";
              END IF;
            END $$
          `);
        }
        await manager.query(`
          DO $$ BEGIN
            IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='merchant_id') <> 'uuid' THEN
              ALTER TABLE public.orders ALTER COLUMN merchant_id TYPE uuid USING merchant_id::uuid;
            END IF;
            IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='store_id') <> 'uuid' THEN
              ALTER TABLE public.orders ALTER COLUMN store_id TYPE uuid USING store_id::uuid;
            END IF;
            IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='shift_id') <> 'character varying' THEN
              ALTER TABLE public.orders ALTER COLUMN shift_id DROP DEFAULT;
              ALTER TABLE public.orders ALTER COLUMN shift_id TYPE varchar(100) USING shift_id::text;
            END IF;
            IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='created_at') = 'timestamp without time zone' THEN
              ALTER TABLE public.orders ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
            END IF;
            IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='updated_at') = 'timestamp without time zone' THEN
              ALTER TABLE public.orders ALTER COLUMN updated_at TYPE timestamptz USING updated_at AT TIME ZONE 'UTC';
            END IF;
            IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='order_status_history' AND column_name='created_at') = 'timestamp without time zone' THEN
              ALTER TABLE public.order_status_history ALTER COLUMN created_at TYPE timestamptz USING created_at AT TIME ZONE 'UTC';
            END IF;
          END $$
        `);
      });
    } finally {
      await migrationDataSource.destroy();
    }
  }

  private async ensureStoreOrdersTable(): Promise<void> {
    if (!this.dataSource) return;
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS public.store_orders (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id uuid NOT NULL,
        merchant_id uuid NOT NULL,
        store_id uuid NOT NULL,
        client_order_id varchar(150),
        device_id varchar(150),
        placed_by varchar(100),
        shift_id varchar(100),
        currency varchar(10) NOT NULL DEFAULT 'USD',
        timezone varchar(100) NOT NULL DEFAULT 'UTC',
        payment_method varchar(50),
        payment_method_title varchar(150),
        set_paid boolean NOT NULL DEFAULT false,
        status varchar(50) NOT NULL DEFAULT 'processing',
        pay_later boolean NOT NULL DEFAULT false,
        pay_later_user_id varchar(100),
        subtotal numeric(12,2) NOT NULL DEFAULT 0,
        discount_total numeric(12,2) NOT NULL DEFAULT 0,
        fee_total numeric(12,2) NOT NULL DEFAULT 0,
        tax_total numeric(12,2) NOT NULL DEFAULT 0,
        total numeric(12,2) NOT NULL DEFAULT 0,
        grand_total numeric(12,2) NOT NULL DEFAULT 0,
        line_items jsonb NOT NULL DEFAULT '[]'::jsonb,
        fee_lines jsonb NOT NULL DEFAULT '[]'::jsonb,
        coupon_lines jsonb NOT NULL DEFAULT '[]'::jsonb,
        tax_lines jsonb NOT NULL DEFAULT '[]'::jsonb,
        payments jsonb NOT NULL DEFAULT '[]'::jsonb,
        meta_data jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await this.dataSource.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
            FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'store_orders'
             AND column_name = 'final_total'
        ) AND NOT EXISTS (
          SELECT 1
            FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'store_orders'
             AND column_name = 'grand_total'
        ) THEN
          ALTER TABLE public.store_orders RENAME COLUMN final_total TO grand_total;
        END IF;
      END $$;

      ALTER TABLE public.store_orders
        ADD COLUMN IF NOT EXISTS grand_total numeric(12,2) NOT NULL DEFAULT 0;
    `);
    await this.ensureClientOrderUniqueIndex(
      'store_orders_store_client_order_idx',
      'store_orders_store_client_order_uidx',
      'public.store_orders (store_id, client_order_id)',
    );
    await this.dataSource.query(`
      CREATE INDEX IF NOT EXISTS store_orders_order_id_idx
      ON public.store_orders (order_id)
    `);
    await this.dataSource.query(`
      ALTER TABLE public.store_orders
        ADD COLUMN IF NOT EXISTS meta_data jsonb NOT NULL DEFAULT '[]'::jsonb;
    `);
    await this.dataSource.query(`
      ALTER TABLE public.store_orders
        ADD COLUMN IF NOT EXISTS orderout_order_payload jsonb
    `);
    await this.consolidateDuplicateTables();
    await this.dataSource.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'store_orders'
            AND column_name = 'metadata'
        ) THEN
          WITH missing AS (
            SELECT sale.id, jsonb_agg(entry) AS entries
            FROM public.store_orders AS sale
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(sale.metadata) = 'array' THEN sale.metadata ELSE '[]'::jsonb END
            ) AS entry
            WHERE NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(sale.meta_data) = 'array' THEN sale.meta_data ELSE '[]'::jsonb END
              ) AS current_entry
              WHERE current_entry->>'key' = entry->>'key'
            )
            GROUP BY sale.id
          )
          UPDATE public.store_orders AS sale
          SET meta_data = COALESCE(sale.meta_data, '[]'::jsonb) || missing.entries
          FROM missing
          WHERE sale.id = missing.id;

          ALTER TABLE public.store_orders DROP COLUMN metadata;
        END IF;
      END $$;
    `);
  }

  private async ensurePosOrderColumns(): Promise<void> {
    if (!this.dataSource) return;
    const table = await this.dataSource.query(`SELECT to_regclass('public.orders') AS orders_table`);
    if (!table[0]?.orders_table) return;
    await this.dataSource.query(`
      ALTER TABLE public.orders
        ADD COLUMN IF NOT EXISTS local_shift_id varchar(100),
        ADD COLUMN IF NOT EXISTS client_order_id varchar(150),
        ADD COLUMN IF NOT EXISTS offline boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS metadata jsonb,
        ADD COLUMN IF NOT EXISTS request_payload jsonb
    `);
    await this.ensureClientOrderUniqueIndex(
      'orders_store_client_order_id_idx',
      'orders_store_client_order_id_uidx',
      'public.orders (store_id, client_order_id)',
    );
  }

  private async ensureClientOrderUniqueIndex(plainName: string, uniqueName: string, target: string): Promise<void> {
    if (!this.dataSource) return;
    try {
      await this.dataSource.query(`DROP INDEX IF EXISTS public.${plainName}`);
      await this.dataSource.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS ${uniqueName}
        ON ${target}
        WHERE client_order_id IS NOT NULL
      `);
    } catch (error) {
      console.error(`Unique client order index ${uniqueName} was not created`, error);
      await this.dataSource.query(`
        CREATE INDEX IF NOT EXISTS ${plainName}
        ON ${target}
      `);
    }
  }

  private async ensureOrderUuidSchema(): Promise<void> {
    if (!this.dataSource) return;
    const columns = await this.dataSource.query(
      `SELECT table_name, column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'orders' AND column_name = 'id')
           OR (table_name IN ('order_line_items', 'order_status_history') AND column_name = 'order_id'))`,
    );
    if (!columns.some((column: { table_name: string }) => column.table_name === 'orders')) return;
    if (columns.length && columns.every((column: { data_type: string }) => column.data_type === 'uuid')) {
      return;
    }
    await this.dataSource.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(724621, 72)');
      await manager.query(`
        CREATE TEMP TABLE order_uuid_migration (
          old_id varchar PRIMARY KEY,
          new_id uuid NOT NULL DEFAULT gen_random_uuid()
        ) ON COMMIT DROP
      `);
      await manager.query(`
        INSERT INTO order_uuid_migration (old_id)
        SELECT id FROM public.orders
        WHERE id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        ON CONFLICT DO NOTHING
      `);
      await manager.query(`
        UPDATE public.order_line_items AS item
        SET "orderId" = mapping.new_id::text
        FROM order_uuid_migration AS mapping
        WHERE item."orderId" = mapping.old_id
      `);
      await manager.query(`
        UPDATE public.order_status_history AS history
        SET "orderId" = mapping.new_id::text
        FROM order_uuid_migration AS mapping
        WHERE history."orderId" = mapping.old_id
      `);
      await manager.query(`
        UPDATE public.orders AS orders
        SET id = mapping.new_id::text
        FROM order_uuid_migration AS mapping
        WHERE orders.id = mapping.old_id
      `);
      await manager.query(`
        ALTER TABLE public.orders
          ALTER COLUMN id TYPE uuid USING id::uuid,
          ALTER COLUMN id SET DEFAULT gen_random_uuid()
      `);
      await manager.query(`
        ALTER TABLE public.order_line_items
          ALTER COLUMN "orderId" TYPE uuid USING "orderId"::uuid
      `);
      await manager.query(`
        ALTER TABLE public.order_status_history
          ALTER COLUMN "orderId" TYPE uuid USING "orderId"::uuid
      `);
    });
  }

  async updateOrderOutStatus(input: {
    orderId?: string;
    clientOrderId: string;
    storeId: string;
    status: string;
    orderoutConfirmed?: boolean;
    changedBy: string;
    reason?: string;
  }): Promise<{ order_id: string; client_order_id: string; order_number: string; store_id: string; status: string; order_status: string } | null> {
    const requested = input.status.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const action = requested === 'accept' || requested === 'accepeted' ? 'accepted'
      : requested === 'reject' || requested === 'rejected' ? 'cancelled'
        : requested;
    const nextStatus = action === 'accepted' ? 'preparing'
      : action === 'preparing' ? 'completed' : action;
    const orderStatuses: Record<string, OrderStatus> = {
      accepted: OrderStatus.CONFIRMED,
      preparing: OrderStatus.IN_PREPARATION,
      ready: OrderStatus.READY_FOR_DISPATCH,
      handed_off: OrderStatus.DISPATCHED,
      completed: OrderStatus.COMPLETED,
      cancelled: OrderStatus.CANCELLED,
    };
    if (!orderStatuses[nextStatus]) {
      throw new BadRequestException('status must be accepted, preparing, ready, handed_off, completed, or rejected');
    }
    const db = this.database();
    if (!db) throw new ServiceUnavailableException('Order database is unavailable');
    return db.transaction(async (manager) => {
      const rows = await manager.query(
        `SELECT order_id::text AS order_id, client_order_id, order_number, store_id::text AS store_id,
                status, order_status, shift_id, local_shift_id, status_history
           FROM public.store_orders
          WHERE client_order_id = $1 AND store_id = $2::uuid
            AND ($3::uuid IS NULL OR order_id = $3::uuid)
            AND (orderout_order_payload IS NOT NULL OR $4::boolean)
          FOR UPDATE`,
        [input.clientOrderId, input.storeId, input.orderId || null, input.orderoutConfirmed === true],
      ) as Array<{ order_id: string; client_order_id: string; order_number: string; store_id: string; status: string; order_status: string; shift_id: string | null; local_shift_id: string | null; status_history: Array<{ toStatus?: string; createdAt?: string }> }>;
      const row = rows[0];
      if (!row) return null;
      const rawCurrent = String(row.status || '').toLowerCase().replace(/_/g, '-');
      const current = rawCurrent === 'confirmed' ? 'accepted'
        : rawCurrent === 'in-preparation' ? 'preparing'
          : rawCurrent === 'ready-for-dispatch' ? 'ready'
            : rawCurrent === 'dispatched' || rawCurrent === 'handed-off' ? 'handed_off'
              : rawCurrent === 'served' || rawCurrent === 'completed' ? 'completed' : rawCurrent;
      // Repeated button requests must not advance the order a second time.
      if (current === nextStatus) {
        if (nextStatus === 'cancelled') {
          const shiftMeta = [
            { key: 'shift_id', value: row.shift_id },
            { key: 'local_shift_id', value: row.local_shift_id },
          ].filter((entry) => entry.value !== null && String(entry.value).trim() !== '');
          await this.saveStoreOrderMeta(manager, row.order_id, shiftMeta);
        }
        return { ...row, status: nextStatus };
      }
      const allowed: Record<string, string[]> = {
        processing: ['preparing', 'cancelled'],
        created: ['preparing', 'cancelled'],
        pending: ['preparing', 'cancelled'],
        received: ['preparing', 'cancelled'],
        accepted: ['preparing', 'completed', 'cancelled'],
        preparing: ['completed', 'ready'],
        ready: ['handed_off'],
        handed_off: ['completed'],
      };
      if (!allowed[current]?.includes(nextStatus)) {
        throw new ConflictException(`OrderOut order cannot change from '${current}' to '${nextStatus}'`);
      }
      const nextOrderStatus = orderStatuses[nextStatus];
      if (nextStatus === 'cancelled') {
        const shiftMeta = [
          { key: 'shift_id', value: row.shift_id },
          { key: 'local_shift_id', value: row.local_shift_id },
        ].filter((entry) => entry.value !== null && String(entry.value).trim() !== '');
        await this.saveStoreOrderMeta(manager, row.order_id, shiftMeta);
      }
      const event = {
        id: `HST-${randomUUID()}`,
        orderId: row.order_id,
        fromStatus: row.order_status,
        toStatus: nextOrderStatus,
        changedBy: input.changedBy,
        reason: input.reason || `OrderOut status changed to ${nextStatus}`,
        createdAt: new Date().toISOString(),
      };
      const acceptedAt = [...(Array.isArray(row.status_history) ? row.status_history : [])].reverse()
        .find((entry) => String(entry.toStatus ?? '').toUpperCase() === 'IN_PREPARATION')?.createdAt;
      const preparationMinutes = nextStatus === 'completed' && acceptedAt && Number.isFinite(Date.parse(acceptedAt))
        ? Math.max(0, Math.floor((Date.parse(event.createdAt) - Date.parse(acceptedAt)) / 60000)) : null;
      await manager.query(
        `UPDATE public.store_orders
            SET status = $3,
                order_status = $4,
                request_payload = COALESCE(request_payload, '{}'::jsonb) || jsonb_build_object('status', $3::varchar)
                  || CASE WHEN $6::integer IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('preparation_time_minutes', $6::integer) END,
                status_history = COALESCE(status_history, '[]'::jsonb) || $5::jsonb,
                updated_at = now()
          WHERE order_id = $1::uuid AND store_id = $2::uuid`,
        [row.order_id, input.storeId, nextStatus, nextOrderStatus, JSON.stringify([event]), preparationMinutes],
      );
      await manager.getRepository(OrderStatusHistoryEntity).save(manager.getRepository(OrderStatusHistoryEntity).create({
        id: event.id,
        orderId: row.order_id,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        changedBy: event.changedBy,
        reason: event.reason,
        createdAt: new Date(event.createdAt),
      }));
      if (nextStatus === 'completed' || nextStatus === 'cancelled') {
        await manager.query(
          `UPDATE public.store_pos_payments
              SET remaining = 0, updated_at = now()
            WHERE order_id = $1::uuid
              AND entry_type = 'payment'
              AND deleted_at IS NULL`,
          [row.order_id],
        );
      }
      return {
        order_id: row.order_id,
        client_order_id: row.client_order_id,
        order_number: row.order_number,
        store_id: row.store_id,
        status: nextStatus,
        order_status: nextOrderStatus,
      };
    });
  }

  async updateOrderStatus(orderId: string, toStatus: OrderStatus, changedBy: string, reason?: string): Promise<OrderEntity | null> {
    const normalizedStatus = String(toStatus || '').trim().replace(/-/g, '_').toUpperCase() as OrderStatus;
    if (!Object.values(OrderStatus).includes(normalizedStatus)) {
      throw new BadRequestException(`Invalid order status '${String(toStatus || '')}'`);
    }
    if (this.isDbConnected && this.storeOrderRepo) {
      const graph = await this.getOrderByReference(orderId);
      const storeOrder = graph?.storeOrder;
      if (!storeOrder) return null;
      if (String(storeOrder.orderStatus).toUpperCase() === OrderStatus.CANCELLED
        && normalizedStatus !== OrderStatus.CANCELLED) {
        throw new ConflictException('Cancelled orders cannot change status');
      }
      const internalOrderId = storeOrder.orderId;
      const fromStatus = storeOrder.orderStatus;
      storeOrder.orderStatus = normalizedStatus;
      storeOrder.status = normalizedStatus.toLowerCase().replace(/_/g, '-');
      storeOrder.requestPayload = {
        ...(storeOrder.requestPayload || {}),
        status: storeOrder.status,
      };
      storeOrder.updatedAt = new Date();
      storeOrder.statusHistory = [...(Array.isArray(storeOrder.statusHistory) ? storeOrder.statusHistory : []), {
        id: `HST-${randomUUID()}`,
        orderId: internalOrderId,
        fromStatus,
        toStatus: normalizedStatus,
        changedBy: changedBy || 'POS System',
        reason: reason || 'State Machine Transition',
        createdAt: new Date(),
      }];
      if (normalizedStatus === OrderStatus.CANCELLED) this.ensureShiftOrderMetadata(storeOrder);
      const saved = this.dataSource
        ? await this.dataSource.transaction(async (manager) => {
            const persisted = await manager.getRepository(StoreOrderEntity).save(storeOrder);
            if (normalizedStatus === OrderStatus.CANCELLED) {
              await this.saveStoreOrderMeta(manager, persisted.orderId, persisted.metaData);
            }
            return persisted;
          })
        : await this.storeOrderRepo.save(storeOrder);
      await this.dataSource?.query(
        `UPDATE public.store_pos_payments AS payment
            SET remaining = CASE
              WHEN $2::varchar IN ('COMPLETED', 'CANCELLED', 'REFUNDED') THEN 0
              ELSE GREATEST(0, payment.order_total - COALESCE((
                SELECT SUM(captured.amount)
                  FROM public.store_pos_payments AS captured
                 WHERE captured.order_id = payment.order_id
                   AND captured.entry_type = 'payment'
                   AND captured.is_void = false
                   AND captured.deleted_at IS NULL
                   AND lower(COALESCE(captured.status, 'completed')) NOT IN ('failed', 'cancelled')
              ), 0))
            END,
            updated_at = now()
          WHERE payment.order_id = $1::uuid
            AND payment.entry_type = 'payment'
            AND payment.deleted_at IS NULL`,
        [internalOrderId, normalizedStatus],
      );
      const history = storeOrder.statusHistory[storeOrder.statusHistory.length - 1] as OrderStatusHistoryEntity;
      if (this.historyRepo) await this.historyRepo.save(this.historyRepo.create(history));
      const order = this.projectOrder(saved);
      await this.cacheOrder(order);
      await this.notifyLoyaltyCompleted({
        merchantId: saved.merchantId,
        storeId: saved.storeId,
        orderId: saved.orderId,
      }, saved.status, saved.orderStatus, saved.paymentStatus);
      return order;
    }
    const graph = await this.getOrderByReference(orderId);
    const order = graph?.order || null;
    if (!order) return null;
    if (String(order.orderStatus).toUpperCase() === OrderStatus.CANCELLED
      && normalizedStatus !== OrderStatus.CANCELLED) {
      throw new ConflictException('Cancelled orders cannot change status');
    }
    order.orderStatus = normalizedStatus;
    order.requestPayload = {
      ...(order.requestPayload || {}),
      status: normalizedStatus.toLowerCase().replace(/_/g, '-'),
    };
    await this.cacheOrder(order);
    await this.notifyLoyaltyCompleted({
      merchantId: order.merchantId,
      storeId: order.storeId,
      orderId: order.id,
    }, normalizedStatus);
    return order;
  }

  async saveOrderMutation(input: {
    order: OrderEntity;
    items: OrderItemEntity[];
    storeOrder: StoreOrderEntity | null;
    replaceItems: boolean;
    history?: { fromStatus: string; toStatus: string; changedBy: string; reason?: string };
  }): Promise<{ order: OrderEntity; items: OrderItemEntity[]; storeOrder: StoreOrderEntity | null }> {
    if (!this.isDbConnected || !this.dataSource || !input.storeOrder) {
      throw new ServiceUnavailableException('Order database is unavailable; the order was not updated');
    }
    const storeOrder = input.storeOrder;
    storeOrder.orderStatus = input.order.orderStatus;
    storeOrder.subtotal = input.order.subtotal;
    storeOrder.taxTotal = input.order.taxAmount;
    storeOrder.tipAmount = input.order.tipAmount;
    storeOrder.total = input.order.totalAmount;
    storeOrder.paymentStatus = input.order.paymentStatus;
    storeOrder.updatedAt = new Date();
    if (input.history) {
      storeOrder.statusHistory = [...(Array.isArray(storeOrder.statusHistory) ? storeOrder.statusHistory : []), {
        id: `HST-${randomUUID()}`,
        orderId: input.order.id,
        fromStatus: input.history.fromStatus,
        toStatus: input.history.toStatus,
        changedBy: input.history.changedBy || 'POS System',
        reason: input.history.reason || 'Order update',
        createdAt: new Date(),
      }];
    }
    const saved = await this.dataSource.transaction(async manager => {
      const storeOrderRepository = manager.getRepository(StoreOrderEntity);
      const persisted = await storeOrderRepository.save(storeOrderRepository.create({ ...storeOrder }));
      await this.recordCustomDiscountUsage(
        manager,
        persisted.storeId,
        persisted.orderId,
        persisted.paymentStatus as PaymentStatus,
        persisted.orderStatus as OrderStatus,
        persisted.status,
        persisted.couponLines,
        persisted.metaData,
        persisted.lineItems,
      );
      if (input.replaceItems) await this.saveLineItems(manager, input.order.id, input.items, true);
      if (input.history) {
        const history = storeOrder.statusHistory[storeOrder.statusHistory.length - 1] as OrderStatusHistoryEntity;
        await this.saveStatusHistory(manager, history);
      }
      return persisted;
    });
    const order = this.projectOrder(saved);
    await this.cacheOrder(order);
    await this.notifyLoyaltyCompleted({
      merchantId: saved.merchantId,
      storeId: saved.storeId,
      orderId: saved.orderId,
    }, saved.status, saved.orderStatus, saved.paymentStatus);
    return { order, items: this.itemsFromStore(saved), storeOrder: saved };
  }

  /**
   * A full snapshot that resends the same line, fee, coupon, tax, and total
   * values is a non-financial edit. Customer and note changes keep the saved
   * transaction amounts and do not run tax or total calculations.
   */
  private financialSnapshotMatches(store: StoreOrderEntity, payload: Record<string, unknown>): boolean {
    const incomingLines = Array.isArray(payload.line_items) ? payload.line_items : payload.items;
    if (!Array.isArray(incomingLines) || !incomingLines.length) return false;
    if (this.lineMoneySignature(store.lineItems) !== this.lineMoneySignature(incomingLines)) return false;
    if (payload.fee_lines !== undefined && this.namedMoneySignature(store.feeLines, 'name', 'fee_name') !== this.namedMoneySignature(payload.fee_lines, 'name', 'fee_name')) {
      return false;
    }
    if (payload.coupon_lines !== undefined && this.namedMoneySignature(store.couponLines, 'code') !== this.namedMoneySignature(payload.coupon_lines, 'code')) {
      return false;
    }
    if (payload.tax_lines !== undefined && this.taxMoneySignature(store.taxLines) !== this.taxMoneySignature(payload.tax_lines)) {
      return false;
    }
    if (payload.total !== undefined && this.moneyKey(payload.total) !== this.moneyKey(store.total)) return false;
    if (payload.total_tax !== undefined && this.moneyKey(payload.total_tax) !== this.moneyKey(store.taxTotal)) return false;
    const incomingTip = payload.tipAmount ?? payload.tip_amount;
    if (incomingTip !== undefined && this.moneyKey(incomingTip) !== this.moneyKey(store.tipAmount)) return false;
    const storedPayload = (store.requestPayload || {}) as Record<string, unknown>;
    const incomingShipping = payload.shipping_total ?? payload.shippingTotal;
    if (incomingShipping !== undefined) {
      const storedShipping = storedPayload.shipping_total ?? storedPayload.shippingTotal ?? 0;
      if (this.moneyKey(incomingShipping) !== this.moneyKey(storedShipping)) return false;
    }
    return true;
  }

  private moneyKey(value: unknown): string {
    const amount = Number(value ?? 0);
    return Number.isFinite(amount) ? amount.toFixed(2) : '';
  }

  private lineMoneySignature(lines: unknown): string {
    if (!Array.isArray(lines)) return '';
    return lines.map((raw) => {
      const line = raw as Record<string, unknown>;
      return [
        line.product_id ?? line.productId ?? '',
        this.moneyKey(line.quantity),
        this.moneyKey(line.subtotal ?? line.total),
        this.moneyKey(line.total ?? line.subtotal),
        this.moneyKey(line.subtotal_tax),
        this.moneyKey(line.total_tax),
      ].join(':');
    }).join('|');
  }

  private namedMoneySignature(lines: unknown, ...nameKeys: string[]): string {
    if (!Array.isArray(lines)) return '';
    return lines.map((raw) => {
      const line = raw as Record<string, unknown>;
      const name = nameKeys.map((key) => line[key]).find((value) => value !== undefined && value !== null) ?? '';
      return `${String(name).trim().toLowerCase()}:${this.moneyKey(line.discount ?? line.total ?? line.amount)}`;
    }).join('|');
  }

  private taxMoneySignature(lines: unknown): string {
    if (!Array.isArray(lines)) return '';
    return lines.map((raw) => {
      const line = raw as Record<string, unknown>;
      return `${this.moneyKey(line.rate_percent)}:${this.moneyKey(line.tax_total)}:${this.moneyKey(line.shipping_tax_total)}`;
    }).join('|');
  }

  async replaceOrderSnapshot(
    orderReference: string,
    source: Record<string, unknown>,
    scope: { storeId?: string; merchantId?: string } = {},
  ) {
    if (!this.isDbConnected || !this.dataSource || !this.storeOrderRepo) {
      throw new ServiceUnavailableException('Order database is unavailable; the order was not updated');
    }
    const current = await this.getOrderByReference(orderReference);
    if (!current?.storeOrder) throw new BadRequestException(`Order '${orderReference}' was not found`);
    if (scope.storeId && current.order.storeId !== scope.storeId) {
      throw new BadRequestException(`Order '${orderReference}' does not belong to store '${scope.storeId}'`);
    }
    if (scope.merchantId && current.order.merchantId !== scope.merchantId) {
      throw new BadRequestException(`Order '${orderReference}' does not belong to merchant '${scope.merchantId}'`);
    }

    const payload: any = JSON.parse(JSON.stringify(source || {}));
    const sourceItems = Array.isArray(payload.line_items) ? payload.line_items : payload.items;
    if (!Array.isArray(sourceItems) || !sourceItems.length) {
      throw new BadRequestException('line_items with at least 1 item are required to replace an order');
    }
    const metadata = Array.isArray(payload.meta_data) ? payload.meta_data : [];
    const metaValue = (key: string) => metadata.find((entry: any) => entry?.key === key)?.value;
    let items: OrderItemEntity[] = sourceItems.map((item: any, index: number) => {
      const quantity = Number(item?.quantity || 1);
      const lineTotal = Number(item?.total ?? item?.subtotal ?? item?.totalPrice ?? 0);
      return {
        id: String(item?.id || `ITEM-${current.order.id}-${index + 1}`),
        orderId: current.order.id,
        productId: String(item?.product_id ?? item?.productId ?? ''),
        productName: String(item?.name || item?.productName || 'Sales Item'),
        quantity,
        unitPrice: item?.unitPrice !== undefined ? Number(item.unitPrice) : (quantity ? lineTotal / quantity : 0),
        totalPrice: lineTotal,
        modifiers: Array.isArray(item?.meta_data) ? item.meta_data : item?.modifiers || [],
      };
    });
    const requestedStatus = String(payload.status || current.storeOrder.status || 'processing')
      .trim().toLowerCase().replace(/_/g, '-');
    const orderStatus = requestedStatus === 'completed'
      ? OrderStatus.COMPLETED
      : requestedStatus === 'refunded'
        ? OrderStatus.REFUNDED
        : requestedStatus === 'cancelled' || requestedStatus === 'canceled'
          ? OrderStatus.CANCELLED
          : OrderStatus.CREATED;
    const paymentMethodText = String(payload.payment_method || current.storeOrder.paymentMethod || 'cash').toUpperCase();
    const orderData: any = {
      storeId: current.order.storeId,
      merchantId: current.order.merchantId,
      deviceId: String(metaValue('pos_device_id') ?? metaValue('_pos_device_id') ?? current.storeOrder.deviceId ?? '').trim() || undefined,
      shiftId: String(metaValue('shift_id') ?? '').trim()
        || String(current.storeOrder.shiftId || '').trim()
        || undefined,
      localShiftId: String(metaValue('local_shift_id') ?? '').trim()
        || String(current.storeOrder.localShiftId || '').trim()
        || undefined,
      clientOrderId: String(metaValue('_pos_client_order_id') ?? current.storeOrder.clientOrderId ?? '').trim() || undefined,
      offline: Boolean(payload.offline ?? current.storeOrder.offline),
      metadata,
      requestPayload: payload,
      items: items.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
        modifiers: item.modifiers,
      })),
      customerName: payload.customerName ?? current.order.customerName,
      customerPhone: payload.customerPhone ?? current.order.customerPhone,
      orderType: payload.orderType ?? current.order.orderType,
      paymentMethod: paymentMethodText.includes('CARD') ? PaymentMethod.CARD
        : paymentMethodText.includes('UPI') ? PaymentMethod.UPI
          : paymentMethodText.includes('CREDIT') ? PaymentMethod.STORE_CREDIT
            : PaymentMethod.CASH,
      paymentStatus: payload.set_paid === false ? PaymentStatus.PENDING : PaymentStatus.PAID,
      orderStatus,
      tipAmount: Number(payload.tipAmount ?? payload.tip_amount ?? current.order.tipAmount ?? 0),
      currency: current.storeOrder.currency,
      timezone: current.storeOrder.timezone,
      payments: Array.isArray(payload.payments) ? payload.payments : [],
    };
    const preserveFinancials = this.financialSnapshotMatches(current.storeOrder, payload);
    let replacement: StoreOrderEntity;
    if (preserveFinancials) {
      items = this.itemsFromStore(current.storeOrder);
      replacement = {
        ...current.storeOrder,
        customerName: orderData.customerName,
        customerPhone: orderData.customerPhone,
        orderType: orderData.orderType,
        paymentMethodCode: orderData.paymentMethod,
        paymentStatus: orderData.paymentStatus,
        requestPayload: payload,
        orderStatus,
        paymentMethod: payload.payment_method ? String(payload.payment_method) : current.storeOrder.paymentMethod,
        paymentMethodTitle: payload.payment_method_title
          ? String(payload.payment_method_title)
          : current.storeOrder.paymentMethodTitle,
        status: requestedStatus,
        metaData: metadata,
        updatedAt: new Date(),
      };
    } else {
      await this.enrichWooCommerceCreateOrder(orderData, payload);
      items = (orderData.items || []).map((item: any, index: number) => ({
        id: String(sourceItems[index]?.id || `ITEM-${current.order.id}-${index + 1}`),
        orderId: current.order.id,
        productId: String(item.productId ?? ''),
        productName: String(item.productName || 'Sales Item'),
        quantity: Number(item.quantity || 1),
        unitPrice: Number(item.unitPrice || 0),
        totalPrice: Number(item.totalPrice || 0),
        modifiers: Array.isArray(item.modifiers) ? item.modifiers : [],
      }));
      replacement = this.buildStoreOrder(current.order.id, orderData, payload);
    }
    replacement.id = current.storeOrder.id;
    replacement.orderNumber = current.storeOrder.orderNumber;
    replacement.createdAt = current.storeOrder.createdAt;
    replacement.statusHistory = Array.isArray(current.storeOrder.statusHistory)
      ? [...current.storeOrder.statusHistory]
      : [];
    if (orderStatus === OrderStatus.CANCELLED) this.ensureShiftOrderMetadata(replacement);

    const previousStatus = String(current.order.orderStatus);
    if (previousStatus !== String(orderStatus)) {
      replacement.statusHistory.push({
        id: `HST-${randomUUID()}`,
        orderId: current.order.id,
        fromStatus: previousStatus,
        toStatus: String(orderStatus),
        changedBy: 'POS System',
        reason: 'Full order snapshot updated',
        createdAt: new Date(),
      });
    }
    const replacementOrder: OrderEntity = {
      ...current.order,
      shiftId: replacement.shiftId,
      localShiftId: replacement.localShiftId,
      clientOrderId: replacement.clientOrderId,
      offline: replacement.offline,
      metadata,
      requestPayload: payload,
      customerName: replacement.customerName,
      customerPhone: replacement.customerPhone,
      orderType: orderData.orderType,
      paymentMethod: orderData.paymentMethod,
      paymentStatus: orderData.paymentStatus,
      subtotal: replacement.subtotal,
      taxAmount: replacement.taxTotal,
      discountAmount: replacement.discountTotal,
      tipAmount: replacement.tipAmount,
      totalAmount: replacement.total,
      orderStatus,
      updatedAt: new Date(),
    };
    const paymentRows = this.buildStorePosPaymentRows(
      current.order.id,
      replacementOrder,
      orderData,
      payload,
      replacement,
    );

    const saved = await this.dataSource.transaction(async manager => {
      const repository = manager.getRepository(StoreOrderEntity);
      const persisted = await repository.save(repository.create(replacement));
      await this.recordCustomDiscountUsage(
        manager,
        persisted.storeId,
        persisted.orderId,
        persisted.paymentStatus as PaymentStatus,
        persisted.orderStatus as OrderStatus,
        persisted.status,
        persisted.couponLines,
        persisted.metaData,
        persisted.lineItems,
      );
      await this.saveLineItems(manager, current.order.id, items, true);
      const preservedCardCharges = await this.gatewayCardSnapshots(manager, current.order.id);
      await manager.query(
        `DELETE FROM public.store_pos_payments
          WHERE order_id = $1::uuid AND entry_type = 'payment'`,
        [current.order.id],
      );
      if (paymentRows.length) {
        await manager.query(
          `INSERT INTO public.store_pos_payments (
             order_id, merchant_id, store_id, local_id, client_order_id, device_id,
             shift_id, user_id, payment_type, payment_method, payment_method_title,
             amount, order_total, remaining, refundable_remaining, change_amount, refund_amount,
             currency, status, entry_type, provider, provider_transaction_id, payment_at, metadata
           ) VALUES ${paymentRows.map((_, index) => {
             const offset = index * 24;
             return `(${Array.from({ length: 24 }, (_value, column) => `$${offset + column + 1}`).join(', ')})`;
           }).join(', ')}`,
          paymentRows.flat(),
        );
      }
      await this.restoreGatewayCardSnapshots(manager, current.order.id, preservedCardCharges);
      await this.collapseDuplicateCardTenders(manager, current.order.id);
      await manager.query('DELETE FROM public.store_orders_meta WHERE order_id = $1::uuid', [current.order.id]);
      await this.saveStoreOrderMeta(manager, current.order.id, replacement.metaData);
      if (previousStatus !== String(orderStatus)) {
        await this.saveStatusHistory(
          manager,
          replacement.statusHistory[replacement.statusHistory.length - 1] as OrderStatusHistoryEntity,
        );
      }
      return persisted;
    });
    const order = this.projectOrder(saved);
    await this.cacheOrder(order);
    if (this.loyaltyPaymentVoid) {
      await this.loyaltyPaymentVoid({
        merchantId: saved.merchantId,
        storeId: saved.storeId,
        orderId: saved.orderId,
      });
    }
    await this.notifyLoyaltyCompleted({
      merchantId: saved.merchantId,
      storeId: saved.storeId,
      orderId: saved.orderId,
    }, saved.status, saved.orderStatus, saved.paymentStatus);
    return { order, items: this.itemsFromStore(saved), storeOrder: saved };
  }

  async getOrderStatusCounts(criteria: {
    merchantId?: string;
    storeId?: string;
    page: number;
    perPage: number;
    statuses: string[];
    createdVia?: string;
    author?: string;
    after?: Date;
    before?: Date;
    orderBy?: 'created' | 'modified';
  }): Promise<{ total: number; statusCounts: Record<string, number> }> {
    if (!this.isDbConnected || !this.dataSource || !this.storeOrderRepo) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    const statuses = criteria.statuses.length ? criteria.statuses : null;
    const createdVia = criteria.createdVia?.trim().toLowerCase() || null;
    const author = criteria.author?.trim() || null;
    const merchantId = criteria.merchantId || null;
    const storeId = criteria.storeId || null;
    const params: unknown[] = [merchantId, storeId, statuses, createdVia, author, criteria.after || null, criteria.before || null];
    const effectiveStatus = `CASE
      WHEN upper(COALESCE(sale.order_status, '')) = 'REFUNDED'
        OR lower(COALESCE(sale.status, '')) = 'refunded'
        OR upper(COALESCE(sale.payment_status, '')) = 'REFUNDED'
        OR (sale.total > 0 AND payment_state.refunded_amount >= sale.total - 0.005)
        THEN 'refunded'
      WHEN upper(COALESCE(sale.order_status, '')) = 'CANCELLED'
        OR lower(COALESCE(sale.status, '')) = 'cancelled'
        OR lower(COALESCE(sale.request_payload->>'status', '')) = 'cancelled'
        THEN 'cancelled'
      WHEN payment_state.refunded_amount > 0
        OR upper(COALESCE(sale.order_status, '')) = 'PARTIAL_REFUND'
        OR lower(COALESCE(sale.status, '')) IN ('partial-refund', 'partially-refunded')
        THEN 'partial-refund'
      WHEN upper(COALESCE(sale.order_status, '')) = 'COMPLETED'
        OR lower(COALESCE(sale.status, '')) = 'completed'
        OR lower(COALESCE(sale.request_payload->>'status', '')) = 'completed'
        THEN 'completed'
      WHEN NULLIF(sale.status, '') IS NOT NULL THEN lower(sale.status)
      ELSE 'processing'
    END`;
    const where = `
      FROM public.store_orders AS sale
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(payment.refund_amount), 0)::numeric AS refunded_amount
          FROM public.store_pos_payments AS payment
         WHERE payment.order_id = sale.order_id
           AND payment.entry_type = 'payment'
           AND payment.is_void = false
           AND payment.deleted_at IS NULL
           AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled')
      ) AS payment_state ON true
      WHERE ($1::uuid IS NULL OR sale.merchant_id = $1::uuid)
        AND ($2::uuid IS NULL OR sale.store_id = $2::uuid)
        AND (
          $3::text[] IS NULL
          OR (${effectiveStatus}) = ANY($3::text[])
        )
        AND (
          $4::text IS NULL
          OR lower(COALESCE(
            NULLIF(sale.request_payload->>'created_via', ''),
            NULLIF((
              SELECT entry->>'value'
              FROM jsonb_array_elements(COALESCE(sale.meta_data, '[]'::jsonb)) AS entry
              WHERE entry->>'key' IN ('order_created_via', 'created_via')
              LIMIT 1
            ), ''),
            'rest-api'
          )) = $4
        )
        AND (
          $5::text IS NULL
          OR COALESCE(
            NULLIF(sale.placed_by, ''),
            NULLIF((
              SELECT entry->>'value'
              FROM jsonb_array_elements(COALESCE(sale.meta_data, '[]'::jsonb)) AS entry
              WHERE entry->>'key' IN ('_wc_order_created_by', 'pos_placed_by', 'author')
              LIMIT 1
            ), ''),
            NULLIF(sale.request_payload->>'author', '')
          ) = $5
        )
        AND ($6::timestamptz IS NULL OR sale.updated_at >= $6::timestamptz)
        AND ($7::timestamptz IS NULL OR sale.updated_at <= $7::timestamptz)
    `;
    try {
        // Match the Orders screen's CREATED -> Pending Payment label without
        // reclassifying cancelled, completed or refunded orders as pending.
        const screenStatus = `CASE
          WHEN (${effectiveStatus}) IN ('completed','cancelled','refunded','partial-refund') THEN (${effectiveStatus})
          WHEN upper(COALESCE(sale.order_status,''))='CREATED' THEN 'pending'
          ELSE (${effectiveStatus}) END`;
        const counts: Array<{ status: string; total: number }> = await this.dataSource.query(
          `SELECT (${screenStatus}) AS status, COUNT(*)::int AS total ${where} GROUP BY 1`,
          params.map((value, index) => index === 2 ? null : value),
        );
        const statusCounts: Record<string, number> = { completed: 0, pending: 0, cancelled: 0, refunded: 0, partial_refund: 0 };
        let total = 0;
        for (const row of counts) {
          const count = Number(row.total);
          statusCounts[row.status.replace(/-/g, '_')] = count;
          if (!statuses || statuses.includes(row.status)) total += count;
        }
        return { total, statusCounts };
    } catch (error: unknown) {
      if (error instanceof QueryFailedError && (error as { driverError?: { code?: string } }).driverError?.code === '22P02') {
        throw new BadRequestException('x-merchant-id and x-store-id must be UUIDs');
      }
      throw error;
    }
  }

  async getAdminOrderCounts(storeId: string | undefined, startDate?: string, endDate?: string) {
    if (!storeId?.trim()) throw new BadRequestException('store_id or x-store-id is required');
    for (const value of [startDate,endDate]) {
      if (value !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value)) throw new BadRequestException('Dates must be valid YYYY-MM-DD values');
    }
    if (endDate && !startDate) throw new BadRequestException('start_date is required with end_date');
    if (startDate && endDate && endDate < startDate) throw new BadRequestException('end_date must not be before start_date');
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    return this.dataSource.transaction('REPEATABLE READ', async manager => {
      const [store] = await manager.query('SELECT store_name FROM public.stores WHERE id::text=$1 AND COALESCE(is_deleted,false)=false', [storeId.trim()]);
      if (!store) throw new NotFoundException('Store not found');
      const params = [storeId.trim(),startDate || null,endDate || startDate || null];
      const orders = await manager.query(
        `SELECT order_id,status,total,line_items FROM public.store_orders WHERE store_id::text=$1
         AND ($2::date IS NULL OR (created_at AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date)`, params,
      );
      const payments = await manager.query(
        `SELECT payment_method,amount,status,change_amount,refund_amount,entry_type,payment_type,is_void,metadata FROM public.store_pos_payments WHERE store_id::text=$1 AND deleted_at IS NULL
         AND ($2::date IS NULL OR (COALESCE(payment_at,created_at) AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date)`, params,
      );
      const refunds = await manager.query(
        `WITH refund_rows AS (
          SELECT (event->>'amount')::numeric AS amount,COALESCE((event->>'created_at')::timestamptz,p.created_at) AS refunded_at
          FROM public.store_pos_payments p CROSS JOIN LATERAL jsonb_array_elements(COALESCE(p.metadata->'refund_history','[]'::jsonb)) event
          WHERE p.store_id::text=$1 AND p.entry_type='payment' AND p.deleted_at IS NULL AND p.is_void=false
          UNION ALL
          SELECT amount,created_at FROM public.store_pos_payments WHERE store_id::text=$1 AND entry_type='refund' AND deleted_at IS NULL AND is_void=false
            AND COALESCE(metadata->>'daily_refund_tracking','false') NOT IN ('true','1')
          UNION ALL
          SELECT p.refund_amount,COALESCE(p.updated_at,p.created_at) FROM public.store_pos_payments p WHERE p.store_id::text=$1 AND p.entry_type='payment'
            AND p.deleted_at IS NULL AND p.is_void=false AND p.refund_amount>0 AND jsonb_array_length(COALESCE(p.metadata->'refund_history','[]'::jsonb))=0
            AND NOT EXISTS (SELECT 1 FROM public.store_pos_payments r WHERE r.order_id=p.order_id AND r.store_id=p.store_id
              AND r.entry_type='refund' AND r.deleted_at IS NULL AND r.is_void=false)
        ) SELECT amount FROM refund_rows WHERE ($2::date IS NULL OR (refunded_at AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date)`,params,
      );
      const tables = await manager.query("SELECT to_regclass('public.store_product_categories') AS categories,to_regclass('public.store_product_items') AS products");
      const categories = tables[0]?.categories ? await manager.query(`SELECT jsonb_agg(payload || jsonb_build_object('id',id,'name',name,'slug',slug,'parent',COALESCE(parent::text,'0'))) AS payload FROM public.store_product_categories WHERE store_id::text=$1 AND COALESCE(is_deleted,false)=false`,[storeId.trim()]) : [];
      const products = tables[0]?.products ? await manager.query(
        `SELECT jsonb_agg(jsonb_build_object('id',id,'categories',payload->'categories')) AS payload
         FROM public.store_product_items s
         WHERE s.store_id::text=$1 AND COALESCE(s.is_deleted,false)=false`, [storeId.trim()],
      ) : [];
      return adminOrderCounts({ businessName: store.store_name, orders, payments, refunds, categories: categories.flatMap((row: any) => Array.isArray(row.payload) ? row.payload : []), products: products.flatMap((row: any) => Array.isArray(row.payload) ? row.payload : []) });
    });
  }

  async loyaltyRedemptionSettings(storeIds: string[]): Promise<Map<string, { points: number; amount: number }>> {
    if (!this.dataSource || !storeIds.length) return new Map();
    let rows: Array<{ store_id: string; configuration_value: Record<string, unknown> }>;
    try {
      rows = await this.dataSource.query(
      `SELECT DISTINCT ON (store_id) store_id::text AS store_id, configuration_value
         FROM public.store_pos_configurations
        WHERE store_id = ANY($1::uuid[]) AND configuration_name = 'store_loyalty'
        ORDER BY store_id, updated_at DESC NULLS LAST`,
      [storeIds],
      );
    } catch (error: unknown) {
      const code = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code === '42P01') return new Map();
      throw error;
    }
    return new Map(rows.map((row) => [row.store_id, {
      points: Number(row.configuration_value?.pinaka_loyalty_redeem_point) || 0,
      amount: Number(row.configuration_value?.pinaka_loyalty_redeem_amt) || 0,
    }]));
  }

  async listOrders(criteria: {
    merchantId?: string;
    storeId?: string;
    page: number;
    perPage: number;
    statuses: string[];
    createdVia?: string;
    author?: string;
    search?: string;
    customer?: string;
    createdAfter?: Date;
    after?: Date;
    before?: Date;
    orderBy?: 'created' | 'modified';
  }): Promise<{
    total: number;
    orders: Array<{
      order: OrderEntity;
      storeOrder: StoreOrderEntity | null;
      websiteOrderId?: number;
      items: OrderItemEntity[];
      products: Map<string, unknown>;
      refunds: Array<{ amount: unknown; metadata: Record<string, unknown> | null }>;
      effectiveStatus: string;
    }>;
  }> {
    if (!this.isDbConnected || !this.dataSource || !this.storeOrderRepo) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    const statuses = criteria.statuses.length ? criteria.statuses : null;
    const createdVia = criteria.createdVia?.trim().toLowerCase() || null;
    const author = criteria.author?.trim() || null;
    const merchantId = criteria.merchantId || null;
    const storeId = criteria.storeId || null;
    const params: unknown[] = [merchantId, storeId, statuses, createdVia, author, criteria.after || null, criteria.before || null, criteria.search || null, criteria.createdAfter || null, criteria.customer || null];
    const effectiveStatus = `CASE
      WHEN upper(COALESCE(sale.order_status, '')) = 'REFUNDED'
        OR lower(COALESCE(sale.status, '')) = 'refunded'
        OR upper(COALESCE(sale.payment_status, '')) = 'REFUNDED'
        OR (sale.total > 0 AND payment_state.refunded_amount >= sale.total - 0.005)
        THEN 'refunded'
      WHEN upper(COALESCE(sale.order_status, '')) = 'CANCELLED'
        OR lower(COALESCE(sale.status, '')) = 'cancelled'
        OR lower(COALESCE(sale.request_payload->>'status', '')) = 'cancelled'
        THEN 'cancelled'
      WHEN payment_state.refunded_amount > 0
        OR upper(COALESCE(sale.order_status, '')) = 'PARTIAL_REFUND'
        OR lower(COALESCE(sale.status, '')) IN ('partial-refund', 'partially-refunded')
        THEN 'partial-refund'
      WHEN upper(COALESCE(sale.order_status, '')) = 'COMPLETED'
        OR lower(COALESCE(sale.status, '')) = 'completed'
        OR lower(COALESCE(sale.request_payload->>'status', '')) = 'completed'
        THEN 'completed'
      WHEN NULLIF(sale.status, '') IS NOT NULL THEN lower(sale.status)
      ELSE 'processing'
    END`;
    const where = `
      FROM public.store_orders AS sale
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(payment.refund_amount), 0)::numeric AS refunded_amount
          FROM public.store_pos_payments AS payment
         WHERE payment.order_id = sale.order_id
           AND payment.entry_type = 'payment'
           AND payment.is_void = false
           AND payment.deleted_at IS NULL
           AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled')
      ) AS payment_state ON true
      WHERE ($1::uuid IS NULL OR sale.merchant_id = $1::uuid)
        AND ($2::uuid IS NULL OR sale.store_id = $2::uuid)
        AND (
          $3::text[] IS NULL
          OR (${effectiveStatus}) = ANY($3::text[])
        )
        AND (
          $4::text IS NULL
          OR lower(COALESCE(
            NULLIF(sale.request_payload->>'created_via', ''),
            NULLIF((
              SELECT entry->>'value'
              FROM jsonb_array_elements(COALESCE(sale.meta_data, '[]'::jsonb)) AS entry
              WHERE entry->>'key' IN ('order_created_via', 'created_via')
              LIMIT 1
            ), ''),
            'rest-api'
          )) = $4
        )
        AND (
          $5::text IS NULL
          OR COALESCE(
            NULLIF(sale.placed_by, ''),
            NULLIF((
              SELECT entry->>'value'
              FROM jsonb_array_elements(COALESCE(sale.meta_data, '[]'::jsonb)) AS entry
              WHERE entry->>'key' IN ('_wc_order_created_by', 'pos_placed_by', 'author')
              LIMIT 1
            ), ''),
            NULLIF(sale.request_payload->>'author', '')
          ) = $5
        )
        AND ($6::timestamptz IS NULL OR sale.updated_at >= $6::timestamptz)
        AND ($7::timestamptz IS NULL OR sale.updated_at <= $7::timestamptz)
        AND ($8::text IS NULL OR sale.order_number ILIKE '%' || $8::text || '%'
          OR sale.client_order_id ILIKE '%' || $8::text || '%'
          OR sale.customer_name ILIKE '%' || $8::text || '%')
        AND ($9::timestamptz IS NULL OR sale.created_at >= $9::timestamptz)
        AND ($10::text IS NULL OR sale.customer_name = $10::text)
    `;
    let countRows: Array<{ total?: number }>;
    let idRows: Array<{ id: string; effective_status: string }>;
    try {
      countRows = await this.dataSource.query(`SELECT COUNT(*)::int AS total ${where}`, params);
      const orderColumn = criteria.orderBy === 'modified' ? 'sale.updated_at' : 'sale.created_at';
      idRows = await this.dataSource.query(
        `SELECT sale.order_id AS id, (${effectiveStatus}) AS effective_status
           ${where}
          ORDER BY ${orderColumn} DESC, sale.order_id DESC
          LIMIT $11 OFFSET $12`,
        [...params, criteria.perPage, (criteria.page - 1) * criteria.perPage],
      );
    } catch (error: unknown) {
      if (error instanceof QueryFailedError && (error as { driverError?: { code?: string } }).driverError?.code === '22P02') {
        throw new BadRequestException('x-merchant-id and x-store-id must be UUIDs');
      }
      throw error;
    }
    const total = Number(countRows[0]?.total || 0);
    const ids = idRows.map((row) => row.id);
    const effectiveStatusById = new Map(idRows.map((row) => [row.id, row.effective_status]));
    if (!ids.length) return { total, orders: [] };
    const storeOrders = await this.storeOrderRepo.find({ where: { orderId: In(ids) } });
    await this.applyStoredOrderMeta(storeOrders);
    const websiteOrderRows: Array<{ order_id: string; meta_value: unknown }> = await this.dataSource.query(
      `SELECT order_id::text AS order_id, meta_value
       FROM public.store_orders_meta
       WHERE order_id = ANY($1::uuid[]) AND meta_key = 'woocommerce_order_id'`,
      [ids],
    );
    const websiteOrderIdByOrder = new Map(websiteOrderRows.map((row) => [row.order_id, Number(row.meta_value)]));
    const refundRows: Array<{
      order_id: string;
      amount: unknown;
      metadata: Record<string, unknown> | null;
    }> = await this.dataSource.query(
      `SELECT payment.order_id::text AS order_id,
              refund_event->>'amount' AS amount,
              refund_event AS metadata,
              COALESCE((refund_event->>'created_at')::timestamptz, payment.created_at) AS refunded_at
         FROM public.store_pos_payments AS payment
         CROSS JOIN LATERAL jsonb_array_elements(
           COALESCE(payment.metadata->'refund_history', '[]'::jsonb)
         ) AS refund_event
        WHERE payment.order_id = ANY($1::uuid[])
          AND payment.entry_type = 'payment'
          AND payment.is_void = false
          AND payment.deleted_at IS NULL
          AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled')
        UNION ALL
       SELECT order_id::text, amount::text, metadata, created_at
         FROM public.store_pos_payments
        WHERE order_id = ANY($1::uuid[])
          AND entry_type = 'refund' AND is_void = false AND deleted_at IS NULL
          AND lower(COALESCE(status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
          AND COALESCE(metadata->>'daily_refund_tracking', 'false') <> 'true'
        ORDER BY refunded_at ASC`,
      [ids],
    );
    const storeOrdersById = new Map(storeOrders.map((storeOrder) => [storeOrder.orderId, storeOrder]));
    const rows = ids.flatMap((id) => {
      const storeOrder = storeOrdersById.get(id);
      if (!storeOrder) return [];
      return [{
        order: this.projectOrder(storeOrder),
        storeOrder,
        websiteOrderId: websiteOrderIdByOrder.get(id),
        items: this.itemsFromStore(storeOrder),
        effectiveStatus: effectiveStatusById.get(id) || 'processing',
        refunds: refundRows
          .filter((refund) => refund.order_id === id)
          .map(({ amount, metadata }) => ({ amount, metadata })),
      }];
    });
    const products = await this.catalogProducts(rows);
    return { total, orders: rows.map((row) => ({ ...row, products })) };
  }

  private normalizeCustomItemQuantity(
    line: any,
    places: number,
  ): { applied: boolean; quantity: number } {
    const quantity = Number(line?.quantity || 1);
    const safeQuantity = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
    if (String(line?.type || '').trim().toLowerCase() !== 'custom') {
      return { applied: false, quantity: safeQuantity };
    }
    // The POS sends subtotal and total as the full line amount (unit price × quantity),
    // the same way a normal product line does. Multiplying by quantity again turns 30 into 90.
    if (line.unit_price === undefined && line.unitPrice === undefined && line.price === undefined) {
      const lineSubtotal = Number(line.subtotal ?? line.total ?? 0);
      if (Number.isFinite(lineSubtotal)) {
        line.unit_price = (lineSubtotal / safeQuantity).toFixed(places);
      }
    }
    return { applied: false, quantity: safeQuantity };
  }

  private async catalogProducts(
    rows: Array<{ order: OrderEntity; storeOrder: StoreOrderEntity | null; items: OrderItemEntity[] }>,
  ): Promise<Map<string, unknown>> {
    const products = new Map<string, unknown>();
    if (!this.dataSource) return products;
    const idsByStore = new Map<string, Set<string>>();
    rows.forEach((row) => {
      const ids = idsByStore.get(row.order.storeId) ?? new Set<string>();
      const lines = Array.isArray(row.storeOrder?.lineItems) && row.storeOrder.lineItems.length
        ? row.storeOrder.lineItems
        : row.items;
      lines.forEach((line) => {
        const record = line as { product_id?: unknown; productId?: unknown };
        const productId = String(record?.product_id ?? record?.productId ?? '').trim();
        if (productId) ids.add(productId);
      });
      if (ids.size) idsByStore.set(row.order.storeId, ids);
    });
    for (const [storeId, ids] of idsByStore) {
      let found: Array<{ id?: string; product?: unknown }> = [];
      try {
        found = await this.dataSource.query(
          `SELECT catalog.id::text AS id, catalog.payload || jsonb_build_object('id', catalog.id) AS product
           FROM public.store_product_items AS catalog
           WHERE catalog.store_id = $1::uuid
             AND COALESCE(catalog.is_deleted, false) = false
             AND catalog.id::text = ANY($2::text[])`,
          [storeId, [...ids]],
        );
      } catch (error: unknown) {
        const code = error && typeof error === 'object'
          ? (error as { driverError?: { code?: string } }).driverError?.code
          : undefined;
        if (code === '42P01' || code === '42703' || code === '22P02') continue;
        throw error;
      }
      found.forEach((row) => {
        if (row.id && row.product) products.set(`${storeId}:${row.id}`, row.product);
      });
    }
    return products;
  }

  async findStoreCoupon(
    storeId: string,
    code: string,
    includeDeleted = false,
  ): Promise<Record<string, unknown> | null> {
    const normalized = String(code || '').trim();
    if (!this.dataSource || !normalized) return null;
    try {
      const activeCouponFilter = includeDeleted
        ? ''
        : 'AND deleted_at IS NULL';
      const rows = await this.dataSource.query(
        `SELECT code, amount, discount_type, date_expires, individual_use,
                product_ids, excluded_product_ids, usage_limit, usage_count,
                usage_limit_per_user, minimum_amount, maximum_amount,
                email_restrictions, used_by, exclude_sale_items
         FROM public.store_coupons
         WHERE store_id = $1::uuid
           AND lower(code) = lower($2)
           ${activeCouponFilter}
         LIMIT 1`,
        [storeId, normalized],
      );
      return rows[0] ?? null;
    } catch (error: unknown) {
      const postgresCode = error instanceof QueryFailedError
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (postgresCode === '42P01' || postgresCode === '42703') return null;
      if (postgresCode === '22P02') throw new BadRequestException('storeId must be a UUID');
      throw error;
    }
  }

  async listStoreCoupons(storeId: string): Promise<Record<string, unknown>[]> {
    if (!this.dataSource || !storeId) return [];
    try {
      return await this.dataSource.query(
        `SELECT code, amount, discount_type, date_expires, individual_use,
                product_ids, excluded_product_ids, usage_limit, usage_count,
                usage_limit_per_user, minimum_amount, maximum_amount,
                email_restrictions, used_by, exclude_sale_items
         FROM public.store_coupons
         WHERE store_id = $1::uuid
           AND deleted_at IS NULL
         ORDER BY lower(code)
         LIMIT 500`,
        [storeId],
      );
    } catch (error: unknown) {
      const postgresCode = error instanceof QueryFailedError
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (postgresCode === '42P01' || postgresCode === '42703') return [];
      if (postgresCode === '22P02') throw new BadRequestException('storeId must be a UUID');
      throw error;
    }
  }

  async getOrderDetails(id: string, storeId?: string) {
    const key = String(id || '').trim();
    if (!key) return null;
    if (!this.isDbConnected || !this.storeOrderRepo) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    const scopedStore = storeId?.trim() || undefined;
    if (this.isUuid(key)) {
      const byId = await this.getOrderById(key);
      if (byId && (!scopedStore || byId.order.storeId === scopedStore)) {
        return { order: byId.order, items: byId.items, storeOrder: byId.storeOrder };
      }
    }
    let matches: StoreOrderEntity[] = [];
    try {
      matches = await this.storeOrderRepo.find({
        where: scopedStore
          ? { clientOrderId: key, storeId: scopedStore }
          : { clientOrderId: key },
        order: { createdAt: 'DESC' },
        take: 1,
      });
    } catch (error: unknown) {
      if (error instanceof QueryFailedError && (error as { driverError?: { code?: string } }).driverError?.code === '22P02') {
        throw new BadRequestException('storeId must be a UUID');
      }
      throw error;
    }
    const match = matches[0];
    if (!match) return null;
    await this.applyStoredOrderMeta([match]);
    return {
      order: this.projectOrder(match),
      items: this.itemsFromStore(match),
      storeOrder: match,
    };
  }

  async getOrderRefunds(orderId: string): Promise<Array<{ amount: unknown; metadata: Record<string, unknown> | null }>> {
    if (!this.dataSource) return [];
    return this.dataSource.query(
      `SELECT refund_event->>'amount' AS amount, refund_event AS metadata
         FROM public.store_pos_payments AS payment
         CROSS JOIN LATERAL jsonb_array_elements(COALESCE(payment.metadata->'refund_history', '[]'::jsonb)) AS refund_event
        WHERE payment.order_id = $1::uuid AND payment.entry_type = 'payment'
          AND payment.is_void = false AND payment.deleted_at IS NULL
          AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled')
       UNION ALL
       SELECT amount::text, metadata FROM public.store_pos_payments
        WHERE order_id = $1::uuid AND entry_type = 'refund'
          AND is_void = false AND deleted_at IS NULL
          AND lower(COALESCE(status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
          AND COALESCE(metadata->>'daily_refund_tracking', 'false') <> 'true'`,
      [orderId],
    );
  }

  private isUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }

  async getOrdersByStore(storeId: string): Promise<OrderEntity[]> {
    if (this.isDbConnected && this.storeOrderRepo) {
      const rows = await this.storeOrderRepo.find({ where: { storeId }, order: { createdAt: 'DESC' } });
      await this.applyStoredOrderMeta(rows);
      return rows.map((row) => this.projectOrder(row));
    }
    return this.inMemoryOrders.filter(order => order.storeId === storeId);
  }

  async getStorePosPayments(storeId: string) {
    if (!this.isDbConnected || !this.dataSource) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }

    try {
      return await this.dataSource.query(
        `SELECT
         payment.id,
         payment.order_id,
         store_sale.order_number,
         payment.merchant_id,
         payment.store_id,
         payment.local_id,
         payment.client_order_id,
         payment.device_id,
         payment.shift_id,
         attribution.placed_by,
         employee_name.name AS placed_by_name,
         COALESCE(
           payment.user_id,
           store_sale.placed_by,
           payment.metadata->>'pos_placed_by',
           (
             SELECT item->>'value'
             FROM jsonb_array_elements(COALESCE(store_sale.meta_data, '[]'::jsonb)) AS item
             WHERE item->>'key' = 'pos_placed_by'
             LIMIT 1
           )
         ) AS user_id,
         payment.payment_type,
         payment.payment_method,
         COALESCE(payment.payment_method_title, store_sale.payment_method_title) AS payment_method_title,
         payment.amount,
         payment.order_total,
         payment.remaining,
         payment.remaining AS balance_amount,
         payment.refundable_remaining,
         payment.change_amount,
         payment.metadata->>'pos_change_returned' AS pos_change_returned,
         payment.refund_amount,
         payment.currency,
         payment.status,
         payment.entry_type,
         payment.provider,
         payment.provider_transaction_id,
         payment.payment_at
       FROM public.store_pos_payments AS payment
       LEFT JOIN public.store_orders AS store_sale ON store_sale.order_id = payment.order_id
         AND store_sale.store_id = payment.store_id AND store_sale.merchant_id = payment.merchant_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(
           NULLIF(btrim(store_sale.placed_by), ''),
           (SELECT NULLIF(btrim(item->>'value'), '')
            FROM jsonb_array_elements(COALESCE(store_sale.meta_data, '[]'::jsonb)) AS item
            WHERE item->>'key' IN ('_wc_order_created_by', 'pos_placed_by', 'author')
              AND NULLIF(btrim(item->>'value'), '') IS NOT NULL
            ORDER BY CASE WHEN item->>'key' = '_wc_order_created_by' THEN 0 ELSE 1 END
            LIMIT 1),
           NULLIF(btrim(store_sale.request_payload->>'author'), ''),
           NULLIF(btrim(payment.metadata->>'pos_placed_by'), ''),
           NULLIF(btrim(payment.user_id), '')
         ) AS placed_by
       ) AS attribution ON true
       LEFT JOIN LATERAL (
         SELECT NULLIF(btrim(concat_ws(' ', e.first_name, e.last_name)), '') AS name
         FROM public.employees AS e
         WHERE e.merchant_id = payment.merchant_id
           AND (e.id::text = attribution.placed_by OR e.user_id::text = attribution.placed_by
             OR e.employee_code = attribution.placed_by)
         ORDER BY CASE WHEN e.id::text = attribution.placed_by THEN 0
           WHEN e.user_id::text = attribution.placed_by THEN 1 ELSE 2 END, e.id
         LIMIT 1
       ) AS employee_name ON true
       WHERE payment.store_id = $1::uuid
         AND payment.deleted_at IS NULL
       ORDER BY payment.payment_at DESC, payment.created_at DESC`,
        [storeId],
      );
    } catch (error) {
      console.error('[Order Service] Failed to list store POS payments', {
        storeId,
        error,
      });
      throw error;
    }
  }

  private payLaterDateRange(filters: { quickFilter?: string; fromDate?: string; toDate?: string }): [string?, string?] {
    const quick = String(filters.quickFilter || '').trim().toLowerCase();
    const from = String(filters.fromDate || '').trim();
    const to = String(filters.toDate || '').trim();
    if (quick && !['select', 'all', 'today', 'daily', 'weekly', 'monthly'].includes(quick)) {
      throw new BadRequestException('quickFilter must be all, today, daily, weekly, or monthly');
    }
    if (quick && !['select', 'all'].includes(quick) && (from || to)) {
      throw new BadRequestException('Choose a quick filter or a date range, not both');
    }
    const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
    if (from && !validDate(from)) throw new BadRequestException('fromDate must use YYYY-MM-DD');
    if (to && !validDate(to)) throw new BadRequestException('toDate must use YYYY-MM-DD');
    let start = from || undefined;
    let end = to || undefined;
    const today = new Date().toISOString().slice(0, 10);
    if (quick === 'today' || quick === 'daily') start = end = today;
    if (quick === 'weekly') {
      const date = new Date(`${today}T00:00:00Z`);
      const offset = (date.getUTCDay() + 6) % 7;
      date.setUTCDate(date.getUTCDate() - offset);
      start = date.toISOString().slice(0, 10);
      end = today;
    }
    if (quick === 'monthly') {
      start = `${today.slice(0, 7)}-01`;
      end = today;
    }
    if (start && end && start > end) throw new BadRequestException('fromDate must not be after toDate');
    return [start, end];
  }

  private payLaterDateSql(start: string | undefined, end: string | undefined, startParam: number): { sql: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    if (start) {
      clauses.push(`sale.created_at >= $${startParam + params.length}::date`);
      params.push(start);
    }
    if (end) {
      clauses.push(`sale.created_at < ($${startParam + params.length}::date + interval '1 day')`);
      params.push(end);
    }
    return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
  }

  async listPayLaterCustomers(storeId: string) {
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    const rows = await this.dataSource.query(
      `SELECT sale.pay_later_user_id AS id,
              COALESCE(MAX(NULLIF(sale.customer_name, '')), 'Customer ' || sale.pay_later_user_id) AS name,
              MAX(NULLIF(sale.customer_phone, '')) AS phone,
              MAX(NULLIF(COALESCE(sale.request_payload->'billing'->>'email', sale.request_payload->'billing_address'->>'email'), '')) AS email,
              COUNT(*)::int AS total_orders,
              ROUND(SUM(COALESCE(NULLIF(sale.grand_total, 0), sale.total)), 2)::text AS order_total,
              ROUND(SUM(COALESCE(paid.total_paid, 0)), 2)::text AS total_paid,
              ROUND(SUM(GREATEST(0, COALESCE(NULLIF(sale.grand_total, 0), sale.total) - COALESCE(paid.total_paid, 0))), 2)::text AS balance_amount
         FROM public.store_orders AS sale
         LEFT JOIN LATERAL (
           SELECT SUM(payment.amount) AS total_paid
             FROM public.store_pos_payments AS payment
            WHERE payment.order_id = sale.order_id
              AND payment.entry_type = 'payment'
              AND payment.is_void = false
              AND payment.deleted_at IS NULL
              AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
         ) AS paid ON true
        WHERE sale.store_id = $1::uuid
          AND sale.pay_later = true
          AND NULLIF(btrim(sale.pay_later_user_id), '') IS NOT NULL
        GROUP BY sale.pay_later_user_id
        ORDER BY MAX(NULLIF(sale.customer_name, '')) ASC NULLS LAST, sale.pay_later_user_id ASC`,
      [storeId],
    );
    for (const row of rows) row.customer_type = 'paylater';
    const taggedCustomers = await this.dataSource.query(
      `SELECT customer.id, customer.name, customer.mobile AS phone, customer.email
         FROM public.store_customers AS customer
         JOIN public.store_customer_meta_data AS tag
           ON tag.customer_id = customer.id
          AND tag.meta_key = 'paylater'
          AND tag.meta_value #>> '{}' = '1'
        WHERE customer.store_id = $1::uuid
          AND customer.customer_role = 'paylater_user'
        ORDER BY customer.name ASC, customer.id ASC`,
      [storeId],
    );
    const listedIds = new Set(rows.map((row: { id: string }) => String(row.id)));
    const listedEmails = new Set(rows.map((row: { email?: string | null }) => String(row.email || '').trim().toLowerCase()).filter(Boolean));
    const listedPhones = new Set(rows.map((row: { phone?: string | null }) => String(row.phone || '').replace(/\D/g, '')).filter(Boolean));
    for (const customer of taggedCustomers) {
      const email = String(customer.email || '').trim().toLowerCase();
      const phone = String(customer.phone || '').replace(/\D/g, '');
      if (listedIds.has(String(customer.id)) || (email && listedEmails.has(email)) || (phone && listedPhones.has(phone))) continue;
      rows.push({
        id: customer.id,
        customer_type: 'paylater',
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
        total_orders: 0,
        order_total: '0.00',
        total_paid: '0.00',
        balance_amount: '0.00',
      });
      if (email) listedEmails.add(email);
      if (phone) listedPhones.add(phone);
    }
    return rows;
  }

  async assertPayLaterStoreAccess(storeId: string, merchantId?: string, scopedStoreId?: string): Promise<void> {
    if (scopedStoreId && scopedStoreId !== storeId) throw new ForbiddenException('This token is not scoped to the requested store');
    if (!merchantId) return;
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    const rows = await this.dataSource.query(
      `SELECT id FROM public.stores WHERE id = $1::uuid AND merchant_id = $2::uuid LIMIT 1`,
      [storeId, merchantId],
    );
    if (!rows.length) throw new ForbiddenException('This token cannot access the requested store');
  }

  async getPayLaterCustomerSummary(
    storeId: string,
    customerId: string,
    filters: { quickFilter?: string; fromDate?: string; toDate?: string },
  ) {
    const [start, end] = this.payLaterDateRange(filters);
    const orders: Array<Record<string, any>> = await this.listPayLaterCustomerOrders(storeId, customerId, start, end);
    const customerOrders: Array<Record<string, any>> = orders.length
      ? orders
      : await this.listPayLaterCustomerOrders(storeId, customerId);
    if (!customerOrders.length) throw new NotFoundException('Pay-later customer not found for this store');
    const first = customerOrders[0];
    const orderTotal = orders.reduce((sum, row) => sum + Number(row.total || 0), 0);
    const totalPaid = orders.reduce((sum, row) => sum + Number(row.total_paid || 0), 0);
    return {
      success: true,
      customer: { id: customerId, name: first.customer_name, phone: first.customer_phone, email: first.email },
      summary: {
        total_orders: orders.length,
        order_total: orderTotal,
        total_paid: totalPaid,
        balance_amount: Math.max(0, orderTotal - totalPaid),
      },
      orders,
    };
  }

  private async listPayLaterCustomerOrders(storeId: string, customerId: string, start?: string, end?: string) {
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    const date = this.payLaterDateSql(start, end, 3);
    return this.dataSource.query(
      `SELECT sale.order_id AS id,
              sale.order_number,
              sale.pay_later_user_id AS customer_id,
              sale.customer_name,
              sale.customer_phone,
              COALESCE(sale.request_payload->'billing'->>'email', sale.request_payload->'billing_address'->>'email') AS email,
              sale.created_at,
              CASE WHEN upper(COALESCE(sale.payment_status, '')) = 'PAID' THEN sale.status ELSE 'pending payment' END AS status,
              COALESCE(NULLIF(sale.grand_total, 0), sale.total)::text AS total,
              COALESCE(paid.total_paid, 0)::text AS total_paid,
              GREATEST(0, COALESCE(NULLIF(sale.grand_total, 0), sale.total) - COALESCE(paid.total_paid, 0))::text AS balance_amount,
              sale.currency
         FROM public.store_orders AS sale
         LEFT JOIN LATERAL (
           SELECT SUM(payment.amount) AS total_paid
             FROM public.store_pos_payments AS payment
            WHERE payment.order_id = sale.order_id
              AND payment.entry_type = 'payment'
              AND payment.is_void = false
              AND payment.deleted_at IS NULL
              AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
         ) AS paid ON true
        WHERE sale.store_id = $1::uuid
          AND sale.pay_later = true
          AND sale.pay_later_user_id = $2
          ${date.sql}
        ORDER BY sale.created_at DESC, sale.order_number DESC`,
      [storeId, customerId, ...date.params],
    );
  }

  async getPayLaterOrderDetails(storeId: string, customerId: string, orderId: string) {
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    const rows = await this.dataSource.query(
      `SELECT sale.order_id AS id, sale.order_number, sale.store_id, sale.merchant_id,
              sale.pay_later_user_id AS customer_id, sale.customer_name, sale.customer_phone,
              COALESCE(sale.request_payload->'billing'->>'email', sale.request_payload->'billing_address'->>'email') AS email,
              sale.status, sale.payment_status, sale.order_status, sale.created_at, sale.currency,
              COALESCE(NULLIF(sale.grand_total, 0), sale.total)::text AS total,
              COALESCE(sale.line_items, '[]'::jsonb) AS items,
              COALESCE(paid.total_paid, 0)::text AS total_paid,
              GREATEST(0, COALESCE(NULLIF(sale.grand_total, 0), sale.total) - COALESCE(paid.total_paid, 0))::text AS balance_amount
         FROM public.store_orders AS sale
         LEFT JOIN LATERAL (
           SELECT SUM(payment.amount) AS total_paid
             FROM public.store_pos_payments AS payment
            WHERE payment.order_id = sale.order_id
              AND payment.entry_type = 'payment'
              AND payment.is_void = false
              AND payment.deleted_at IS NULL
              AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
         ) AS paid ON true
        WHERE sale.store_id = $1::uuid AND sale.order_id = $2::uuid
          AND sale.pay_later = true AND sale.pay_later_user_id = $3
        LIMIT 1`,
      [storeId, orderId, customerId],
    );
    const order = rows[0];
    if (!order) throw new NotFoundException('Pay-later order not found for this customer and store');
    const paymentHistory = await this.dataSource.query(
      `SELECT payment.id AS payment_id, payment.payment_at, payment.payment_method,
              COALESCE(NULLIF(payment.payment_method_title, ''), payment.payment_method) AS method,
              payment.amount::text AS amount, payment.status, payment.is_void,
              payment.user_id AS received_by, payment.metadata,
              (payment.metadata->>'source' = 'pay_later_tickets') AS can_void
         FROM public.store_pos_payments AS payment
        WHERE payment.order_id = $1::uuid AND payment.entry_type = 'payment'
          AND payment.deleted_at IS NULL
        ORDER BY payment.payment_at ASC, payment.created_at ASC`,
      [orderId],
    );
    return {
      success: true,
      order,
      items: Array.isArray(order.items) ? order.items : [],
      payment_summary: {
        order_total: Number(order.total),
        total_paid: Number(order.total_paid),
        balance: Number(order.balance_amount),
      },
      payment_history: paymentHistory,
    };
  }

  async receivePayLaterPayment(storeId: string, orderId: string, amount: number, method: string, actor: string) {
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    const normalizedMethod = method.replace(/\s+/g, '_');
    const methodTitle = method === 'bank_transfer' ? 'Bank Transfer' : method.charAt(0).toUpperCase() + method.slice(1);
    const paymentId = await this.dataSource.transaction(async (manager) => {
      const orders = await manager.query(
        `SELECT sale.order_id, sale.merchant_id, sale.store_id, sale.pay_later_user_id,
                COALESCE(NULLIF(sale.grand_total, 0), sale.total)::numeric AS payable,
                sale.currency, sale.order_status, sale.status, sale.payment_status
           FROM public.store_orders AS sale
          WHERE sale.store_id = $1::uuid AND sale.order_id = $2::uuid AND sale.pay_later = true
          FOR UPDATE`,
        [storeId, orderId],
      );
      const order = orders[0];
      if (!order) throw new NotFoundException('Pay-later order not found for this store');
      if (String(order.order_status).toUpperCase() === 'CANCELLED') throw new ConflictException('Cancelled orders cannot receive payments');
      const totals = await manager.query(
        `SELECT COALESCE(SUM(payment.amount), 0)::numeric AS total_paid
           FROM public.store_pos_payments AS payment
          WHERE payment.order_id = $1::uuid AND payment.entry_type = 'payment'
            AND payment.is_void = false AND payment.deleted_at IS NULL
            AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')`,
        [orderId],
      );
      const paid = Number(totals[0]?.total_paid || 0);
      const payable = Number(order.payable || 0);
      const balance = Math.max(0, payable - paid);
      const roundedAmount = Math.round((amount + Number.EPSILON) * 100) / 100;
      if (roundedAmount - balance > 0.005) throw new BadRequestException(`Payment exceeds the remaining balance of ${balance.toFixed(2)}`);
      const remaining = Math.max(0, Math.round((balance - roundedAmount + Number.EPSILON) * 100) / 100);
      const metadata = JSON.stringify({
        source: 'pay_later_tickets',
        payment_category: 'paylater_payment',
        is_pay_later_payment: true,
        received_by: actor,
      });
      const inserted = await manager.query(
        `INSERT INTO public.store_pos_payments (
           order_id, merchant_id, store_id, local_id, client_order_id, device_id,
           shift_id, user_id, payment_type, payment_method, payment_method_title,
           amount, order_total, remaining, refundable_remaining, change_amount, refund_amount,
           currency, status, entry_type, is_void, payment_at, metadata
         )
         SELECT $1::uuid, $2::uuid, $3::uuid, 'tickets:' || gen_random_uuid()::text, sale.client_order_id,
                sale.device_id, sale.shift_id, $4, 'pos_payment'::public.store_pos_payment_type,
                $5, $6, $7::numeric, $8::numeric, $9::numeric, $7::numeric, 0, 0,
                sale.currency, 'completed', 'payment', false, now(), $10::jsonb
           FROM public.store_orders AS sale
          WHERE sale.order_id = $1::uuid
         RETURNING id::text AS id`,
        [orderId, order.merchant_id, storeId, actor.slice(0, 150), normalizedMethod, methodTitle,
          roundedAmount, payable, remaining, metadata],
      );
      const savedPaymentId = inserted[0]?.id;
      if (!savedPaymentId) throw new ServiceUnavailableException('Payment record was not saved');
      const newPaid = paid + roundedAmount;
      const complete = newPaid + 0.005 >= payable;
      const nextStatus = complete ? 'completed' : 'pending';
      const nextPaymentStatus = complete ? 'PAID' : 'PENDING';
      const nextOrderStatus = complete ? 'COMPLETED' : order.order_status;
      const history = JSON.stringify([{
        id: `HST-${randomUUID()}`,
        orderId,
        fromStatus: order.order_status || order.status || '',
        toStatus: nextOrderStatus,
        changedBy: actor,
        reason: complete ? 'Pay-later balance paid from Tickets' : 'Partial pay-later payment received from Tickets',
        createdAt: new Date().toISOString(),
      }]);
      await manager.query(
        `UPDATE public.store_orders
            SET status = $2::text::varchar,
                payment_status = $3,
                set_paid = $4,
                order_status = $5,
                request_payload = CASE
                  WHEN jsonb_typeof(request_payload) = 'object'
                    THEN jsonb_set(request_payload, '{status}', to_jsonb($2::text), true)
                  ELSE request_payload
                END,
                status_history = CASE WHEN jsonb_typeof(status_history) = 'array' THEN status_history ELSE '[]'::jsonb END || $6::jsonb,
                updated_at = now()
          WHERE order_id = $1::uuid`,
        [orderId, nextStatus, nextPaymentStatus, complete, nextOrderStatus, history],
      );
      await manager.query(
        `UPDATE public.store_pos_payments
            SET remaining = $2::numeric, updated_at = now()
          WHERE order_id = $1::uuid AND entry_type = 'payment' AND deleted_at IS NULL AND is_void = false`,
        [orderId, remaining],
      );
      return savedPaymentId;
    });
    const customerId = await this.getPayLaterCustomerId(storeId, orderId);
    const details = await this.getPayLaterOrderDetails(storeId, customerId, orderId);
    return { ...details, payment_id: paymentId };
  }

  private async getPayLaterCustomerId(storeId: string, orderId: string): Promise<string> {
    const rows = await this.dataSource!.query(
      `SELECT pay_later_user_id FROM public.store_orders WHERE store_id = $1::uuid AND order_id = $2::uuid AND pay_later = true LIMIT 1`,
      [storeId, orderId],
    );
    if (!rows[0]?.pay_later_user_id) throw new NotFoundException('Pay-later order not found for this store');
    return String(rows[0].pay_later_user_id);
  }

  async voidPayLaterPayment(storeId: string, orderId: string, paymentId: string, actor: string) {
    if (!this.isDbConnected || !this.dataSource) throw new ServiceUnavailableException('Order database is unavailable');
    await this.dataSource.transaction(async (manager) => {
      const orders = await manager.query(
        `SELECT order_id, order_status, status FROM public.store_orders
          WHERE store_id = $1::uuid AND order_id = $2::uuid AND pay_later = true FOR UPDATE`,
        [storeId, orderId],
      );
      const order = orders[0];
      if (!order) throw new NotFoundException('Pay-later order not found for this store');
      const result = await manager.query(
        `UPDATE public.store_pos_payments
            SET is_void = true, status = 'cancelled', deleted_at = now(), updated_at = now(),
                metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('voided_by', $3::text, 'voided_at', now())
          WHERE id = $1::uuid AND order_id = $2::uuid AND entry_type = 'payment'
            AND is_void = false AND deleted_at IS NULL
            AND metadata->>'source' = 'pay_later_tickets'
          RETURNING id`,
        [paymentId, orderId, actor],
      );
      if (!result.length) throw new NotFoundException('Active payment not found for this order');
      const totals = await manager.query(
        `SELECT COALESCE(NULLIF(sale.grand_total, 0), sale.total)::numeric AS payable,
                COALESCE(SUM(payment.amount) FILTER (
                  WHERE payment.entry_type = 'payment' AND payment.is_void = false AND payment.deleted_at IS NULL
                    AND lower(COALESCE(payment.status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
                ), 0)::numeric AS total_paid
           FROM public.store_orders AS sale
           LEFT JOIN public.store_pos_payments AS payment ON payment.order_id = sale.order_id
          WHERE sale.order_id = $1::uuid GROUP BY sale.order_id`,
        [orderId],
      );
      const payable = Number(totals[0]?.payable || 0);
      const paid = Number(totals[0]?.total_paid || 0);
      const remaining = Math.max(0, Math.round((payable - paid + Number.EPSILON) * 100) / 100);
      const complete = remaining <= 0.005;
      const nextStatus = complete ? 'completed' : 'pending';
      const nextPaymentStatus = complete ? 'PAID' : 'PENDING';
      const history = JSON.stringify([{
        id: `HST-${randomUUID()}`,
        orderId,
        fromStatus: order.order_status || order.status || '',
        toStatus: order.order_status || order.status || '',
        changedBy: actor,
        reason: 'Pay-later payment voided from Tickets',
        createdAt: new Date().toISOString(),
      }]);
      await manager.query(
        `UPDATE public.store_orders
            SET status = $2::text::varchar, payment_status = $3, set_paid = $4,
                request_payload = CASE
                  WHEN jsonb_typeof(request_payload) = 'object' THEN jsonb_set(request_payload, '{status}', to_jsonb($2::text), true)
                  ELSE request_payload END,
                status_history = CASE WHEN jsonb_typeof(status_history) = 'array' THEN status_history ELSE '[]'::jsonb END || $5::jsonb,
                updated_at = now()
          WHERE order_id = $1::uuid`,
        [orderId, nextStatus, nextPaymentStatus, complete, history],
      );
      await manager.query(
        `UPDATE public.store_pos_payments
            SET remaining = $2::numeric, updated_at = now()
          WHERE order_id = $1::uuid AND entry_type = 'payment' AND deleted_at IS NULL AND is_void = false`,
        [orderId, remaining],
      );
    });
    const customerId = await this.getPayLaterCustomerId(storeId, orderId);
    return this.getPayLaterOrderDetails(storeId, customerId, orderId);
  }

  async getRefundAmountContext(clientOrderId: string, merchantId: string, storeId: string) {
    if (!this.isDbConnected || !this.dataSource) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    let rows: Array<{ id: string }>;
    try {
      rows = await this.dataSource.query(
        `SELECT sale.order_id AS id
           FROM public.store_orders AS sale
          WHERE sale.merchant_id = $1::uuid
            AND sale.store_id = $2::uuid
            AND (
              sale.client_order_id = $3
              OR sale.order_id::text = $3
              OR sale.id::text = $3
              OR sale.order_number = $3
            )
          ORDER BY sale.created_at DESC
          LIMIT 1`,
        [merchantId, storeId, clientOrderId],
      );
    } catch (error: unknown) {
      if (error instanceof QueryFailedError && (error as { driverError?: { code?: string } }).driverError?.code === '22P02') {
        throw new BadRequestException('x-merchant-id and x-store-id must be UUIDs');
      }
      throw error;
    }
    if (!rows[0]) return null;
    const graph = await this.getOrderById(rows[0].id);
    if (!graph) return null;

    const payments = await this.dataSource.query(
      `SELECT id::text AS id, payment_method, amount, refund_amount, refundable_remaining,
              status, entry_type, is_void, metadata
         FROM public.store_pos_payments
        WHERE order_id = $1::uuid
          AND merchant_id = $2::uuid
          AND store_id = $3::uuid
          AND is_void = false
          AND deleted_at IS NULL
          AND lower(COALESCE(status, 'completed')) NOT IN ('failed', 'cancelled')
          AND COALESCE(metadata->>'daily_refund_tracking', 'false') <> 'true'
        ORDER BY payment_at ASC, created_at ASC`,
      [graph.order.id, merchantId, storeId],
    );
    let discountPayload: Record<string, unknown> = {};
    try {
      const discountRows = await this.dataSource.query(
        `SELECT payload FROM public.store_discounts
          WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false
          LIMIT 1`,
        [storeId],
      );
      discountPayload = discountRows[0]?.payload || {};
    } catch (error: unknown) {
      const code = error instanceof QueryFailedError
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code !== '42P01' && code !== '42703') throw error;
    }
    return { ...graph, payments, discountPayload };
  }

  private async loadRefundState(manager: EntityManager, orderId: string) {
    const payments = await manager.query(
      `SELECT id::text AS id, order_id, merchant_id, store_id, local_id, client_order_id,
              device_id, shift_id, user_id, payment_type, payment_method,
              payment_method_title, amount, order_total, remaining, refundable_remaining, refund_amount,
              currency, status, entry_type, provider, provider_transaction_id,
              payment_at, metadata
         FROM public.store_pos_payments
        WHERE order_id = $1::uuid AND entry_type = 'payment'
          AND is_void = false AND deleted_at IS NULL
          AND lower(COALESCE(status, 'completed')) NOT IN ('failed', 'cancelled')
        ORDER BY payment_at ASC, created_at ASC, id ASC
        FOR UPDATE`,
      [orderId],
    );
    const legacyRefunds = await manager.query(
      `SELECT amount, metadata
         FROM public.store_pos_payments
        WHERE order_id = $1::uuid AND entry_type = 'refund'
          AND is_void = false AND deleted_at IS NULL
          AND lower(COALESCE(status, 'completed')) NOT IN ('failed', 'cancelled', 'migrated')
          AND COALESCE(metadata->>'daily_refund_tracking', 'false') <> 'true'
        ORDER BY created_at ASC`,
      [orderId],
    );
    const refunded = payments.reduce(
      (sum: number, payment: any) => sum + Number(payment.refund_amount || 0),
      legacyRefunds.reduce((sum: number, refund: any) => sum + Number(refund.amount || 0), 0),
    );
    const allocatedEvents = [
      ...payments.flatMap((payment: any) => Array.isArray(payment.metadata?.refund_history)
        ? payment.metadata.refund_history : []),
      ...legacyRefunds.map((refund: any) => refund.metadata || {}),
    ];
    const events = [...new Map(allocatedEvents.map((event: any, index: number) => [
      String(event?.refund_id || event?.legacy_refund_id || `legacy-${index}`), event,
    ])).values()];
    return { payments, refunded, events };
  }

  private async applyRefundToPayments(
    manager: EntityManager,
    paymentRows: any[],
    refundAmount: number,
    event: Record<string, unknown>,
    timeZone = 'UTC',
  ): Promise<string> {
    const requestedCents = Math.round(refundAmount * 100);
    const eligible = paymentRows.map((payment) => ({
      payment,
      capacityCents: Math.max(0, Math.round(
        (Number(payment.amount || 0) - Number(payment.refund_amount || 0)) * 100,
      )),
    })).filter(({ capacityCents }) => capacityCents > 0);
    const totalCapacityCents = eligible.reduce((sum, row) => sum + row.capacityCents, 0);
    if (requestedCents > totalCapacityCents) {
      throw new BadRequestException('Refund exceeds the captured payment balance');
    }
    const allocations = eligible.map((row, index) => {
      const exact = totalCapacityCents > 0 ? requestedCents * row.capacityCents / totalCapacityCents : 0;
      return { ...row, index, allocationCents: Math.floor(exact), remainder: exact - Math.floor(exact) };
    });
    let centsLeft = requestedCents - allocations.reduce((sum, row) => sum + row.allocationCents, 0);
    for (const row of [...allocations].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
      if (centsLeft <= 0) break;
      if (row.allocationCents < row.capacityCents) {
        row.allocationCents += 1;
        centsLeft -= 1;
      }
    }
    let paymentMethod = '';
    for (const { payment, allocationCents, capacityCents } of allocations) {
      if (allocationCents <= 0) continue;
      const allocation = allocationCents / 100;
      if (!paymentMethod) paymentMethod = String(payment.payment_method || 'Cash');
      const historyEvent = { ...event, amount: allocation, payment_id: payment.id };
      const refundCreatedAt = event['created_at'] as string | number | undefined;
      const dailyRefundStatus = allocationCents >= capacityCents
        ? 'refunded'
        : 'partially-refunded';
      await manager.query(
        `UPDATE public.store_pos_payments
            SET refund_amount = LEAST(amount, COALESCE(refund_amount, 0) + $2::numeric),
                refundable_remaining = GREATEST(0, amount - (COALESCE(refund_amount, 0) + $2::numeric)),
                status = CASE
                  WHEN COALESCE(refund_amount, 0) + $2::numeric >= amount THEN 'refunded'
                  ELSE 'partially-refunded'
                END,
                metadata = jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{refund_history}',
                  COALESCE(metadata->'refund_history', '[]'::jsonb) || $3::jsonb,
                  true
                ),
                updated_at = now()
          WHERE id = $1::uuid`,
        [payment.id, allocation, JSON.stringify([historyEvent])],
      );
      if (payment.order_id && payment.merchant_id && payment.store_id) {
        const refundDate = this.localDateKey(new Date(refundCreatedAt || Date.now()), timeZone);
        const updatedDailyRows = await manager.query(
          `UPDATE public.store_pos_payments
              SET amount = amount + $2::numeric,
                  refund_amount = refund_amount + $2::numeric,
                  status = $6::varchar,
                  metadata = jsonb_set(
                    COALESCE(metadata, '{}'::jsonb),
                    '{refund_history}',
                    COALESCE(metadata->'refund_history', '[]'::jsonb) || $3::jsonb,
                    true
                  ),
                  updated_at = now()
            WHERE order_id = $4::uuid
              AND entry_type = 'refund'
              AND is_void = false
              AND deleted_at IS NULL
              AND metadata->>'daily_refund_tracking' = 'true'
              AND metadata->>'source_payment_id' = $1::text
              AND (
                metadata->>'refund_date' = $5::text
                OR (metadata->>'refund_date' IS NULL AND local_id LIKE '%:refund:' || $5::text)
              )
          RETURNING id`,
          [payment.id, allocation, JSON.stringify([historyEvent]), payment.order_id, refundDate, dailyRefundStatus],
        );
        // TypeORM's Postgres query runner can return DML results as
        // [returnedRows, affectedCount], whereas test and alternative drivers
        // return the rows array directly. Only returned rows indicate that a
        // daily refund record was actually updated.
        const returnedDailyRows = Array.isArray(updatedDailyRows?.[0])
          ? updatedDailyRows[0]
          : updatedDailyRows;
        const createDailyRefundRow = returnedDailyRows.length === 0
          && this.shouldCreateDailyRefundRow(payment, timeZone, new Date(refundCreatedAt || Date.now()));
        if (!createDailyRefundRow) continue;
        await manager.query(
          `INSERT INTO public.store_pos_payments
             (order_id, merchant_id, store_id, local_id, client_order_id, device_id,
              shift_id, user_id, payment_type, payment_method, payment_method_title,
              amount, order_total, remaining, refundable_remaining, change_amount, refund_amount,
              currency, status, entry_type, is_void, provider, provider_transaction_id, payment_at, metadata)
           VALUES ($1, $2, $3, LEFT(COALESCE($4, 'generated:' || $5::text), 120) || ':refund:' || $6,
                   $7, $8, $9, $10, $11, $12, $13, $15, $14, 0, 0, 0, $15, $16,
                   $20, 'refund', false, $17, $18, now(), $19::jsonb)`,
          [payment.order_id, payment.merchant_id, payment.store_id, payment.local_id,
            payment.id, refundDate, payment.client_order_id, payment.device_id,
            payment.shift_id, payment.user_id, payment.payment_type, payment.payment_method,
            payment.payment_method_title, payment.order_total, allocation, payment.currency,
            payment.provider, payment.provider_transaction_id, JSON.stringify({
              daily_refund_tracking: true,
              refund_date: refundDate,
              source_payment_id: payment.id,
              refund_history: [historyEvent],
            }), dailyRefundStatus],
        );
      }
    }
    return paymentMethod;
  }

  private remainingPaymentAmount(paymentRows: any[]): number {
    const cents = paymentRows.reduce((sum, payment) => sum + Math.max(0, Math.round(
      (Number(payment.amount || 0) - Number(payment.refund_amount || 0)) * 100,
    )), 0);
    return cents / 100;
  }

  private refundAuditBreakdown(
    appliedRefundTotal: number,
    itemRefundTotal: number,
    outstandingTax: number,
  ): { items_refund_total: number; tax_refund_total: number; adjustment_refund_total: number } {
    const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
    const additional = Math.max(0, round(appliedRefundTotal - itemRefundTotal));
    const taxRefund = Math.min(additional, Math.max(0, round(outstandingTax)));
    return {
      items_refund_total: round(itemRefundTotal),
      tax_refund_total: round(taxRefund),
      adjustment_refund_total: round(Math.max(0, additional - taxRefund)),
    };
  }

  private partialRefundLineAmount(refundableAmount: number): number {
    return Math.round(Math.max(0, refundableAmount) * 100) / 100;
  }

  private shouldCreateDailyRefundRow(payment: any, timeZone: string, refundAt = new Date()): boolean {
    const history = Array.isArray(payment?.metadata?.refund_history)
      ? payment.metadata.refund_history : [];
    const latest = history.map((entry: any) => new Date(entry?.created_at || 0))
      .filter((date: Date) => !Number.isNaN(date.getTime()))
      .sort((a: Date, b: Date) => b.getTime() - a.getTime())[0];
    return Boolean(latest && this.localDateKey(latest, timeZone) !== this.localDateKey(refundAt, timeZone));
  }

  private localDateKey(value: Date, timeZone: string): string {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(value);
      const part = (type: string) => parts.find((entry) => entry.type === type)?.value || '00';
      return `${part('year')}-${part('month')}-${part('day')}`;
    } catch {
      return value.toISOString().slice(0, 10);
    }
  }

  private areAllLineItemsRefunded(
    lines: any[],
    previousItems: any[],
    currentItems: Array<Record<string, unknown>>,
  ): boolean {
    const refundableLines = lines.filter((line) => Number(line?.quantity || 0) > 0
      && !line?.is_refund_item
      && Number(line?.total ?? line?.total_price ?? 0) >= 0);
    if (!refundableLines.length) return false;
    const refundedItems = [...previousItems, ...currentItems];
    return refundableLines.every((line) => {
      const lineId = String(line?.id ?? '');
      if (!lineId) return false;
      const refundedQuantity = refundedItems
        .filter((item: any) => String(item?.order_item_id ?? '') === lineId)
        .reduce((sum: number, item: any) => sum + Number(item?.quantity ?? item?.qty ?? 0), 0);
      return refundedQuantity >= Number(line.quantity);
    });
  }

  async createFullOrderRefund(input: {
    clientOrderId: string;
    merchantId: string;
    storeId: string;
    requestedAmount: number;
    reason: string;
    restock: boolean;
    performedBy: string;
  }) {
    if (!this.isDbConnected || !this.dataSource) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    try {
      return await this.dataSource.transaction(async manager => {
        const rows = await manager.query(
          `SELECT sale.order_id AS id, sale.store_id, sale.order_number, sale.total AS total_amount, sale.tax_total,
                  sale.order_status, sale.payment_status, sale.payment_method, sale.currency, sale.timezone,
                  sale.line_items, sale.coupon_lines, sale.meta_data
             FROM public.store_orders AS sale
            WHERE sale.merchant_id = $1::uuid
              AND sale.store_id = $2::uuid
              AND (
                sale.client_order_id = $3
                OR sale.order_id::text = $3
                OR sale.id::text = $3
                OR sale.order_number = $3
              )
            ORDER BY sale.created_at DESC
            LIMIT 1
            FOR UPDATE OF sale`,
          [input.merchantId, input.storeId, input.clientOrderId],
        );
        const order = rows[0];
        if (!order) return { kind: 'missing' as const };

        const refundState = await this.loadRefundState(manager, order.id);
        const remainingOrderAmount = Math.max(0, Number(order.total_amount || 0) - refundState.refunded);
        const remaining = Math.min(this.remainingPaymentAmount(refundState.payments), remainingOrderAmount);
        if (remaining <= 0) return { kind: 'already_refunded' as const };
        if (input.requestedAmount - remaining > 0.005) {
          return { kind: 'exceeds_remaining' as const, remainingAmount: remaining };
        }
        // This is the full-refund endpoint: refund the entire outstanding
        // balance. The submitted amount is still validated by the service but
        // must never leave a residual balance while marking the order refunded.
        const refundedAmount = remaining;
        const lineItems = (Array.isArray(order.line_items) ? order.line_items : []).map((item: any, index: number) => ({
          id: item.id || `ITEM-${order.id}-${index + 1}`,
          product_id: item.product_id ?? item.productId,
          product_name: item.name || item.product_name,
          quantity: item.quantity,
        }));
        const refundId = randomUUID();
        const metadata = {
          reason: input.reason,
          restock: input.restock,
          performed_by: input.performedBy,
          line_items: lineItems.map((item: any) => ({
            order_item_id: item.id,
            product_id: item.product_id,
            quantity: Number(item.quantity || 0),
          })),
        };
        const paymentMethod = await this.applyRefundToPayments(manager, refundState.payments, refundedAmount, {
          refund_id: refundId,
          order_refund_amount: refundedAmount,
          refund_type: 'full',
          created_at: new Date().toISOString(),
          ...metadata,
          raw_payload: {
            order_id: input.clientOrderId,
            amount: input.requestedAmount,
            reason: input.reason,
            items_reusable: input.restock ? 'yes' : 'no',
          },
        }, String(order.timezone || 'UTC')) || String(order.payment_method || 'Cash');
        await manager.query(
          `UPDATE public.store_orders
              SET order_status = 'REFUNDED',
                  payment_status = 'REFUNDED',
                  status = 'refunded',
                  status_history = COALESCE(status_history, '[]'::jsonb) || $2::jsonb,
                  updated_at = now()
            WHERE order_id = $1::uuid`,
          [order.id, JSON.stringify([{
            id: `HST-${refundId}`,
            orderId: order.id,
            fromStatus: String(order.order_status || 'COMPLETED'),
            toStatus: 'REFUNDED',
            changedBy: input.performedBy,
            reason: input.reason,
            createdAt: new Date().toISOString(),
          }])],
        );
        await this.recordCustomDiscountUsage(
          manager,
          order.store_id,
          order.id,
          PaymentStatus.REFUNDED,
          OrderStatus.REFUNDED,
          'refunded',
          order.coupon_lines,
          order.meta_data,
          order.line_items,
        );
        await manager.query(
          `INSERT INTO public.order_status_history
             (id, order_id, from_status, to_status, changed_by, reason, created_at)
           VALUES ($1, $2::uuid, $3, 'REFUNDED', $4, $5, now())`,
          [`HST-${refundId}`, order.id, String(order.order_status || 'COMPLETED'), input.performedBy, input.reason],
        );

        if (input.restock && lineItems.length) {
          const columns = await manager.query(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'inventory_items'`,
          );
          const names = new Set(columns.map((column: any) => String(column.column_name)));
          const supportsPosInventory = ['storeId', 'productId', 'quantityOnHand', 'quantityAvailable', 'updatedAt']
            .every((name) => names.has(name));
          if (supportsPosInventory) {
            for (const [index, item] of lineItems.entries()) {
              const updated = await manager.query(
                `UPDATE public.inventory_items
                    SET "quantityOnHand" = "quantityOnHand" + $3,
                        "quantityAvailable" = "quantityAvailable" + $3,
                        "updatedAt" = now()
                  WHERE "storeId" = $1 AND "productId" = $2
                  RETURNING "quantityAvailable" AS quantity_available`,
                [input.storeId, String(item.product_id), Number(item.quantity || 0)],
              );
              const updatedRows = Array.isArray(updated[0]) ? updated[0] : updated;
              if (updatedRows[0]) {
                const available = Number(updatedRows[0].quantity_available || 0);
                await manager.query(
                  `INSERT INTO public.inventory_adjustments
                     (id, "storeId", "productId", "adjustmentType", "quantityChanged",
                      "newQuantityAvailable", "performedBy", reason, "createdAt")
                   VALUES ($1, $2, $3, 'REFUND_RESTOCK', $4, $5, $6, $7, now())`,
                  [`ADJ-REFUND-${refundId}-${index + 1}`, input.storeId, String(item.product_id),
                    Number(item.quantity || 0), available, input.performedBy,
                    `Full refund ${refundId}: ${input.reason}`],
                );
                await this.cacheInventoryStock(input.storeId, String(item.product_id), available);
              }
            }
          }
        }

        return {
          kind: 'created' as const,
          orderId: order.id,
          orderNumber: String(order.order_number || ''),
          paymentMethod,
          refundedAmount,
          refundId,
        };
      });
    } catch (error: unknown) {
      if (error instanceof QueryFailedError && (error as { driverError?: { code?: string } }).driverError?.code === '22P02') {
        throw new BadRequestException('x-merchant-id and x-store-id must be UUIDs');
      }
      throw error;
    }
  }

  async createPartialOrderRefund(input: {
    clientOrderId: string;
    merchantId: string;
    storeId: string;
    reason: string;
    restock: boolean;
    performedBy: string;
    items: Array<{ orderItemId: string; quantity: number; refundableAmount: number }>;
  }) {
    if (!this.isDbConnected || !this.dataSource) {
      throw new ServiceUnavailableException('Order database is unavailable');
    }
    try {
      return await this.dataSource.transaction(async manager => {
        const rows = await manager.query(
          `SELECT sale.order_id AS id, sale.store_id, sale.order_number, sale.total AS total_amount,
                  sale.order_status, sale.payment_status, sale.payment_method, sale.currency, sale.timezone,
                  sale.line_items, sale.coupon_lines, sale.meta_data
             FROM public.store_orders AS sale
            WHERE sale.merchant_id = $1::uuid
              AND sale.store_id = $2::uuid
              AND (
                sale.client_order_id = $3
                OR sale.order_id::text = $3
                OR sale.id::text = $3
                OR sale.order_number = $3
              )
            ORDER BY sale.created_at DESC
            LIMIT 1
            FOR UPDATE OF sale`,
          [input.merchantId, input.storeId, input.clientOrderId],
        );
        const order = rows[0];
        if (!order) return { kind: 'missing' as const };
        const refundState = await this.loadRefundState(manager, order.id);
        const orderTotal = Number(order.total_amount || 0);
        const alreadyRefunded = refundState.refunded;
        const remainingOrderAmount = Math.max(0, orderTotal - alreadyRefunded);
        if (remainingOrderAmount <= 0) return { kind: 'already_refunded' as const };

        const storedLines = Array.isArray(order.line_items) ? order.line_items : [];
        const canonicalLines = await manager.query(
          `SELECT id, product_id, product_name AS name, quantity,
                  unit_price, total_price AS total, modifiers AS meta_data
             FROM public.order_line_items
            WHERE order_id = $1::uuid`,
          [order.id],
        );
        // Prefer the JSON snapshot for order totals because it contains the
        // original POS representation. Fall back to canonical rows for older
        // production orders whose snapshot is empty.
        const previousItems = refundState.events.flatMap((event: any) =>
          Array.isArray(event?.line_items) ? event.line_items : [],
        );
        const refundItems: Array<Record<string, unknown>> = [];
        let refundTotal = 0;
        for (const requested of input.items) {
          // Orders imported from POS can contain two representations of the same
          // lines: the store_orders JSON snapshot and canonical order_line_items.
          // Their IDs are not guaranteed to be identical. Completed-orders can
          // expose either one, so refund validation must accept both sources.
          const line = [...storedLines, ...canonicalLines]
            .find((candidate: any) => String(candidate?.id ?? '') === requested.orderItemId);
          if (!line) return { kind: 'invalid_item' as const };
          const maxQuantity = Number(line.quantity || 0);
          const refundedQuantity = previousItems
            .filter((item: any) => String(item?.order_item_id ?? '') === requested.orderItemId)
            .reduce((sum: number, item: any) => sum + Number(item.quantity ?? item.qty ?? 0), 0);
          const remainingQuantity = Math.max(0, maxQuantity - refundedQuantity);
          if (requested.quantity > remainingQuantity) {
            return { kind: 'qty_error' as const, remainingQuantity };
          }
          // Payout lines are separate cash movements that remain on the order.
          // They must not be prorated across selected merchandise refunds.
          const lineRefundAmount = this.partialRefundLineAmount(requested.refundableAmount);
          refundTotal += lineRefundAmount;
          refundItems.push({
            order_item_id: requested.orderItemId,
            product_id: line.variation_id || line.product_id || line.productId || null,
            name: line.name || line.product_name || '',
            quantity: requested.quantity,
            refundable_amount: requested.refundableAmount,
            refund_total: Math.round(lineRefundAmount * 100) / 100,
          });
        }
        refundTotal = Math.round(refundTotal * 100) / 100;
        if (refundTotal <= 0) return { kind: 'invalid_amount' as const };
        if (refundTotal > remainingOrderAmount) return { kind: 'exceeds_remaining' as const };

        const refundId = randomUUID();
        // Canonical line IDs are what completed-orders exposes and what refund
        // requests send back. Older POS JSON snapshots can omit IDs entirely,
        // so use canonical lines for the final-item completion check.
        const refundCompletionLines = canonicalLines.length ? canonicalLines : storedLines;
        const fullyRefunded = remainingOrderAmount - refundTotal <= 0.005
          || this.areAllLineItemsRefunded(refundCompletionLines, previousItems, refundItems);
        // The final item refund also closes out tax, tip, rounding, or other
        // captured residuals so a fully refunded payment cannot retain balance.
        const appliedRefundTotal = fullyRefunded
          ? this.remainingPaymentAmount(refundState.payments)
          : refundTotal;
        const previouslyRefundedTax = refundState.events.reduce(
          (sum: number, refund: any) => sum + Number(refund?.tax_refund_total || 0), 0,
        );
        const refundBreakdown = this.refundAuditBreakdown(
          appliedRefundTotal,
          refundTotal,
          Math.max(0, Number(order.tax_total || 0) - previouslyRefundedTax),
        );
        const remainingAfter = fullyRefunded ? 0 : Math.max(0, remainingOrderAmount - refundTotal);
        const refundOrderStatus = fullyRefunded ? 'REFUNDED' : 'PARTIAL_REFUND';
        const refundStoreStatus = fullyRefunded ? 'refunded' : 'partial-refund';
        const metadata = {
          reason: input.reason,
          restock: input.restock,
          performed_by: input.performedBy,
          refund_type: 'partial',
          line_items: refundItems,
          ...refundBreakdown,
        };
        await this.applyRefundToPayments(manager, refundState.payments, appliedRefundTotal, {
          refund_id: refundId,
          order_refund_amount: appliedRefundTotal,
          created_at: new Date().toISOString(),
          ...metadata,
          raw_payload: {
            order_id: input.clientOrderId,
            reason: input.reason,
            items_reusable: input.restock ? 'yes' : 'no',
            items: input.items,
          },
        }, String(order.timezone || 'UTC'));
        await manager.query(
          `UPDATE public.store_orders
              SET order_status = $4::varchar,
                  payment_status = CASE WHEN $4::varchar = 'REFUNDED' THEN 'REFUNDED' ELSE payment_status END,
                  status = $5::varchar,
                  status_history = COALESCE(status_history, '[]'::jsonb) || $3::jsonb,
                  meta_data = COALESCE(meta_data, '[]'::jsonb) || $2::jsonb,
                  updated_at = now()
            WHERE order_id = $1::uuid`,
          [order.id, JSON.stringify([
            { key: '_pos_partial_order_total', value: remainingAfter.toFixed(2) },
            { key: '_pos_refund_id', value: refundId },
          ]), JSON.stringify([{
            id: `HST-${refundId}`,
            orderId: order.id,
            fromStatus: String(order.order_status || 'COMPLETED'),
            toStatus: refundOrderStatus,
            changedBy: input.performedBy,
            reason: input.reason,
            createdAt: new Date().toISOString(),
          }]), refundOrderStatus, refundStoreStatus],
        );
        if (fullyRefunded) {
          await this.recordCustomDiscountUsage(
            manager,
            order.store_id,
            order.id,
            PaymentStatus.REFUNDED,
            OrderStatus.REFUNDED,
            'refunded',
            order.coupon_lines,
            order.meta_data,
            order.line_items,
          );
        }
        await manager.query(
          `INSERT INTO public.order_status_history
             (id, order_id, from_status, to_status, changed_by, reason, created_at)
           VALUES ($1, $2::uuid, $3, $4, $5, $6, now())`,
          [`HST-${refundId}`, order.id, String(order.order_status || 'COMPLETED'),
            refundOrderStatus, input.performedBy, input.reason],
        );

        if (input.restock && refundItems.length) {
          const columns = await manager.query(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'inventory_items'`,
          );
          const names = new Set(columns.map((column: any) => String(column.column_name)));
          const supported = ['storeId', 'productId', 'quantityOnHand', 'quantityAvailable', 'updatedAt']
            .every((name) => names.has(name));
          if (supported) {
            for (const [index, item] of refundItems.entries()) {
              if (!item.product_id) continue;
              const updated = await manager.query(
                `UPDATE public.inventory_items
                    SET "quantityOnHand" = "quantityOnHand" + $3,
                        "quantityAvailable" = "quantityAvailable" + $3,
                        "updatedAt" = now()
                  WHERE "storeId" = $1 AND "productId" = $2
                  RETURNING "quantityAvailable" AS quantity_available`,
                [input.storeId, String(item.product_id), Number(item.quantity || 0)],
              );
              const updatedRows = Array.isArray(updated[0]) ? updated[0] : updated;
              if (updatedRows[0]) {
                const available = Number(updatedRows[0].quantity_available || 0);
                await manager.query(
                  `INSERT INTO public.inventory_adjustments
                     (id, "storeId", "productId", "adjustmentType", "quantityChanged",
                      "newQuantityAvailable", "performedBy", reason, "createdAt")
                   VALUES ($1, $2, $3, 'REFUND_RESTOCK', $4, $5, $6, $7, now())`,
                  [`ADJ-REFUND-${refundId}-${index + 1}`, input.storeId, String(item.product_id),
                    Number(item.quantity || 0), available, input.performedBy,
                    `Partial refund ${refundId}: ${input.reason}`],
                );
                await this.cacheInventoryStock(input.storeId, String(item.product_id), available);
              }
            }
          }
        }
        return { kind: 'created' as const, orderId: order.id,
          orderNumber: String(order.order_number || ''), refundedAmount: appliedRefundTotal, refundId,
          orderStatus: refundStoreStatus };
      });
    } catch (error: unknown) {
      if (error instanceof QueryFailedError && (error as { driverError?: { code?: string } }).driverError?.code === '22P02') {
        throw new BadRequestException('x-merchant-id and x-store-id must be UUIDs');
      }
      throw error;
    }
  }

  async getOrderById(orderId: string): Promise<{ order: OrderEntity; items: OrderItemEntity[]; history: OrderStatusHistoryEntity[]; storeOrder: StoreOrderEntity | null } | null> {
    if (this.isDbConnected && this.storeOrderRepo) {
      const storeOrder = await this.storeOrderRepo.findOne({ where: { orderId } });
      if (!storeOrder) return null;
      await this.applyStoredOrderMeta([storeOrder]);
      const items = this.itemRepo ? await this.itemRepo.find({ where: { orderId } }) : [];
      const history = this.historyRepo
        ? await this.historyRepo.find({ where: { orderId }, order: { createdAt: 'ASC' } })
        : [];
      return {
        order: this.projectOrder(storeOrder),
        items: items.length ? items : this.itemsFromStore(storeOrder),
        history: history.length ? history : this.historyFromStore(storeOrder),
        storeOrder,
      };
    }
    const order = this.inMemoryOrders.find(entry => entry.id === orderId);
    if (!order) return null;
    const items = this.inMemoryItems.filter(item => item.orderId === orderId);
    const history = this.inMemoryHistory.filter(entry => entry.orderId === orderId);
    return { order, items, history, storeOrder: null };
  }

  async getOrderByReference(reference: string): Promise<{ order: OrderEntity; items: OrderItemEntity[]; history: OrderStatusHistoryEntity[]; storeOrder: StoreOrderEntity | null } | null> {
    const key = String(reference || '').trim();
    if (!key) return null;
    if (this.isUuid(key)) return this.getOrderById(key);

    if (this.isDbConnected && this.storeOrderRepo) {
      const orderNumbers = key.startsWith('#') ? [key, key.slice(1)] : [key, `#${key}`];
      const storeOrder = await this.storeOrderRepo.findOne({
        where: [
          { clientOrderId: key },
          ...orderNumbers.map(orderNumber => ({ orderNumber })),
        ],
        order: { createdAt: 'DESC' },
      });
      return storeOrder ? this.getOrderById(storeOrder.orderId) : null;
    }

    const normalizedNumber = key.replace(/^#/, '');
    const order = this.inMemoryOrders.find(entry =>
      entry.clientOrderId === key || String(entry.orderNumber || '').replace(/^#/, '') === normalizedNumber,
    );
    return order ? this.getOrderById(order.id) : null;
  }

  private upsertOrderMeta(storeOrder: StoreOrderEntity, entries: Array<{ key: string; value: unknown }>): void {
    const current = Array.isArray(storeOrder.metaData)
      ? (storeOrder.metaData as Array<{ key?: string; value?: unknown }>).map((entry) => ({
          key: String(entry?.key || ''),
          value: entry?.value,
        }))
      : [];
    entries.forEach((entry) => {
      const index = current.findIndex((item) => item?.key === entry.key);
      if (index >= 0) current[index] = { ...current[index], key: entry.key, value: entry.value };
      else current.push({ key: entry.key, value: entry.value });
    });
    storeOrder.metaData = current;
  }

  private ensureShiftOrderMetadata(storeOrder: StoreOrderEntity): void {
    const payload = storeOrder.requestPayload && typeof storeOrder.requestPayload === 'object'
      ? storeOrder.requestPayload as Record<string, unknown>
      : {};
    const entries = Array.isArray(storeOrder.metaData)
      ? storeOrder.metaData as Array<{ key?: string; value?: unknown }>
      : [];
    const metaValue = (key: string) => entries.find((entry) => String(entry?.key || '').toLowerCase() === key)?.value;
    const shiftId = String(storeOrder.shiftId || metaValue('shift_id') || payload.shift_id || payload.shiftId || '').trim();
    const localShiftId = String(storeOrder.localShiftId || metaValue('local_shift_id') || payload.local_shift_id || payload.localShiftId || '').trim();
    const shiftMeta: Array<{ key: string; value: unknown }> = [];
    if (shiftId) {
      storeOrder.shiftId = shiftId;
      shiftMeta.push({ key: 'shift_id', value: shiftId });
    }
    if (localShiftId) {
      storeOrder.localShiftId = localShiftId;
      shiftMeta.push({ key: 'local_shift_id', value: localShiftId });
    }
    if (shiftMeta.length) this.upsertOrderMeta(storeOrder, shiftMeta);
  }

  private async saveStoreOrderMeta(
    manager: EntityManager,
    orderId: string,
    metaData: unknown,
  ): Promise<void> {
    const entries = new Map<string, unknown>();
    const collect = (source: unknown) => {
      if (!Array.isArray(source)) return;
      source.forEach((entry) => {
        const key = String(entry?.key || '').trim().slice(0, 191);
        if (!key) return;
        entries.set(key, entry?.value ?? null);
      });
    };
    collect(metaData);
    if (!entries.size) return;
    const rows = [...entries.entries()];
    await manager.query(
      `INSERT INTO public.store_orders_meta (order_id, meta_key, meta_value)
       VALUES ${rows.map((_, index) => `($1, $${index * 2 + 2}, $${index * 2 + 3}::jsonb)`).join(', ')}
       ON CONFLICT (order_id, meta_key)
       DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = now()`,
      [orderId, ...rows.flatMap(([key, value]) => [key, JSON.stringify(value)])],
    );
  }

  private async applyStoredOrderMeta(storeOrders: StoreOrderEntity[]): Promise<void> {
    if (!this.dataSource || !storeOrders.length) return;
    const ids = [...new Set(storeOrders.map((order) => order.orderId).filter(Boolean))];
    if (!ids.length) return;
    let rows: Array<{ order_id: string; meta_key: string; meta_value: unknown }> = [];
    try {
      rows = await this.dataSource.query(
        `SELECT order_id::text AS order_id, meta_key, meta_value
           FROM public.store_orders_meta
          WHERE order_id = ANY($1::uuid[])`,
        [ids],
      );
    } catch (error: unknown) {
      const code = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code !== '42P01') throw error;
      rows = [];
    }
    // Older loyalty redemptions were written to the points ledger before
    // redeem_points was mirrored into store_orders_meta. Keep total-orders
    // consistent with the loyalty detail endpoint for those orders.
    try {
      const ledgerRows: Array<{ order_id: string; redeemed_points: unknown }> = await this.dataSource.query(
        `SELECT order_id::text AS order_id, COALESCE(SUM(redeemed_points), 0) AS redeemed_points
           FROM public.store_customer_loyalty_points
          WHERE order_id = ANY($1::uuid[])
          GROUP BY order_id`,
        [ids],
      );
      const existing = new Map<string, number>();
      rows.forEach((row) => {
        if (row.meta_key !== 'redeem_points') return;
        existing.set(row.order_id, Number(row.meta_value) || 0);
      });
      ledgerRows.forEach((row) => {
        const points = Math.max(0, Math.trunc(Number(row.redeemed_points) || 0));
        if (points > (existing.get(row.order_id) || 0)) {
          rows.push({ order_id: row.order_id, meta_key: 'redeem_points', meta_value: points });
        }
      });
    } catch (error: unknown) {
      const code = error && typeof error === 'object'
        ? (error as { driverError?: { code?: string } }).driverError?.code
        : undefined;
      if (code !== '42P01') throw error;
    }
    const byOrder = new Map<string, Array<{ key: string; value: unknown }>>();
    rows.forEach((row) => {
      const list = byOrder.get(row.order_id) || [];
      list.push({ key: row.meta_key, value: row.meta_value });
      byOrder.set(row.order_id, list);
    });
    storeOrders.forEach((storeOrder) => {
      const stored = byOrder.get(storeOrder.orderId);
      if (stored?.length) this.upsertOrderMeta(storeOrder, stored);
    });
  }

  private projectOrder(store: StoreOrderEntity): OrderEntity {
    return {
      id: store.orderId,
      orderNumber: store.orderNumber || '',
      merchantId: store.merchantId,
      storeId: store.storeId,
      shiftId: store.shiftId,
      localShiftId: store.localShiftId,
      clientOrderId: store.clientOrderId,
      offline: Boolean(store.offline),
      metadata: Array.isArray(store.metaData) ? store.metaData as OrderEntity['metadata'] : [],
      requestPayload: store.requestPayload,
      customerName: store.customerName || 'Walk-in Customer',
      customerPhone: store.customerPhone,
      orderType: (store.orderType as OrderType) || OrderType.IN_STORE_POS,
      paymentMethod: (store.paymentMethodCode as PaymentMethod) || PaymentMethod.CASH,
      paymentStatus: (store.paymentStatus as PaymentStatus) || PaymentStatus.PAID,
      subtotal: Number(store.subtotal || 0),
      taxAmount: Number(store.taxTotal || 0),
      discountAmount: Number(store.discountTotal || 0),
      tipAmount: Number(store.tipAmount || 0),
      totalAmount: Number(store.total || 0),
      orderStatus: (store.orderStatus as OrderStatus) || OrderStatus.CREATED,
      createdAt: store.createdAt,
      updatedAt: store.updatedAt,
    };
  }

  private itemsFromStore(store: StoreOrderEntity): OrderItemEntity[] {
    const lines = Array.isArray(store.lineItems) ? store.lineItems : [];
    return lines.map((raw, index) => {
      const line = raw as Record<string, unknown>;
      const quantity = Number(line.quantity || 1);
      const total = Number(line.total ?? line.total_price ?? 0);
      return {
        id: String(line.id || `ITEM-${store.orderId}-${index + 1}`),
        orderId: store.orderId,
        productId: String(line.product_id ?? line.productId ?? ''),
        productName: String(line.name || line.product_name || 'Sales Item'),
        quantity,
        unitPrice: Number(line.price ?? line.unit_price ?? (quantity ? total / quantity : 0)),
        totalPrice: total,
        modifiers: Array.isArray(line.meta_data) ? line.meta_data : undefined,
      };
    });
  }

  private historyFromStore(store: StoreOrderEntity): OrderStatusHistoryEntity[] {
    const rows = Array.isArray(store.statusHistory) ? store.statusHistory : [];
    return rows.map((raw) => raw as OrderStatusHistoryEntity);
  }

  private async consolidateDuplicateTables(): Promise<void> {
    if (!this.dataSource) return;
    await this.dataSource.query(`
      ALTER TABLE public.store_orders
        ADD COLUMN IF NOT EXISTS order_number varchar(100) DEFAULT '',
        ADD COLUMN IF NOT EXISTS customer_name varchar(150) DEFAULT 'Walk-in Customer',
        ADD COLUMN IF NOT EXISTS customer_phone varchar(50),
        ADD COLUMN IF NOT EXISTS order_type varchar(50) DEFAULT 'IN_STORE_POS',
        ADD COLUMN IF NOT EXISTS payment_method_code varchar(50),
        ADD COLUMN IF NOT EXISTS payment_status varchar(50) DEFAULT 'PAID',
        ADD COLUMN IF NOT EXISTS tip_amount numeric(12,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS offline boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS local_shift_id varchar(100),
        ADD COLUMN IF NOT EXISTS request_payload jsonb,
        ADD COLUMN IF NOT EXISTS order_status varchar(50) DEFAULT 'CREATED',
        ADD COLUMN IF NOT EXISTS status_history jsonb NOT NULL DEFAULT '[]'::jsonb
    `);
    const orders = await this.dataSource.query(`SELECT to_regclass('public.orders') AS name`);
    if (orders[0]?.name) {
      await this.dataSource.query(`
        UPDATE public.store_orders AS sale
           SET order_number = legacy.order_number,
               customer_name = COALESCE(legacy.customer_name, sale.customer_name),
               customer_phone = legacy.customer_phone,
               order_type = COALESCE(legacy.order_type, sale.order_type),
               payment_method_code = legacy.payment_method,
               payment_status = COALESCE(legacy.payment_status, sale.payment_status),
               tip_amount = COALESCE(legacy.tip_amount, 0),
               offline = COALESCE(legacy.offline, false),
               local_shift_id = legacy.local_shift_id,
               meta_data = CASE
                 WHEN jsonb_typeof(sale.meta_data) = 'array' AND jsonb_array_length(sale.meta_data) > 0 THEN sale.meta_data
                 WHEN jsonb_typeof(legacy.metadata) = 'array' THEN legacy.metadata
                 ELSE sale.meta_data
               END,
               request_payload = legacy.request_payload,
               order_status = COALESCE(legacy.order_status, sale.order_status)
          FROM public.orders AS legacy
         WHERE sale.order_id = legacy.id
      `);
    }
    const history = await this.dataSource.query(`SELECT to_regclass('public.order_status_history') AS name`);
    if (history[0]?.name) {
      await this.dataSource.query(`
        UPDATE public.store_orders AS sale
           SET status_history = COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'id', entry.id,
               'orderId', entry.order_id,
               'fromStatus', entry.from_status,
               'toStatus', entry.to_status,
               'changedBy', entry.changed_by,
               'reason', entry.reason,
               'createdAt', entry.created_at
             ) ORDER BY entry.created_at)
             FROM public.order_status_history AS entry
             WHERE entry.order_id = sale.order_id
           ), sale.status_history, '[]'::jsonb)
         WHERE EXISTS (
           SELECT 1 FROM public.order_status_history AS entry WHERE entry.order_id = sale.order_id
         )
      `);
    }
    const categories = await this.dataSource.query(`SELECT to_regclass('public.categories') AS name`);
    const storeCategories = await this.dataSource.query(`SELECT to_regclass('public.store_categories') AS name`);
    if (categories[0]?.name && storeCategories[0]?.name) {
      await this.dataSource.query(`
        UPDATE public.store_categories AS catalog
           SET payload = COALESCE(catalog.payload, '[]'::jsonb) || COALESCE((
             SELECT jsonb_agg(to_jsonb(category))
               FROM public.categories AS category
              WHERE COALESCE(to_jsonb(category)->>'storeId', to_jsonb(category)->>'store_id') = catalog.store_id::text
                AND NOT EXISTS (
                  SELECT 1
                    FROM jsonb_array_elements(COALESCE(catalog.payload, '[]'::jsonb)) AS saved
                   WHERE saved->>'id' = COALESCE(to_jsonb(category)->>'wordpressId', to_jsonb(category)->>'wordpress_id')
                      OR saved->>'wordpressId' = COALESCE(to_jsonb(category)->>'wordpressId', to_jsonb(category)->>'wordpress_id')
                )
           ), '[]'::jsonb)
      `);
    }
    await this.dataSource.query(`
      ALTER TABLE public.store_pos_payments DROP CONSTRAINT IF EXISTS store_pos_payments_order_id_fkey
    `);
    await this.dataSource.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS store_orders_order_id_uidx
      ON public.store_orders (order_id)
    `);
    const payments = await this.dataSource.query(`SELECT to_regclass('public.store_pos_payments') AS name`);
    if (payments[0]?.name) {
      await this.dataSource.query(`
        ALTER TABLE public.store_pos_payments
          ADD CONSTRAINT store_pos_payments_order_id_fkey
          FOREIGN KEY (order_id) REFERENCES public.store_orders(order_id) ON DELETE CASCADE
      `);
    }
    await this.dataSource.query(`DROP TABLE IF EXISTS public.orders`);
    await this.ensureOrderDetailTables();
    await this.dataSource.query(`DROP TABLE IF EXISTS public.products`);
    await this.dataSource.query(`DROP TABLE IF EXISTS public.product`);
    await this.dataSource.query(`DROP TABLE IF EXISTS public.categories`);
  }

  private async saveLineItems(manager: EntityManager, orderId: string, items: OrderItemEntity[], replace: boolean): Promise<void> {
    const repository = manager.getRepository(OrderItemEntity);
    if (replace) await repository.delete({ orderId });
    if (!items.length) return;
    await repository.save(items.map((item) => repository.create({ ...item, orderId })));
  }

  private async saveStatusHistory(manager: EntityManager, entry: OrderStatusHistoryEntity): Promise<void> {
    if (!entry?.id) return;
    const repository = manager.getRepository(OrderStatusHistoryEntity);
    await repository.save(repository.create({
      ...entry,
      createdAt: entry.createdAt ? new Date(entry.createdAt) : new Date(),
    }));
  }

  private async ensureOrderDetailTables(): Promise<void> {
    if (!this.dataSource) return;
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS public.order_line_items (
        id varchar(100) PRIMARY KEY,
        order_id uuid NOT NULL,
        product_id varchar(100) NOT NULL,
        product_name varchar(255) NOT NULL,
        quantity numeric(10,2) NOT NULL,
        unit_price numeric(10,2) NOT NULL,
        total_price numeric(10,2) NOT NULL,
        modifiers jsonb
      )
    `);
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS public.order_status_history (
        id varchar(100) PRIMARY KEY,
        order_id uuid NOT NULL,
        from_status varchar(50) NOT NULL,
        to_status varchar(50) NOT NULL,
        changed_by varchar(150) NOT NULL,
        reason varchar(255),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await this.dataSource.query(`
      CREATE INDEX IF NOT EXISTS order_line_items_order_id_idx ON public.order_line_items (order_id)
    `);
    // Legacy installations created these tables without primary keys. The
    // backfills and runtime inserts use ON CONFLICT (id), which requires a
    // matching unique constraint or index.
    await this.dataSource.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS order_line_items_id_uidx ON public.order_line_items (id)
    `);
    await this.dataSource.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS order_status_history_id_uidx ON public.order_status_history (id)
    `);
    await this.dataSource.query(`
      CREATE INDEX IF NOT EXISTS order_status_history_order_id_idx ON public.order_status_history (order_id)
    `);
    await this.dataSource.query(`
      INSERT INTO public.order_line_items
        (id, order_id, product_id, product_name, quantity, unit_price, total_price, modifiers)
      SELECT LEFT(COALESCE(NULLIF(line->>'id', ''), 'ITEM-' || sale.order_id::text || '-' || ordinality::text), 100),
             sale.order_id,
             LEFT(COALESCE(line->>'product_id', line->>'productId', ''), 100),
             LEFT(COALESCE(NULLIF(line->>'name', ''), NULLIF(line->>'product_name', ''), 'Sales Item'), 255),
             CASE WHEN COALESCE(line->>'quantity', '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  THEN (line->>'quantity')::numeric ELSE 1 END,
             CASE WHEN COALESCE(line->>'price', line->>'unit_price', '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  THEN COALESCE(line->>'price', line->>'unit_price')::numeric
                  WHEN COALESCE(line->>'quantity', '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                   AND (line->>'quantity')::numeric <> 0
                   AND COALESCE(line->>'total', line->>'total_price', '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  THEN COALESCE(line->>'total', line->>'total_price')::numeric / (line->>'quantity')::numeric
                  ELSE 0 END,
             CASE WHEN COALESCE(line->>'total', line->>'total_price', '') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  THEN COALESCE(line->>'total', line->>'total_price')::numeric ELSE 0 END,
             CASE WHEN jsonb_typeof(line->'meta_data') = 'array' THEN line->'meta_data' ELSE NULL END
        FROM public.store_orders AS sale
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(sale.line_items, '[]'::jsonb))
          WITH ORDINALITY AS lines(line, ordinality)
      ON CONFLICT (id) DO NOTHING
    `);
    await this.dataSource.query(`
      INSERT INTO public.order_status_history
        (id, order_id, from_status, to_status, changed_by, reason, created_at)
      SELECT LEFT(COALESCE(NULLIF(entry->>'id', ''), 'HST-' || sale.order_id::text || '-' || ordinality::text), 100),
             sale.order_id,
             LEFT(COALESCE(NULLIF(entry->>'fromStatus', ''), NULLIF(entry->>'from_status', ''), 'NONE'), 50),
             LEFT(COALESCE(NULLIF(entry->>'toStatus', ''), NULLIF(entry->>'to_status', ''), NULLIF(sale.order_status, ''), 'CREATED'), 50),
             LEFT(COALESCE(NULLIF(entry->>'changedBy', ''), NULLIF(entry->>'changed_by', ''), 'POS System'), 150),
             LEFT(COALESCE(entry->>'reason', ''), 255),
             COALESCE(
               CASE WHEN COALESCE(entry->>'createdAt', entry->>'created_at', '') ~ '^[0-9]{4}-'
                    THEN COALESCE(entry->>'createdAt', entry->>'created_at')::timestamptz END,
               sale.created_at,
               now()
             )
        FROM public.store_orders AS sale
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(sale.status_history, '[]'::jsonb))
          WITH ORDINALITY AS entries(entry, ordinality)
      ON CONFLICT (id) DO NOTHING
    `);
  }

  private async cacheOrder(order: OrderEntity) {
    if (this.isRedisConnected && this.redisClient) {
      try {
        await this.redisClient.set(`order:${order.id}`, JSON.stringify(order), 'EX', 86400);
      } catch {}
    }
  }

  private async cacheInventoryStock(storeId: string, productId: string, quantityAvailable: number) {
    if (this.isRedisConnected && this.redisClient) {
      try {
        await this.redisClient.set(`stock:${storeId}:${productId}`, String(quantityAvailable), 'EX', 86400);
      } catch {}
    }
  }

  async getOrderPaymentTransactions(orderIds: string[]): Promise<Map<string, OrderPaymentTransaction[]>> {
    const ids = [...new Set(orderIds.map((id) => String(id || '').trim()).filter((id) => this.isUuid(id)))];
    if (!ids.length || !this.isDbConnected || !this.dataSource) return new Map();
    const rows = await this.dataSource.query(
      `SELECT payment.id::text AS id,
              payment.order_id::text AS order_id,
              payment.provider,
              payment.provider_transaction_id,
              payment.payment_method,
              payment.payment_method_title,
              payment.amount::text AS amount,
              payment.currency,
              payment.status,
              payment.is_void,
              payment.refund_amount::text AS refund_amount,
              payment.refundable_remaining::text AS refundable_remaining,
              payment.payment_at,
              payment.metadata->>'voided_amount' AS voided_amount,
              payment.payment_gateway_response
        FROM public.store_pos_payments AS payment
        WHERE payment.order_id = ANY($1::uuid[])
          AND payment.deleted_at IS NULL
          AND payment.entry_type = 'payment'
          AND (
            lower(replace(replace(payment.payment_method, '_', '-'), ' ', '-'))
              IN ('card', 'pos-card', 'credit', 'debit', 'credit-card', 'debit-card', 'cardpayment', 'card-payment')
            OR lower(replace(replace(COALESCE(payment.payment_method_title, ''), '_', '-'), ' ', '-'))
              IN ('card', 'card-payment', 'cardpayment', 'credit-card', 'debit-card')
          )
        ORDER BY payment.payment_at ASC, payment.created_at ASC`,
      [ids],
    ) as CardPaymentTransactionRow[];
    return groupOrderPaymentTransactions(rows);
  }
}

export interface RejectedDiscount {
  group: string;
  id: string;
  code: string;
  productId?: string;
  ruleIds?: string[];
  applications: number;
  usageCount: number;
  usageLimit: number;
}

export class DiscountLimitExceeded extends Error {
  constructor(readonly discounts: RejectedDiscount[]) {
    super('Discount usage limit exceeded');
  }
}

interface Confirmation {
  storeId: string;
  clientOrderId: string;
  requestHash: string;
  discounts: RejectedDiscount[];
  revisedTotal: number;
  expires: number;
}

// The client resends the original request with this reference and clientOrderId.
// Exclude transport fields so the same request can be retried unchanged.
export function discountRequestHash(request: Record<string, unknown>): string {
  const { discountConfirmation: _confirmation, clientOrderId: _clientId, ...order } = request;
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]))
      : value;
  return createHash('sha256').update(JSON.stringify(canonical(order))).digest('hex');
}

function signature(payload: string): Buffer {
  return createHmac('sha256', jwtSecret()).update(`order-discount-confirmation:${payload}`).digest();
}

export function createDiscountConfirmation(data: Omit<Confirmation, 'expires'>): string {
  const payload = Buffer.from(JSON.stringify({ ...data, expires: Date.now() + 15 * 60_000 })).toString('base64url');
  return `${payload}.${signature(payload).toString('base64url')}`;
}

export function readDiscountConfirmation(reference: unknown, storeId: string, clientOrderId: string, hash: string): Confirmation {
  const invalid = () => new BadRequestException('Invalid or expired discount confirmation');
  if (typeof reference !== 'string') throw invalid();
  const [payload, supplied, extra] = reference.split('.');
  if (!payload || !supplied || extra) throw invalid();
  const expected = signature(payload);
  const actual = Buffer.from(supplied, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid();
  let data: Confirmation;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Confirmation; } catch { throw invalid(); }
  if (data.storeId !== storeId || data.clientOrderId !== clientOrderId || data.requestHash !== hash
    || data.expires <= Date.now() || !Array.isArray(data.discounts)) throw invalid();
  return data;
}

export function removeRejectedDiscounts(payload: Record<string, any>, discounts: RejectedDiscount[]): void {
  const codes = new Set(discounts.map((discount) => discount.code.toLowerCase()).filter(Boolean));
  const originalCoupons = Array.isArray(payload.coupon_lines) ? payload.coupon_lines : [];
  const removedCoupon = originalCoupons.some((line: any) => codes.has(String(line?.code || '').trim().toLowerCase()));
  if (Array.isArray(payload.coupon_lines)) {
    payload.coupon_lines = payload.coupon_lines.filter((line: any) => !codes.has(String(line?.code || '').trim().toLowerCase()));
  }
  if (Array.isArray(payload.meta_data)) {
    payload.meta_data = payload.meta_data.filter((entry: any) => !(
      ['_pinaka_discount_code', 'pinaka_discount_code', 'discount_code', '_discount_code'].includes(String(entry?.key || '').toLowerCase())
      && codes.has(String(entry?.value || '').trim().toLowerCase())
    ));
  }
  if (Array.isArray(payload.fee_lines) && !(payload.coupon_lines?.length)) {
    payload.fee_lines = payload.fee_lines.filter((fee: any) => !/^coupon[\s_-]+discount$/i.test(String(fee?.name || fee?.fee_name || '').trim()));
  }
  for (const line of Array.isArray(payload.line_items) ? payload.line_items : []) {
    const entries = Array.isArray(line.meta_data) ? line.meta_data : [];
    const value = (keys: string[]) => String(entries.find((entry: any) => keys.includes(String(entry?.key || '').toLowerCase()))?.value ?? '').trim().toLowerCase();
    const rule = value(['_pos_discount_rule_id', 'pos_discount_rule_id', 'discount_rule_id']);
    const match = discounts.some((discount) => rule
      ? discount.ruleIds?.includes(rule) || rule === `${discount.group === 'auto' ? 'auto_' : discount.group === 'mix_match' ? 'mm_' : 'mp_'}${discount.id.toLowerCase()}`
        || rule === discount.id.toLowerCase()
      : Boolean(discount.productId && String(line.product_id ?? line.productId ?? '') === discount.productId));
    if (!match && !removedCoupon) continue;
    if (match) {
      line.meta_data = entries.filter((entry: any) => !/^(?:_?pos_(?:auto_discount|discount_amount|discount_type|discount_rule_id|discount_application_count|multipack_discount|mix_match_discount|mixmatch_discount)|discount_rule_id|discount_application_count|application_count)$/i.test(String(entry?.key || '')));
    }
    if (line.subtotal !== undefined) {
      line.total = line.subtotal;
      const quantity = Number(line.quantity || 1);
      if (quantity > 0) {
        line.price = Number(line.subtotal) / quantity;
        line.unit_price = line.price;
      }
    }
  }
}

export function hasChargedPayment(payload: Record<string, any>): boolean {
  if (payload.set_paid === true || payload.date_paid || payload.transaction_id || payload.transactionId
    || Number(payload.amount_paid || 0) > 0) return true;
  const metadata = Array.isArray(payload.meta_data) ? payload.meta_data : [];
  const pos = metadata.find((entry: any) => entry?.key === '_pos_payments')?.value;
  if (metadata.some((entry: any) => ['pos_cash_paid', '_pos_cash_paid'].includes(entry?.key) && Number(entry.value) > 0)) return true;
  const payments = [...(Array.isArray(payload.payments) ? payload.payments : []), ...(Array.isArray(pos) ? pos : [])];
  return payments.some((payment: any) => ['completed', 'paid', 'captured', 'success'].includes(String(payment?.status || '').toLowerCase())
    || Boolean(payment?.transaction_id || payment?.provider_transaction_id || payment?.payment_gateway_response));
}

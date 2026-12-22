import { BadGatewayException, BadRequestException, HttpException, Inject, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { OrderoutClient } from './orderout.client';
import { OrderoutOnboardingResponseDto } from './orderout-onboarding.dto';
import {
  OnboardingMerchantRow,
  OnboardingStoreRow,
  OrderOutStoreMapping,
  OrderoutOnboardingRepository,
} from './orderout-onboarding.repository';

export interface OrderOutPosLineItem {
  product_id: string;
  name: string;
  quantity: number;
  price: number;
  subtotal: string;
  total: string;
  subtotal_tax?: string;
  total_tax?: string;
  taxes?: Array<{ total: string; subtotal: string }>;
  meta_data: Array<{ key: string; value: string; display_key?: string; display_value?: string }>;
}

export interface OrderOutPosFeeLine {
  name: string;
  total: string;
  tax_class: '';
  tax_status: 'none';
  total_tax: '0.00';
}

export interface OrderOutPosPayment {
  method: 'card' | 'cash' | 'upi' | 'store_credit';
  method_title: string;
  amount: number;
  status: 'completed' | 'pending';
  provider: 'orderout';
  transaction_id?: string;
}

export interface OrderOutPosOrder {
  store_id: string;
  merchant_id: string;
  status: string;
  created_via: 'orderout';
  customer_name: string;
  customer_phone: string;
  billing: {
    first_name: string;
    last_name: string;
    phone: string;
    address_1: string;
    city: string;
    state: string;
    postcode: string;
    country: string;
  };
  orderType: 'ONLINE_WEB' | 'ONLINE_DELIVERY' | 'DINE_IN';
  payment_method: 'CARD' | 'CASH' | 'UPI' | 'STORE_CREDIT';
  payment_method_title: string;
  set_paid: boolean;
  payments: OrderOutPosPayment[];
  subtotal: number;
  taxAmount: number;
  discountAmount: number;
  tipAmount: number;
  total_tax: number;
  cart_tax: number;
  shipping_total: number;
  total?: number;
  line_items: OrderOutPosLineItem[];
  fee_lines: OrderOutPosFeeLine[];
  coupon_lines: Array<{ code: string; discount: string }>;
  tax_lines: Array<{ rate_code: string; label: string; tax_total: string; shipping_tax_total: string }>;
  meta_data: Array<{ key: string; value: unknown }>;
}

@Injectable()
export class OrderoutOnboardingService {
  constructor(
    @Inject(OrderoutOnboardingRepository)
    private readonly repository: OrderoutOnboardingRepository,
    @Inject(OrderoutClient)
    private readonly orderout: OrderoutClient,
  ) {}

  async onboard(merchant_key: string, store_key: string): Promise<OrderoutOnboardingResponseDto> {
    const placed = await this.syncStore(merchant_key, store_key);
    return {
      success: true,
      merchant_id: placed.merchant_id,
      store_id: placed.store_id,
      orderout_account_id: placed.orderout_account_id,
      orderout_restaurant_id: placed.orderout_restaurant_id,
      already_onboarded: placed.already_mapped,
    };
  }

  async syncMerchantAccount(merchant_key: string) {
    const merchant = await this.repository.findMerchant(merchant_key);
    if (!merchant) throw new NotFoundException(`Merchant '${merchant_key}' was not found`);
    return {
      success: true,
      merchant_id: merchant.id,
      orderout_account_id: this.centralAccountId(),
      already_mapped: true,
      remote_updated: false,
    };
  }

  async mappingStatus(merchant_key: string, store_key: string) {
    const merchant = await this.repository.findMerchant(merchant_key);
    if (!merchant) throw new NotFoundException(`Merchant '${merchant_key}' was not found`);
    const store = await this.repository.findStore(store_key);
    if (!store) throw new NotFoundException(`Store '${store_key}' was not found`);
    if (store.merchant_id !== merchant.id) {
      throw new BadRequestException('Store does not belong to this merchant');
    }
    const accountId = this.centralAccountId();
    const restaurant = await this.repository.findRestaurant(store.id);
    const onCentralAccount = restaurant?.orderout_account_id === accountId;
    return {
      success: true,
      merchant_id: merchant.id,
      store_id: store.id,
      orderout_account_id: accountId,
      orderout_restaurant_id: onCentralAccount ? restaurant.orderout_restaurant_id : null,
      pos_uuid: store.id,
      mapped: onCentralAccount,
    };
  }

  async syncStore(merchant_key: string, store_key: string) {
    const merchant = await this.repository.findMerchant(merchant_key);
    if (!merchant) throw new NotFoundException(`Merchant '${merchant_key}' was not found`);
    const store = await this.repository.findStore(store_key);
    if (!store) throw new NotFoundException(`Store '${store_key}' was not found`);
    if (store.merchant_id !== merchant.id) {
      throw new BadRequestException('Store does not belong to this merchant');
    }

    const accountId = this.centralAccountId();
    const existing_restaurant = await this.repository.findRestaurant(store.id);
    if (existing_restaurant?.orderout_account_id === accountId) {
      const request = this.restaurantUpdateBody(store);
      const result = await this.orderout.updateRestaurant(existing_restaurant.orderout_restaurant_id, request);
      if (result.status !== 200) {
        await this.repository.markRestaurantError(store.id, JSON.stringify(result.body));
        const status = result.status === 400 || result.status === 409 ? result.status : 502;
        throw new HttpException({ success: false, orderout_status: result.status, orderout: result.body }, status);
      }
      await this.repository.updateRestaurantSnapshot(store.id, request, result.body);
      return {
        success: true,
        merchant_id: merchant.id,
        store_id: store.id,
        orderout_account_id: accountId,
        orderout_restaurant_id: existing_restaurant.orderout_restaurant_id,
        already_mapped: true,
        remote_updated: true,
      };
    }

    if (existing_restaurant) {
      await this.releasePosUuid(existing_restaurant.orderout_restaurant_id);
    }
    const created = await this.createMappedRestaurant(merchant, store, accountId, Boolean(existing_restaurant));
    return {
      success: true,
      merchant_id: merchant.id,
      store_id: store.id,
      orderout_account_id: accountId,
      orderout_restaurant_id: created.orderout_restaurant_id,
      already_mapped: false,
      remote_updated: false,
    };
  }

  async publishStoreMenu(store_key: string, menu_id: string) {
    const store = await this.repository.findStore(store_key);
    if (!store) throw new NotFoundException(`Store '${store_key}' was not found`);
    const accountId = this.centralAccountId();
    const restaurant = await this.repository.findRestaurant(store.id);
    if (!restaurant || restaurant.orderout_account_id !== accountId) {
      throw new BadRequestException('Publish this store to OrderOut before publishing the menu');
    }
    const menu = await this.repository.findOrderOutMenu(store.id, menu_id);
    if (!menu) throw new NotFoundException('OrderOut menu was not found');
    const items = menu.menu_data?.items;
    if (!Array.isArray(items) || !items.length) {
      throw new BadRequestException('Save the OrderOut menu before publishing');
    }
    const result = await this.orderout.uploadMenu(restaurant.orderout_restaurant_id, menu.orderout_menu_id, menu.menu_data);
    if (result.status < 200 || result.status >= 300 || !result.menu_id) {
      const status = result.status === 400 || result.status === 409 ? result.status : 502;
      throw new HttpException({ success: false, orderout_status: result.status, orderout: result.body }, status);
    }
    await this.repository.markMenuPublished(store.id, menu.id, {
      orderout_restaurant_id: restaurant.orderout_restaurant_id,
      orderout_menu_id: result.menu_id,
      orderout_publish_status: 'UPLOADED',
      orderout_last_published_at: new Date().toISOString(),
    });
    return {
      success: true,
      store_id: store.id,
      orderout_account_id: accountId,
      orderout_restaurant_id: restaurant.orderout_restaurant_id,
      orderout_menu_id: result.menu_id,
      status: 'UPLOADED',
    };
  }

  

  private centralAccountId(): string {
    const accountId = process.env.ORDEROUT_ACCOUNT_ID?.trim();
    if (!accountId) throw new InternalServerErrorException('ORDEROUT_ACCOUNT_ID is not configured');
    return accountId;
  }

  private async releasePosUuid(restaurantId: string): Promise<void> {
    const result = await this.orderout.updatePosUuid(restaurantId, `retired-${restaurantId}`);
    if (result.status === 200 || result.status === 404) return;
    const status = result.status === 400 || result.status === 409 || result.status === 403 ? result.status : 502;
    throw new HttpException({ success: false, orderout_status: result.status, orderout: result.body }, status);
  }

  private async createMappedRestaurant(
    merchant: OnboardingMerchantRow,
    store: OnboardingStoreRow,
    orderout_account_id: string,
    replace: boolean,
  ) {
    const missing = [
      ['store_name', store.store_name],
      ['address_line1', store.address_line1],
      ['city', store.city],
      ['state', store.state],
      ['postal_code', store.postal_code],
      ['country', store.country],
    ].filter(([, value]) => !value?.trim()).map(([name]) => name);
    if (missing.length) throw new BadRequestException(`OrderOut restaurant requires: ${missing.join(', ')}`);

    const request = {
      street_address: store.address_line1!.trim(),
      city: store.city!.trim(),
      state: store.state!.trim(),
      zipcode: store.postal_code!.trim(),
      country: store.country!.trim(),
      name: store.store_name.trim(),
      pos_uuid: store.id,
    };
    const result = await this.orderout.createRestaurant(orderout_account_id, request);
    if (result.status !== 200 || !result.restaurant_id) {
      const status = result.status === 400 || result.status === 409 || result.status === 503 ? result.status : 502;
      throw new HttpException({ success: false, orderout_status: result.status, orderout: result.body }, status);
    }
    if (replace) {
      await this.repository.replaceRestaurant(store.id, orderout_account_id, result.restaurant_id, request, result.body);
    } else {
      await this.repository.saveRestaurant(merchant.id, store.id, orderout_account_id, result.restaurant_id, request, result.body);
    }
    return { orderout_restaurant_id: result.restaurant_id };
  }

  private restaurantUpdateBody(store: OnboardingStoreRow): Record<string, string> {
    const missing = [
      ['address_line1', store.address_line1],
      ['city', store.city],
      ['state', store.state],
      ['postal_code', store.postal_code],
      ['country', store.country],
    ].filter(([, value]) => !value?.trim()).map(([name]) => name);
    if (missing.length) throw new BadRequestException(`OrderOut restaurant requires: ${missing.join(', ')}`);
    const body: Record<string, string> = {
      pos_uuid: store.id,
      street_address_1: store.address_line1!.trim(),
      street_address_2: store.address_line2?.trim() || '',
      city: store.city!.trim(),
      state: store.state!.trim(),
      zipcode: store.postal_code!.trim(),
      country: store.country!.trim(),
      phone_number: store.phone?.trim() || '',
    };
    if (store.timezone?.trim()) body.timezone = store.timezone.trim();
    return body;
  }

  async getStoreMappingByOrderOutRestaurantId(orderout_restaurant_id: string): Promise<OrderOutStoreMapping> {
    return this.requireCentralMapping(
      await this.repository.findActiveMappingByRestaurantId(orderout_restaurant_id),
      orderout_restaurant_id,
    );
  }

  async getStoreMappingByPosUuid(pos_uuid: string): Promise<OrderOutStoreMapping> {
    return this.requireCentralMapping(
      await this.repository.findActiveMappingByPosUuid(pos_uuid),
      pos_uuid,
    );
  }

  async getMerchantByStoreId(store_id: string): Promise<{ merchant_id: string; store_id: string }> {
    const store = await this.repository.findStore(store_id);
    if (!store) throw new NotFoundException(`Store '${store_id}' was not found`);
    const merchant = await this.repository.findMerchant(store.merchant_id);
    if (!merchant) throw new NotFoundException(`Merchant '${store.merchant_id}' was not found`);
    return { merchant_id: merchant.id, store_id: store.id };
  }

  async receiveOrder(body: Record<string, unknown>) {
    const event = typeof body.event === 'string' ? body.event : 'received';
    const reference = this.readOrderOutRestaurantReference(body);
    if (!reference.restaurant_id && !reference.pos_uuid) {
      throw new BadRequestException('OrderOut webhook is missing destination.restaurantId');
    }

    const mapping = reference.restaurant_id
      ? await this.getStoreMappingByOrderOutRestaurantId(reference.restaurant_id)
      : await this.getStoreMappingByPosUuid(reference.pos_uuid!);

    // if (reference.pos_uuid && mapping.store_id !== reference.pos_uuid) {
    //   throw new BadRequestException('OrderOut restaurant id does not match the POS store id in the webhook');
    // }

    const merchant = await this.getMerchantByStoreId(mapping.store_id);
    if (merchant.merchant_id !== mapping.merchant_id) {
      throw new BadRequestException('Mapped store does not belong to the mapped merchant');
    }
    const pos_order = this.convertOrderOutToPosOrder(body, mapping);
    const saved = await this.saveOrderOutOrder(pos_order, body);
    console.log(
      `[OrderOut order] ${event} store=${mapping.store_id} merchant=${mapping.merchant_id} restaurant=${mapping.orderout_restaurant_id} order=${String(saved.order_id || '')} duplicate=${saved.duplicate === true}`,
    );
    return {
      success: true,
      received: true,
      event,
      merchant_id: mapping.merchant_id,
      store_id: mapping.store_id,
      orderout_account_id: mapping.orderout_account_id,
      orderout_restaurant_id: mapping.orderout_restaurant_id,
      order_id: saved.order_id ?? null,
      order_number: saved.order_number ?? null,
      client_order_id: saved.client_order_id ?? null,
      duplicate: saved.duplicate === true,
      cancelled: saved.cancelled === true,
    };
  }

  private async saveOrderOutOrder(
    posOrder: OrderOutPosOrder,
    original: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const base = (process.env.ORDER_SERVICE_URL || 'http://127.0.0.1:3002').replace(/\/$/, '');
    const key = process.env.ORDEROUT_API_KEY?.trim();
    if (!key) throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    let response: Response;
    try {
      response = await fetch(`${base}/api/v1/orders/orderout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-orderout-ingest': key,
        },
        body: JSON.stringify({
          pos_order: posOrder,
          orderout_order_payload: original,
        }),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new BadGatewayException('Order service did not respond');
    }
    const raw = await response.text();
    let parsed: Record<string, unknown> = {};
    if (raw) {
      try {
        const value = JSON.parse(raw) as unknown;
        parsed = value && typeof value === 'object' && !Array.isArray(value)
          ? value as Record<string, unknown>
          : { message: raw };
      } catch {
        parsed = { message: raw };
      }
    }
    if (response.status < 200 || response.status >= 300) {
      throw new HttpException(parsed, response.status);
    }
    return parsed;
  }

  private async requireCentralMapping(
    mapping: OrderOutStoreMapping | null,
    reference: string,
  ): Promise<OrderOutStoreMapping> {
    if (!mapping) {
      throw new NotFoundException(`OrderOut restaurant '${reference}' is not mapped to an active store`);
    }
    if (mapping.orderout_account_id !== this.centralAccountId()) {
      throw new BadRequestException('OrderOut restaurant is not on the configured account');
    }
    return mapping;
  }

  private readOrderOutRestaurantReference(body: Record<string, unknown>): {
    restaurant_id: string | null;
    pos_uuid: string | null;
  } {
    const payload = this.recordValue(body.payload);
    const destinations = [body.destination, payload?.destination].filter((value): value is Record<string, unknown> =>
      this.recordValue(value) !== null,
    );
    const restaurantIds = new Set<string>();
    const posUuids = new Set<string>();
    for (const destination of destinations) {
      for (const key of ['restaurantId', 'restaurant_id', 'externalRestaurantId', 'external_restaurant_id'] as const) {
        const text = this.identifierText(destination[key]);
        if (!text) continue;
        if (/^\d+$/.test(text)) restaurantIds.add(text);
        else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) {
          posUuids.add(text.toLowerCase());
        }
      }
    }
    if (restaurantIds.size > 1) throw new BadRequestException('OrderOut webhook contains more than one restaurant id');
    if (posUuids.size > 1) throw new BadRequestException('OrderOut webhook contains more than one POS store id');
    return {
      restaurant_id: restaurantIds.values().next().value ?? null,
      pos_uuid: posUuids.values().next().value ?? null,
    };
  }

  private recordValue(value: unknown): Record<string, unknown> | null {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return null;
  }

  private identifierText(value: unknown): string | null {
    if (typeof value === 'string') return value.trim() || null;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    return null;
  }

  convertOrderOutToPosOrder(
      body: Record<string, unknown>,
      mapping: OrderOutStoreMapping,
    ): OrderOutPosOrder {
      const source = this.recordValue(body.source) ?? {};
      const payload = this.recordValue(body.payload);
      const order = this.recordValue(payload?.order);
      if (!order) throw new BadRequestException('OrderOut webhook is missing payload.order');
      const customer = this.recordValue(payload?.customer) ?? {};
      const externalReference = this.identifierText(source.externalReferenceId)
        ?? this.identifierText(source.orderNumber)
        ?? this.identifierText(order.id);
      if (!externalReference) {
        throw new BadRequestException('OrderOut webhook is missing source.externalReferenceId');
      }

      const line_items = this.mapOrderOutItemsToPosItems(order.items);
      const headerDiscount = this.orderOutMoney(order.discount ?? order.discountAmount) ?? 0;
      const coupon_lines = this.mapOrderOutCouponsToPosCoupons(order, headerDiscount);
      const discount = headerDiscount > 0
        ? headerDiscount
        : this.roundMoney(coupon_lines.reduce((sum, line) => sum + Number(line.discount), 0));
      const explicitTax = this.orderOutMoney(order.tax);
      const tax = explicitTax ?? this.roundMoney(
        line_items.reduce((sum, line) => sum + Number(line.total_tax ?? 0), 0),
      );
      const subtotal = this.orderOutMoney(order.subtotal)
        ?? this.roundMoney(line_items.reduce((sum, line) => sum + Number(line.subtotal), 0));
      const tip = this.orderOutMoney(order.gratuity ?? order.tip ?? order.tipAmount) ?? 0;
      const shipping = this.orderOutMoney(order.deliveryCharge ?? order.delivery_charge) ?? 0;
      const total = this.orderOutMoney(order.total);
      const payment = this.mapOrderOutPaymentToPosPayment(
        body,
        total ?? this.roundMoney(subtotal + tax + shipping + tip - discount),
        externalReference,
      );
      const orderNumber = this.identifierText(source.orderNumber);
      const placedOn = this.identifierText(source.placedOn);
      const notes = this.identifierText(order.orderNotes ?? order.order_notes);
      const deliveryNotes = this.identifierText(customer.deliveryNotes ?? customer.delivery_notes);
      const address = [
        customer.streetName ?? customer.street_name,
        customer.city,
        customer.state,
        customer.zipCode ?? customer.zip_code,
      ].map((part) => this.identifierText(part)).filter((part): part is string => Boolean(part));
      const billing = this.mapOrderOutBilling(customer, this.identifierText(customer.customerName ?? customer.customer_name) ?? 'Walk-in Customer');

      const meta_data: Array<{ key: string; value: unknown }> = [
        { key: '_pos_client_order_id', value: externalReference },
        { key: '_pos_order_tax', value: tax },
        { key: '_pos_payments', value: payment.payments },
        { key: 'orderout_event', value: this.identifierText(body.event) ?? 'received' },
        { key: 'orderout_restaurant_id', value: mapping.orderout_restaurant_id },
      ];
      if (orderNumber) meta_data.push({ key: 'orderout_order_number', value: orderNumber });
      if (placedOn) meta_data.push({ key: 'orderout_placed_on', value: placedOn });
      if (address.length) meta_data.push({ key: 'delivery_address', value: address.join(', ') });
      if (deliveryNotes) meta_data.push({ key: 'delivery_notes', value: deliveryNotes });
      if (notes) meta_data.push({ key: 'order_notes', value: notes });

      return {
        store_id: mapping.store_id,
        merchant_id: mapping.merchant_id,
        status: this.mapOrderOutStatus(body.event),
        created_via: 'orderout',
        customer_name: billing.customer_name,
        customer_phone: billing.phone,
        billing: billing.billing,
        orderType: this.mapOrderOutOrderType(order.orderType ?? order.order_type),
        payment_method: payment.payment_method,
        payment_method_title: payment.payment_method_title,
        set_paid: payment.set_paid,
        payments: payment.payments,
        subtotal,
        taxAmount: tax,
        discountAmount: discount,
        tipAmount: tip,
        total_tax: tax,
        cart_tax: tax,
        shipping_total: shipping,
        ...(total !== undefined ? { total } : {}),
        line_items,
        fee_lines: this.mapOrderOutFeesToPosFees(order),
        coupon_lines,
        tax_lines: [{
          rate_code: 'ORDEROUT-TAX',
          label: 'Tax',
          tax_total: tax.toFixed(2),
          shipping_tax_total: '0.00',
        }],
        meta_data,
      };
    }

    mapOrderOutItemsToPosItems(items: unknown): OrderOutPosLineItem[] {
      if (items === undefined || items === null) return [];
      if (!Array.isArray(items)) throw new BadRequestException('OrderOut payload.order.items must be an array');
      return items.map((entry) => {
        const item = this.recordValue(entry);
        if (!item) throw new BadRequestException('OrderOut order item must be an object');
        const quantity = this.orderOutQuantity(item.quantity);
        const total = this.orderOutMoney(item.total);
        const unit = this.orderOutMoney(item.price);
        const explicitDiscount = this.orderOutMoney(item.discount ?? item.discountAmount);
        const lineTotal = total
          ?? (unit !== undefined
            ? this.roundMoney(unit * quantity - (explicitDiscount ?? 0))
            : 0);
        const lineSubtotal = unit !== undefined ? this.roundMoney(unit * quantity) : this.roundMoney(lineTotal + (explicitDiscount ?? 0));
        const productId = this.identifierText(item.external_id)
          ?? this.identifierText(item.externalId)
          ?? this.identifierText(item.id)
          ?? '';
        const meta_data: Array<{ key: string; value: string; display_key?: string; display_value?: string }> = [];
        const orderOutItemId = this.identifierText(item.id);
        if (orderOutItemId) meta_data.push({ key: 'orderout_item_id', value: orderOutItemId });
        const note = this.identifierText(item.note);
        if (note) meta_data.push({ key: 'note', value: note, display_key: 'Note', display_value: note });
        for (const modifier of this.orderOutModifiers(item.modifiers ?? item.addons ?? item.add_ons)) {
          const price = modifier.price.toFixed(2);
          const display = modifier.quantity === 1 ? price : `${modifier.quantity} x ${price}`;
          meta_data.push({
            key: modifier.name,
            value: price,
            display_key: modifier.name,
            display_value: display,
          });
          if (modifier.id) {
            meta_data.push({ key: 'orderout_modifier_id', value: modifier.id, display_key: modifier.name, display_value: modifier.id });
          }
        }
        const lineDiscount = explicitDiscount ?? this.roundMoney(lineSubtotal - lineTotal);
        if (lineDiscount > 0) {
          meta_data.push({
            key: '_pos_line_discount',
            value: lineDiscount.toFixed(2),
            display_key: 'Discount',
            display_value: lineDiscount.toFixed(2),
          });
        }
        const itemTax = this.orderOutMoney(item.tax ?? item.taxAmount ?? item.total_tax);
        return {
          product_id: productId,
          name: this.identifierText(item.name) ?? 'Sales Item',
          quantity,
          price: unit ?? (quantity > 0 ? this.roundMoney(lineTotal / quantity) : lineTotal),
          subtotal: lineSubtotal.toFixed(2),
          total: lineTotal.toFixed(2),
          ...(itemTax !== undefined ? {
            subtotal_tax: itemTax.toFixed(2),
            total_tax: itemTax.toFixed(2),
            taxes: [{ total: itemTax.toFixed(2), subtotal: itemTax.toFixed(2) }],
          } : {}),
          meta_data,
        };
      });
    }

    mapOrderOutFeesToPosFees(order: Record<string, unknown>): OrderOutPosFeeLine[] {
      const raw = order.fees ?? order.fee_lines;
      const fees = Array.isArray(raw) ? raw.flatMap((entry) => {
        const fee = this.recordValue(entry);
        if (!fee) return [];
        const name = this.identifierText(fee.name ?? fee.label) ?? 'Fee';
        if (/delivery/i.test(name)) return [];
        const amount = this.orderOutMoney(fee.total ?? fee.amount ?? fee.price);
        if (amount === undefined) return [];
        return [this.posFee(name, amount)];
      }) : [];
      const serviceFee = this.orderOutMoney(order.serviceFee ?? order.service_fee);
      if (serviceFee !== undefined) fees.push(this.posFee('Service Fee', serviceFee));
      const surcharge = this.orderOutMoney(order.surcharge);
      if (surcharge !== undefined) fees.push(this.posFee('Surcharge', surcharge));
      return fees;
    }

    mapOrderOutCouponsToPosCoupons(
      order: Record<string, unknown>,
      headerDiscount: number,
    ): Array<{ code: string; discount: string }> {
      const raw = order.coupons ?? order.coupon_lines;
      if (Array.isArray(raw)) {
        return raw.flatMap((entry) => {
          const coupon = this.recordValue(entry);
          if (!coupon) return [];
          const code = this.identifierText(coupon.code ?? coupon.name);
          const amount = this.orderOutMoney(coupon.discount ?? coupon.amount ?? coupon.total);
          if (!code || amount === undefined) return [];
          return [{ code, discount: amount.toFixed(2) }];
        });
      }
      const code = this.identifierText(order.coupon ?? order.couponCode ?? order.coupon_code);
      if (code && headerDiscount > 0) return [{ code, discount: headerDiscount.toFixed(2) }];
      if (headerDiscount > 0) return [{ code: 'ORDEROUT', discount: headerDiscount.toFixed(2) }];
      return [];
    }

    mapOrderOutPaymentToPosPayment(
      body: Record<string, unknown>,
      amount: number,
      externalReference: string,
    ): {
      payment_method: 'CARD' | 'CASH' | 'UPI' | 'STORE_CREDIT';
      payment_method_title: string;
      set_paid: boolean;
      payments: OrderOutPosPayment[];
    } {
      const source = this.recordValue(body.source);
      const order = this.recordValue(this.recordValue(body.payload)?.order);
      const payment = this.recordValue(order?.payment);
      const company = this.recordValue(source?.deliveryCompany ?? source?.delivery_company);
      const tender = (
        this.identifierText(payment?.type)
        ?? this.identifierText(payment?.method)
        ?? this.identifierText(payment?.payment_method)
        ?? ''
      ).toUpperCase();
      const payment_method = tender.includes('CASH') ? 'CASH'
        : tender.includes('UPI') ? 'UPI'
          : tender.includes('CREDIT') ? 'STORE_CREDIT'
            : 'CARD';
      const method = payment_method === 'STORE_CREDIT' ? 'store_credit' : payment_method.toLowerCase() as OrderOutPosPayment['method'];
      const status = (this.identifierText(payment?.status) ?? '').toUpperCase();
      const set_paid = status === 'PAID' || status === 'COMPLETED' || status === 'COMPLETE';
      const payment_method_title = this.identifierText(company?.name)
        ?? this.identifierText(payment?.method)
        ?? 'OrderOut';
      const transactionId = this.identifierText(payment?.transactionId ?? payment?.transaction_id ?? payment?.reference);
      return {
        payment_method,
        payment_method_title,
        set_paid,
        payments: [{
          method,
          method_title: payment_method_title,
          amount,
          status: set_paid ? 'completed' : 'pending',
          provider: 'orderout',
          ...(transactionId ? { transaction_id: transactionId } : {}),
        }],
      };
    }

  private mapOrderOutStatus(event: unknown): string {
    const text = (this.identifierText(event) ?? 'received').toLowerCase();
    if (text === 'cancelled' || text === 'canceled') return 'cancelled';
    if (text === 'accepted') return 'accepted';
    return 'received';
  }

  private mapOrderOutOrderType(value: unknown): 'ONLINE_WEB' | 'ONLINE_DELIVERY' | 'DINE_IN' {
    const text = (this.identifierText(value) ?? '').toUpperCase().replace(/[\s-]+/g, '_');
    if (text === 'DELIVERY') return 'ONLINE_DELIVERY';
    if (text === 'DINE_IN' || text === 'DINEIN') return 'DINE_IN';
    return 'ONLINE_WEB';
  }

  private orderOutModifiers(value: unknown): Array<{ id: string | null; name: string; price: number; quantity: number }> {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new BadRequestException('OrderOut item modifiers must be an array');
    return value.flatMap((entry) => {
      const modifier = this.recordValue(entry);
      if (!modifier) return [];
      const name = this.identifierText(modifier.name)
        ?? this.identifierText(modifier.external_id)
        ?? 'Modifier';
      return [{
        id: this.identifierText(modifier.id),
        name,
        price: this.orderOutMoney(modifier.price) ?? 0,
        quantity: this.orderOutQuantity(modifier.quantity),
      }];
    });
  }

  private orderOutQuantity(value: unknown): number {
    const quantity = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
    if (!Number.isFinite(quantity) || quantity <= 0) return 1;
    return quantity;
  }

  private orderOutMoney(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return this.roundMoney(value);
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return this.roundMoney(Number(value));
    return undefined;
  }

  private roundMoney(value: number): number {
    return Math.round(value * 100) / 100;
  }

    private mapOrderOutBilling(customer: Record<string, unknown>, customerName: string): {
    customer_name: string;
    phone: string;
    billing: OrderOutPosOrder['billing'];
  } {
    const phone = this.identifierText(customer.phoneNumber ?? customer.phone_number) ?? '';
    const parts = customerName.split(/\s+/).filter(Boolean);
    const first_name = parts[0] ?? customerName;
    const last_name = parts.slice(1).join(' ');
    return {
      customer_name: customerName,
      phone,
      billing: {
        first_name,
        last_name,
        phone,
        address_1: this.identifierText(customer.streetName ?? customer.street_name) ?? '',
        city: this.identifierText(customer.city) ?? '',
        state: this.identifierText(customer.state) ?? '',
        postcode: this.identifierText(customer.zipCode ?? customer.zip_code) ?? '',
        country: '',
      },
    };
  }

  private posFee(name: string, amount: number): OrderOutPosFeeLine {
    return { name, total: amount.toFixed(2), tax_class: '', tax_status: 'none', total_tax: '0.00' };
  }
}

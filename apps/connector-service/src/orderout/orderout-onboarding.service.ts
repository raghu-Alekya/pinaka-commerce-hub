import { BadRequestException, HttpException, Inject, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { OrderoutClient } from './orderout.client';
import { OrderoutOnboardingResponseDto } from './orderout-onboarding.dto';
import {
  OnboardingMerchantRow,
  OnboardingStoreRow,
  OrderoutOnboardingRepository,
} from './orderout-onboarding.repository';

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

  async receiveOrder(body: Record<string, unknown>) {
    const event = typeof body.event === 'string' ? body.event : 'received';
    console.log(`[OrderOut order] ${event}`);
    return { success: true, received: true };
  }
}
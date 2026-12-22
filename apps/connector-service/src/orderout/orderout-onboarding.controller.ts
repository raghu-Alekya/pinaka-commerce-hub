import { Body, Controller, Get, Inject, Param, Post } from '@nestjs/common';
import { OrderoutOnboardingResponseDto } from './orderout-onboarding.dto';
import { OrderoutOnboardingService } from './orderout-onboarding.service';

@Controller(['api/v1/orderout', 'connectors/api/v1/orderout', 'api/v1/connectors/orderout'])
export class OrderoutOnboardingController {
  constructor(
    @Inject(OrderoutOnboardingService)
    private readonly onboarding: OrderoutOnboardingService
    ) {}

  @Post('merchants/:merchant_id/stores/:store_id/onboarding')
  onboard(
    @Param('merchant_id') merchant_id: string,
    @Param('store_id') store_id: string,
  ): Promise<OrderoutOnboardingResponseDto> {
    return this.onboarding.onboard(merchant_id, store_id);
  }

  @Post('merchants/:merchant_id/account')
  syncAccount(@Param('merchant_id') merchant_id: string) {
    return this.onboarding.syncMerchantAccount(merchant_id);
  }

  @Get('merchants/:merchant_id/stores/:store_id')
  mapping(
    @Param('merchant_id') merchant_id: string,
    @Param('store_id') store_id: string,
  ) {
    return this.onboarding.mappingStatus(merchant_id, store_id);
  }

  @Post('stores/:store_id/menus/:menu_id/publish')
  publishMenu(
    @Param('store_id') store_id: string,
    @Param('menu_id') menu_id: string,
  ) {
    return this.onboarding.publishStoreMenu(store_id, menu_id);
  }

  @Post('merchants/:merchant_id/stores/:store_id/restaurant')
  syncStore(
    @Param('merchant_id') merchant_id: string,
    @Param('store_id') store_id: string,
  ) {
    return this.onboarding.syncStore(merchant_id, store_id);
  }

  @Post('webhooks/orders')
  receiveOrder(@Body() body: Record<string, unknown>) {
    return this.onboarding.receiveOrder(body);
  }
}
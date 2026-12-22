import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Post, Put, ValidationPipe } from '@nestjs/common';
import { MerchantRepository } from './merchant.repository';
import { MerchantOnboardingDto } from './onboarding.dto';

const validate = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, expectedType: MerchantOnboardingDto });

@Controller('api/v1/merchants')
export class OnboardingController {
  constructor(@Inject(MerchantRepository) private readonly repository: MerchantRepository) {}

  @Post('onboarding')
  async create(@Body(validate) body: MerchantOnboardingDto) {
    if (!body.subscription) throw new BadRequestException('subscription is required when creating a merchant');
    return { success: true, ...await this.repository.saveOnboarding(body, false) };
  }

  @Put(':id/onboarding')
  async update(@Param('id') id: string, @Body(validate) body: MerchantOnboardingDto) {
    if (body.merchant.merchantId !== id) throw new BadRequestException('Merchant code cannot be changed');
    return { success: true, ...await this.repository.saveOnboarding(body, true) };
  }

  @Get(':id/onboarding')
  async get(@Param('id') id: string) {
    const result = await this.repository.getMerchantById(id);
    if (!result.merchant) throw new NotFoundException('Merchant not found');
    const m = result.merchant;
    return { success: true, merchant: {
      code: m.merchantId, business: m.businessDisplayName, display: m.businessDisplayName,
      name: [m.firstName, m.lastName].filter(Boolean).join(' '), email: m.email, phone: m.phone, country: m.country,
      city: m.city, state: m.state, address: m.addressLine1, postal: m.postalCode,
    }, subscription: result.subscription, stores: result.stores.map(store => ({
      ...store.onboardingSetup, merchantId: store.merchantId, storeId: store.id, name: store.storeName,
      type: store.storeType?.storeTypeCode || store.storeTypeId, phone: store.phone, url: store.storeWebsiteUrl, currency: store.currency,
      status: store.status, timezone: store.timezone, country: store.country,
      address: store.addressLine1, city: store.city, state: store.state, zip: store.postalCode,
    })) };
  }
}

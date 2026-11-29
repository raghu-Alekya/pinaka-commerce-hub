import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { StoreSetupModule } from '../master/store-setup/store-setup.module';
import { MerchantModule } from '../merchant/merchant.module';
import { StorePosPaymentsController } from './store-pos-payments.controller';
import { CouponModule } from './coupons/coupon.module';
import { ProductModule } from './products/product.module';

@Module({
  imports: [MerchantModule, StoreSetupModule, CouponModule, ProductModule],
  controllers: [AppController, StorePosPaymentsController],
})
export class StoreModule {}

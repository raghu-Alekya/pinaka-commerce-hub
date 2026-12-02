import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { StoreSetupModule } from '../master/store-setup/store-setup.module';
import { MerchantModule } from '../merchant/merchant.module';
import { StorePosPaymentsController } from './store-pos-payments.controller';
import { CouponModule } from './coupons/coupon.module';
import { ProductModule } from './products/product.module';
import { ProductOptionsService } from './product-options.service';
import { PosEmployeeCatalogGuard } from './pos-employee-catalog.guard';
import { PosAuthModule } from '../pos-auth/pos-auth.module';
import { ProductCategoryModule } from './categories/product-category.module';
import { ProductTagModule } from './tags/product-tag.module';

@Module({
  imports: [MerchantModule, StoreSetupModule, CouponModule, PosAuthModule, ProductModule, ProductCategoryModule, ProductTagModule],
  controllers: [AppController, StorePosPaymentsController],
  providers: [ProductOptionsService, PosEmployeeCatalogGuard],
})
export class StoreModule {}

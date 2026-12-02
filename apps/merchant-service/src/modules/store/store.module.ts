import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { StoreZoneController } from './store-zone.controller';
import { StoreTableController } from './store-table.controller';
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
import { ProductAttributesController } from './product-attributes.controller';
import { ProductAttributesService } from './product-attributes.service';
import { StoreProductTermsController } from './store-product-terms.controller';

@Module({
  imports: [MerchantModule, StoreSetupModule, CouponModule, PosAuthModule, ProductModule, ProductCategoryModule, ProductTagModule],
  controllers: [AppController, StorePosPaymentsController, StoreZoneController, StoreTableController, ProductAttributesController, StoreProductTermsController],
  providers: [ProductOptionsService, PosEmployeeCatalogGuard, ProductAttributesService],
})
export class StoreModule {}

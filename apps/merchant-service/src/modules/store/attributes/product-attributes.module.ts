import { Module } from '@nestjs/common';
import { MerchantModule } from '../../merchant/merchant.module';
import { ProductAttributesController } from './product-attributes.controller';
import { ProductAttributesRepository } from './product-attributes.repository';
import { ProductAttributesService } from './product-attributes.service';
import { StoreProductTermsController } from './store-product-terms.controller';

@Module({
  imports: [MerchantModule],
  controllers: [ProductAttributesController, StoreProductTermsController],
  providers: [ProductAttributesRepository, ProductAttributesService],
  exports: [ProductAttributesService],
})
export class ProductAttributesModule {}

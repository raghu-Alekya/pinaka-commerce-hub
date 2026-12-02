
import { Module } from '@nestjs/common';
import { MerchantModule } from '../../merchant/merchant.module';
import { ProductCategoryController } from './product-category.controller';
import { ProductCategoryRepository } from './product-category.repository';
import { ProductCategoryService } from './product-category.service';

@Module({
  imports: [MerchantModule],
  controllers: [ProductCategoryController],
  providers: [
    ProductCategoryRepository,
    ProductCategoryService,
  ],
  exports: [ProductCategoryService],
})
export class ProductCategoryModule {}

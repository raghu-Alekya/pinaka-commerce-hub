import { Module } from '@nestjs/common';
import { MerchantModule } from '../../merchant/merchant.module';
import { ProductTagController } from './product-tag.controller';
import { ProductTagRepository } from './product-tag.repository';
import { ProductTagService } from './product-tag.service';

@Module({
  imports: [MerchantModule],
  controllers: [ProductTagController],
  providers: [
    ProductTagRepository,
    ProductTagService,
  ],
  exports: [ProductTagService],
})
export class ProductTagModule {}

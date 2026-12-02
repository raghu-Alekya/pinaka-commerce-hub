import { Module } from '@nestjs/common';
import { MerchantModule } from '../../merchant/merchant.module';
import { ProductController } from './product.controller';
import { ProductRepository } from './product.repository';
import { ProductService } from './product.service';
import { ProductCsvImportService } from './product-csv-import.service';
import { StoreUploadImageController } from '../store-upload-image.controller';

@Module({
  imports: [MerchantModule],
  controllers: [ProductController, StoreUploadImageController],
  providers: [ProductService, ProductRepository, ProductCsvImportService],
})
export class ProductModule {}

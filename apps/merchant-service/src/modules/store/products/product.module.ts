import { Module } from '@nestjs/common';
import { MerchantModule } from '../../merchant/merchant.module';
import { ProductController } from './product.controller';
import { ProductRepository } from './product.repository';
import { ProductService } from './product.service';
import { ProductCsvImportService } from './product-csv-import.service';
import { StoreUploadImageController } from '../store-upload-image.controller';
import { StoreProductCatalogController } from './store-product-catalog.controller';
import { MediaController } from '../media.controller';
import { MediaLibraryRepository } from '../media-library.repository';

@Module({
  imports: [MerchantModule],
  controllers: [ProductController, StoreUploadImageController, StoreProductCatalogController, MediaController],
  providers: [ProductService, ProductRepository, ProductCsvImportService, MediaLibraryRepository],
  exports: [ProductService, ProductRepository, MediaLibraryRepository],
})
export class ProductModule {}

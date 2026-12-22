import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { stat, unlink } from 'node:fs/promises';
import { MerchantRepository } from '../../merchant/merchant.repository';
import { ProductRepository } from './product.repository';
import { CsvRowError, mapCsvProduct, WooProductCsvAssembler } from './product-csv-mapper';
import { streamProductCsv } from './product-csv-parser';
import { PRODUCT_CSV_MAX_BYTES } from './product-csv-upload';
import { CreateProductDto } from './product.dto';
import { readPosConfigDocument } from '../../store-pos-configuration/store-pos-config-document';
import { FileStorageService } from '../../file-storage/file-storage.service';
import { MediaLibraryRepository } from '../media-library.repository';

const MAX_RETURNED_ERRORS = 100;

export type ReceivedProductCsv = {
  message: string;
  summary: {
    total_rows: number;
    success_count: number;
    created_count: number;
    updated_count: number;
    failed_count: number;
    warning_count: number;
    skipped_count: number;
    errors_truncated: boolean;
  };
  errors: CsvRowError[];
  warnings: CsvRowError[];
};

@Injectable()
export class ProductCsvImportService {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchants: MerchantRepository,
    @Inject(ProductRepository)
    private readonly products: ProductRepository,
    @Inject(FileStorageService)
    private readonly fileStorage: FileStorageService,
    @Inject(MediaLibraryRepository)
    private readonly mediaLibrary: MediaLibraryRepository,
  ) {}

  async receiveUploadedCsv(
    storeId: string,
    merchantId: string | undefined,
    file: Express.Multer.File | undefined,
    createdBy: string,
  ): Promise<ReceivedProductCsv> {
    try {
      await this.assertStore(storeId, merchantId);
      if (!file?.path) throw new BadRequestException('CSV file is required');
      if (file.buffer?.length) throw new BadRequestException('CSV upload must be stored on disk');
      const fileStat = await stat(file.path);
      if (!fileStat.isFile() || fileStat.size === 0) throw new BadRequestException('CSV file is empty');
      if (fileStat.size > PRODUCT_CSV_MAX_BYTES) throw new BadRequestException('CSV file must be 100 MB or smaller');

      const location = await this.merchants.storeFileLocation(storeId);
      if (!location) throw new NotFoundException(`Store '${storeId}' not found`);
      const mediaUrl = await this.fileStorage.copyStoreMediaFile(
        location.merchantLabel, location.storeName, file.originalname || 'product-import.csv', file.path,
      );
      await this.mediaLibrary.create({
        storeId,
        uploadedBy: createdBy,
        fileName: file.originalname || 'product-import.csv',
        title: `Product import - ${file.originalname || 'product-import.csv'}`,
        caption: 'Product CSV import',
        url: mediaUrl,
        mimeType: file.mimetype || 'text/csv',
        fileSize: fileStat.size,
        mediaType: 'document',
      });

      const taxConfig = await readPosConfigDocument(this.merchants.requireDataSource(), storeId, 'currency_taxes');
      const taxClasses = new Map<string, string>(
        (Array.isArray(taxConfig?.taxClasses) ? taxConfig.taxClasses : [])
          .filter((item: { name?: unknown }) => typeof item?.name === 'string' && item.name.trim())
          .map((item: { name: string }) => [item.name.trim().toLowerCase(), item.name.trim()]),
      );

      const assembler = new WooProductCsvAssembler();
      const errors: CsvRowError[] = [];
      const warnings: CsvRowError[] = [];
      let totalRows = 0;
      let successCount = 0;
      let createdCount = 0;
      let updatedCount = 0;
      let rowNumber = 1;

      const importAssembled = async (product: { row: number; record: { SKU?: string }; variations: unknown[] } | null) => {
        if (!product) return;
        const sku = product.record.SKU?.trim();
        const existing = sku ? await this.products.findOneBySku(storeId, sku) : null;
        const mapped = await mapCsvProduct(product as never, Boolean(existing));
        if ('errors' in mapped) {
          errors.push(...mapped.errors);
          return;
        }
        warnings.push(...mapped.warnings);
        const requestedTaxClass = mapped.dto.tax_class?.trim();
        if (requestedTaxClass) {
          const configuredTaxClass = taxClasses.get(requestedTaxClass.toLowerCase());
          if (configuredTaxClass) mapped.dto.tax_class = configuredTaxClass;
          else {
            delete mapped.dto.tax_class;
            warnings.push({ row: product.row, sku: product.record.SKU, field: 'Tax class', message: `Tax class '${requestedTaxClass}' is not configured for this store; it was not assigned` });
          }
        }
        for (const variation of mapped.dto.variations ?? []) {
          const requestedVariationClass = variation.tax_class?.trim();
          if (!requestedVariationClass) continue;
          const configuredTaxClass = taxClasses.get(requestedVariationClass.toLowerCase());
          if (configuredTaxClass) variation.tax_class = configuredTaxClass;
          else {
            delete variation.tax_class;
            warnings.push({ row: product.row, sku: variation.sku, field: 'Tax class', message: `Variation tax class '${requestedVariationClass}' is not configured for this store; it was not assigned` });
          }
        }
        if (existing && mapped.dto.variations?.length) {
          const savedBySku = new Map<string, string>(
            (existing.payload.variations ?? []).filter(variation => variation.sku && variation.id)
              .map(variation => [variation.sku!.trim().toLowerCase(), String(variation.id)] as const),
          );
          for (const variation of mapped.dto.variations) {
            const savedId = savedBySku.get(variation.sku?.trim().toLowerCase() ?? '');
            if (savedId) (variation as typeof variation & { id: string }).id = savedId;
          }
        }
        try {
          if (existing) {
            await this.products.update(storeId, existing.id, mapped.dto, createdBy);
            updatedCount += 1;
          } else {
            await this.products.create(storeId, mapped.dto as CreateProductDto, createdBy);
            createdCount += 1;
          }
          successCount += 1;
        } catch (error) {
          errors.push({
            row: product.row,
            sku: product.record.SKU,
            field: error instanceof ConflictException ? 'SKU' : undefined,
            message: error instanceof HttpException ? error.message : 'Product insert failed',
          });
        }
      };

      try {
        const parsed = await streamProductCsv(file.path, async (batch) => {
          for (const record of batch) {
            rowNumber += 1;
            await importAssembled(assembler.push(rowNumber, record));
          }
        });
        totalRows = parsed.totalRows;
        await importAssembled(assembler.finish());
        errors.push(...assembler.errors);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid CSV file';
        throw new BadRequestException(message);
      }

      return {
        message: 'Product CSV import completed',
        summary: {
          total_rows: totalRows,
          success_count: successCount,
          created_count: createdCount,
          updated_count: updatedCount,
          failed_count: errors.length,
          warning_count: warnings.length,
          skipped_count: 0,
          errors_truncated: errors.length > MAX_RETURNED_ERRORS,
        },
        errors: errors.slice(0, MAX_RETURNED_ERRORS),
        warnings: warnings.slice(0, MAX_RETURNED_ERRORS),
      };
    } finally {
      if (file?.path) await unlink(file.path).catch(() => undefined);
    }
  }

  private async assertStore(storeId: string, merchantId?: string) {
    const store = await this.merchants.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    if (merchantId && store.merchantId !== merchantId) {
      throw new ForbiddenException('Store does not belong to the authenticated merchant');
    }
    return store;
  }
}

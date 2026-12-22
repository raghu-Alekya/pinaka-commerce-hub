import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { diskStorage, MulterError } from 'multer';

/** Multer counts the file part only. 100 MB is 100 * 1024 * 1024 bytes. */
export const PRODUCT_CSV_MAX_BYTES = 100 * 1024 * 1024;

export const productCsvTempDirectory = join(tmpdir(), 'pch-product-imports');

export const productCsvMulterOptions: MulterOptions = {
  storage: diskStorage({
    destination: (_request, _file, callback) => {
      mkdirSync(productCsvTempDirectory, { recursive: true });
      callback(null, productCsvTempDirectory);
    },
    filename: (_request, _file, callback) => {
      callback(null, `${randomUUID()}.csv`);
    },
  }),
  limits: { fileSize: PRODUCT_CSV_MAX_BYTES },
  fileFilter: (_request, file, callback) => {
    const extension = extname(file.originalname).toLowerCase();
    if (extension !== '.csv') {
      callback(new BadRequestException('Only CSV files are allowed'), false);
      return;
    }
    callback(null, true);
  },
};

export const productCsvUpload = FileInterceptor('file', productCsvMulterOptions);

/**
 * Multer reports an oversized file as MulterError, which is not an HttpException.
 * This filter turns that into the same 400 shape used by the other product routes.
 */
@Catch(MulterError)
export class ProductCsvUploadExceptionFilter implements ExceptionFilter {
  catch(exception: MulterError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<{ status: (code: number) => { json: (body: unknown) => void } }>();
    const request = host.switchToHttp().getRequest<{ file?: { path?: string } }>();
    if (request.file?.path) {
      unlink(request.file.path).catch(() => undefined);
    }
    const message = exception.code === 'LIMIT_FILE_SIZE'
      ? 'CSV file must be 100 MB or smaller'
      : exception.message;
    response.status(HttpStatus.BAD_REQUEST).json({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'Bad Request',
      message,
    });
  }
}
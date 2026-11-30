
import {
  BadRequestException,
  Controller,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseInterceptors,
  Body,
  Inject,
  NotFoundException
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileStorageService } from '../file-storage/file-storage.service';
import { MerchantRepository } from '../merchant/merchant.repository';

const IMAGE_PURPOSES = [
  'product',
  'category',
  'brand',
  'tag',
  'fastkey',
  'other',
] as const;

type StoreFileLocation = {
  storeId: string;
  merchantId: string;
  merchantLabel: string;
  storeName: string;
};

type ImagePurpose = (typeof IMAGE_PURPOSES)[number];

@Controller([
    'connector/api/v1/stores/:storeId/upload-image',
    'api/v1/stores/:storeId/upload-image'
])
export class StoreUploadImageController {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchants: MerchantRepository,
    @Inject(FileStorageService)
    private readonly fileStorageService: FileStorageService,
  ) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: 5 * 1024 * 1024,
      },
    }),
  )
  async upload(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body('image_for') imageFor: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('Image file is required');
    }

    if (!IMAGE_PURPOSES.includes(imageFor as ImagePurpose)) {
      throw new BadRequestException(
        `image_for must be one of: ${IMAGE_PURPOSES.join(', ')}`,
      );
    }

    const extension = extname(file.originalname).toLowerCase();

    const allowedMimeTypes: Record<string, string[]> = {
      '.jpg': ['image/jpeg'],
      '.jpeg': ['image/jpeg'],
      '.png': ['image/png'],
      '.webp': ['image/webp'],
    };

    if (!allowedMimeTypes[extension]?.includes(file.mimetype)) {
      throw new BadRequestException(
        'Only JPG, JPEG, PNG and WEBP images are allowed',
      );
    }
    const location = await this.requireLocation(storeId);
    const imageUrl = await this.fileStorageService.saveStoreModuleImage(
      location.merchantLabel,
      location.storeName,
      imageFor,
      extension,
      file.buffer,
    );
    return {
      success: true,
      image: {
        id: randomUUID(),
        image_for: imageFor,
        url: imageUrl,
        name: file.originalname,
      },
    };
  }

  private async requireLocation(storeId: string): Promise<StoreFileLocation> {
    const location = await this.merchants.storeFileLocation(storeId);
    if (!location) throw new NotFoundException('Store not found');
    return location;
  }
}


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
  NotFoundException,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { extname } from 'node:path';
import { FileStorageService } from '../file-storage/file-storage.service';
import { MerchantRepository } from '../merchant/merchant.repository';
import { MediaLibraryRepository } from './media-library.repository';
import type { RelationshipRequest } from '../shared/relationships.controller';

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
    @Inject(MediaLibraryRepository)
    private readonly mediaLibrary: MediaLibraryRepository,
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
    @Req() request?: RelationshipRequest,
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
    const media = await this.mediaLibrary.create({
      storeId,
      uploadedBy: request?.user?.id,
      fileName: file.originalname,
      title: file.originalname,
      caption: imageFor,
      url: imageUrl,
      mimeType: file.mimetype,
      fileSize: file.size,
      mediaType: 'image',
    });
    return {
      success: true,
      image: {
        id: media.id,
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

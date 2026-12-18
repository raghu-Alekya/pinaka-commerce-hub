import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpStatus, Inject, Post, Put, Query, Req, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RequireAuth } from '../shared/session-auth.guard';
import {
  BusinessInfoDto, CashSettingsDto, DeviceSettingsDto, EmailSettingsDto, TestEmailDto, TextNotificationDto, WhatsAppNotificationDto, EnableCashbackDto,
  EnableCouponsDto, EnableLoyaltyPointsDto, EnableSafesDropDto, EnableSafesDto,
  EnableServiceChargeDto, EnableTaxesDto, GeneralSettingsDto, SequentialCouponsDto,
} from './dto/settings-api.dto';
import { SettingsScope } from './settings-api.repository';
import { SettingsApiRepository } from './settings-api.repository';
import { SettingsApiService } from './settings-api.service';
import { FileStorageService } from '../file-storage/file-storage.service';

type AuthenticatedRequest = {
  user?: { id?: string; employeeId?: string; merchantId?: string; storeId?: string };
  headers?: Record<string, string | string[] | undefined>;
  protocol?: string;
  get(name: string): string | undefined;
};
type UploadedSettingsImage = { buffer: Buffer; mimetype: string };
type UploadedPromotionalImage = UploadedSettingsImage & { originalname: string };
type SettingsImageFiles = { logo_upload?: UploadedSettingsImage[] };
const { memoryStorage } = require('multer');
const promotionalImageDirectory = join(process.cwd(), 'uploads', 'customer-display-promotions');
mkdirSync(promotionalImageDirectory, { recursive: true });
const promotionalImagesUpload = FilesInterceptor('files', 20, {
  storage: memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 20 },
  fileFilter: (_request: unknown, file: UploadedPromotionalImage,
    callback: (error: Error | null, accept: boolean) => void) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype);
    callback(allowed ? null : new BadRequestException('Promotional images must be JPG, PNG, WebP, or GIF'), allowed);
  },
});

const settingsImageUpload = FileFieldsInterceptor([
  { name: 'logo_upload', maxCount: 1 },
], {
  storage: memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
  fileFilter: (_request: unknown, file: UploadedSettingsImage,
    callback: (error: Error | null, accept: boolean) => void) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    callback(allowed ? null : new BadRequestException('Settings images must be JPG, PNG, WebP, or GIF'), allowed);
  },
});

@RequireAuth()
@Controller(['api/v1/settings', 'connector/api/v1/settings', 'pinaka-pos/v1/settings', 'wp-json/pinaka-pos/v1/settings', 'pinaka-kiosk/v1/settings', 'wp-json/pinaka-kiosk/v1/settings'])
export class SettingsApiController {
  constructor(
    @Inject(SettingsApiService) private readonly settings: SettingsApiService,
    @Inject(SettingsApiRepository) private readonly settingsRepository: SettingsApiRepository,
    @Inject(FileStorageService) private readonly fileStorage: FileStorageService,
  ) {}

  @Post('general-settings') @HttpCode(HttpStatus.OK) @UseInterceptors(settingsImageUpload)
  async general(@Body() body: GeneralSettingsDto, @Req() request: AuthenticatedRequest,
    @UploadedFiles() files?: SettingsImageFiles, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    const savedPaths: string[] = [];
    try {
      const logo = files?.logo_upload?.[0];
      const scope = this.scope(request, merchantId, storeId);
      const location = logo ? await this.settingsRepository.storeFileLocation(scope) : undefined;
      // image_url is sourced from the authenticated employee profile on GET.
      // Do not accept a client-supplied image URL or image upload here.
      delete (body as Record<string, unknown>).image_url;
      if (logo) body.logo_url = await this.saveImage(logo, location!, savedPaths);
      return await this.settings.general(body, scope);
    } catch (error) {
      await Promise.all(savedPaths.map((path) => unlink(path).catch(() => undefined)));
      throw error;
    }
  }

  @Get('general-settings')
  getGeneral(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getGeneral(this.scope(request, merchantId, storeId));
  }

  @Get('email-settings')
  getEmailSettings(@Req() request: AuthenticatedRequest, @Query('template_id') templateId?: string,
    @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getEmailSettings(this.scope(request, merchantId, storeId), templateId);
  }

  @Post('email-settings') @HttpCode(HttpStatus.OK)
  saveEmailSettings(@Body() body: EmailSettingsDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.saveEmailSettings(body, this.scope(request, merchantId, storeId));
  }

  @Post('email-settings/test-email') @HttpCode(HttpStatus.OK)
  sendTestEmail(@Body() body: TestEmailDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.sendTestEmail(body, this.scope(request, merchantId, storeId));
  }

  @Get('whatsapp-notification-settings')
  getWhatsAppSettings(@Req() request: AuthenticatedRequest, @Query('template_id') templateId?: string,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.getWhatsAppSettings(this.scope(request, merchantId, storeId), templateId);
  }

  @Post('whatsapp-notification-settings') @HttpCode(HttpStatus.OK)
  saveWhatsAppSettings(@Body() body: WhatsAppNotificationDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.saveWhatsAppSettings(body, this.scope(request, merchantId, storeId));
  }

  @Get('text-notification-settings')
  getTextSettings(@Req() request: AuthenticatedRequest, @Query('template_id') templateId?: string,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.getTextSettings(this.scope(request, merchantId, storeId), templateId);
  }

  @Post('text-notification-settings') @HttpCode(HttpStatus.OK)
  saveTextSettings(@Body() body: TextNotificationDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.saveTextSettings(body, this.scope(request, merchantId, storeId));
  }

  @Post('printer-settings') @HttpCode(HttpStatus.OK)
  printerSettings(@Body() body: Record<string, any>, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.printerSettings(body, this.scope(request, merchantId, storeId));
  }

  @Get('printer-settings')
  getPrinterSettings(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getPrinterSettings(this.scope(request, merchantId, storeId));
  }

  @Get('promotional-images')
  getPromotionalImages(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getPromotionalImages(this.scope(request, merchantId, storeId));
  }

  @Put('promotional-images') @HttpCode(HttpStatus.OK) @UseInterceptors(promotionalImagesUpload)
  async savePromotionalImages(@Body() body: Record<string, any>, @Req() request: AuthenticatedRequest,
    @UploadedFiles() files: UploadedPromotionalImage[] = [], @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    const savedPaths: string[] = [];
    try {
      const enabled = body.enabled === true || body.enabled === 'true';
      if (body.enabled !== true && body.enabled !== false && body.enabled !== 'true' && body.enabled !== 'false') {
        throw new BadRequestException('enabled must be true or false');
      }
      let images = body.images ?? [];
      if (typeof images === 'string') {
        try { images = JSON.parse(images); } catch { throw new BadRequestException('images must be valid JSON'); }
      }
      if (!Array.isArray(images)) throw new BadRequestException('images must be an array');
      let removeIds = body.removeIds ?? [];
      if (typeof removeIds === 'string') {
        try { removeIds = JSON.parse(removeIds); } catch { throw new BadRequestException('removeIds must be valid JSON'); }
      }
      if (!Array.isArray(removeIds) || removeIds.some((id: unknown) => typeof id !== 'string')) {
        throw new BadRequestException('removeIds must be an array of image IDs');
      }
      for (const file of files) {
        const extension = file.mimetype === 'image/png' ? '.png'
          : file.mimetype === 'image/webp' ? '.webp' : file.mimetype === 'image/gif' ? '.gif' : '.jpg';
        const filename = `${randomUUID()}${extension}`;
        const diskPath = join(promotionalImageDirectory, filename);
        await writeFile(diskPath, file.buffer);
        savedPaths.push(diskPath);
        images.push({ name: file.originalname, url: `${this.requestOrigin(request)}/uploads/customer-display-promotions/${filename}` });
      }
      return await this.settings.savePromotionalImages({ enabled, images, removeIds }, this.scope(request, merchantId, storeId));
    } catch (error) {
      await Promise.all(savedPaths.map((path) => unlink(path).catch(() => undefined)));
      throw error;
    }
  }

  @Get('kiosk-promotional-images')
  getKioskPromotionalImages(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getKioskPromotionalImages(this.scope(request, merchantId, storeId));
  }

  @Put('kiosk-promotional-images') @HttpCode(HttpStatus.OK)
  saveKioskPromotionalImages(@Body() body: Record<string, any>, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.saveKioskPromotionalImages(body, this.scope(request, merchantId, storeId));
  }

  @Get('get-portrait-promotion-images')
  getPortraitPromotionImages(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getKioskPromotionImages(this.scope(request, merchantId, storeId), 'portrait');
  }

  @Get('get-full-screen-promotion-images')
  getFullScreenPromotionImages(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getKioskPromotionImages(this.scope(request, merchantId, storeId), 'fullScreen');
  }

  @Get('get-banner-promotion-images')
  getBannerPromotionImages(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getKioskPromotionImages(this.scope(request, merchantId, storeId), 'banner');
  }

  @Post('device-settings') @HttpCode(HttpStatus.OK)
  device(@Body() body: DeviceSettingsDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.device(body, this.scope(request, merchantId, storeId));
  }

  @Get('device-settings')
  getDevice(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.getDevice(this.scope(request, merchantId, storeId));
  }

  @Get('configuration-flags')
  configurationFlags(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.configurationFlags(this.scope(request, merchantId, storeId));
  }

  @Get('cash-settings')
  cash(@Req() request: AuthenticatedRequest, @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string) {
    return this.settings.cash(this.scope(request, merchantId, storeId));
  }

  @Post('cash-settings') @HttpCode(HttpStatus.OK)
  saveCash(@Body() body: CashSettingsDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.saveCash(body, this.scope(request, merchantId, storeId));
  }

  @Post('business-info') @HttpCode(HttpStatus.OK)
  business(@Body() body: BusinessInfoDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.business(body, this.scope(request, merchantId, storeId));
  }

  @Post('enable-taxes') @HttpCode(HttpStatus.OK)
  taxes(@Body() body: EnableTaxesDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_taxes', body.enable_taxes, this.scope(request, merchantId, storeId));
  }

  @Post('enable-coupons') @HttpCode(HttpStatus.OK)
  coupons(@Body() body: EnableCouponsDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_coupons', body.enable_coupons, this.scope(request, merchantId, storeId));
  }

  @Post('sequential-coupons') @HttpCode(HttpStatus.OK)
  sequential(@Body() body: SequentialCouponsDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('coupon_sequential', body.coupon_sequential, this.scope(request, merchantId, storeId));
  }

  @Post('enable-safes') @HttpCode(HttpStatus.OK)
  safes(@Body() body: EnableSafesDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_safes', body.enable_safes, this.scope(request, merchantId, storeId));
  }

  @Post('enable-safes-drop') @HttpCode(HttpStatus.OK)
  safeDrop(@Body() body: EnableSafesDropDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_safes_drop', body.enable_safes_drop, this.scope(request, merchantId, storeId));
  }

  @Post('enable-cashback') @HttpCode(HttpStatus.OK)
  cashback(@Body() body: EnableCashbackDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_cashback', body.enable_cashback, this.scope(request, merchantId, storeId));
  }

  @Post('enable-service-charge') @HttpCode(HttpStatus.OK)
  serviceCharge(@Body() body: EnableServiceChargeDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_service_charge', body.enable_service_charge, this.scope(request, merchantId, storeId));
  }

  @Post('enable-loyalty-points') @HttpCode(HttpStatus.OK)
  loyalty(@Body() body: EnableLoyaltyPointsDto, @Req() request: AuthenticatedRequest,
    @Headers('x-merchant-id') merchantId?: string, @Headers('x-store-id') storeId?: string) {
    return this.settings.toggle('enable_loyalty_points', body.enable_loyalty_points,
      this.scope(request, merchantId, storeId), true);
  }

  private scope(request: AuthenticatedRequest, merchantHeader?: string, storeHeader?: string): SettingsScope {
    return { user: request.user, merchantHeader, storeHeader };
  }

  private async saveImage(file: UploadedSettingsImage, location: { merchantLabel: string; storeName: string }, savedPaths: string[]): Promise<string> {
    const extension = file.mimetype === 'image/png' ? '.png'
      : file.mimetype === 'image/webp' ? '.webp' : '.jpg';
    const filename = `${randomUUID()}${extension}`;
    const publicPath = this.fileStorage.storeImagePublicPath(location.merchantLabel, location.storeName, filename);
    const diskPath = join(await this.fileStorage.ensureStoreImagesFolder(location.merchantLabel, location.storeName), filename);
    await writeFile(diskPath, file.buffer);
    savedPaths.push(diskPath);
    return publicPath;
  }

  private requestOrigin(request: AuthenticatedRequest): string {
    const forwardedProtocol = request.headers?.['x-forwarded-proto'];
    const forwardedHost = request.headers?.['x-forwarded-host'];
    const protocol = (Array.isArray(forwardedProtocol) ? forwardedProtocol[0] : forwardedProtocol)?.split(',')[0]?.trim()
      || request.protocol || 'http';
    const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)
      || request.get('host') || 'localhost:3003';
    return `${protocol}://${host}`;
  }
}

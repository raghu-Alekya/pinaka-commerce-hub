import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { DashboardAuthGuard } from '../dashboard/dashboard-auth.guard';
import { FORBIDDEN_STORAGE_CREDENTIAL_KEYS } from './storage-settings.constants';
import { UpdateStorageSettingsDto } from './storage-settings.dto';
import { StorageSettingsService } from './storage-settings.service';

type AdminRequest = {
  user?: { sub?: string; id?: string };
  body?: Record<string, unknown>;
};

@Controller([
  'api/v1/admin/storage-settings',
  'connector/api/v1/admin/storage-settings',
  'admin/storage-settings',
])
@UseGuards(DashboardAuthGuard)
export class StorageSettingsController {
  constructor(
    @Inject(StorageSettingsService)
    private readonly storageSettings: StorageSettingsService,
  ) {}

  @Get()
  getSettings() {
    return this.storageSettings.getSettings();
  }

  @Put()
  updateSettings(
    @Body() body: UpdateStorageSettingsDto,
    @Req() request: AdminRequest,
  ) {
    this.rejectCredentialFields(request.body);
    return this.storageSettings.updateSettings(
      body,
      request.user?.sub || request.user?.id,
    );
  }

  private rejectCredentialFields(body: Record<string, unknown> | undefined): void {
    if (!body || typeof body !== 'object') return;
    const present = FORBIDDEN_STORAGE_CREDENTIAL_KEYS.filter((key) =>
      Object.prototype.hasOwnProperty.call(body, key),
    );
    if (present.length) {
      throw new BadRequestException(
        'AWS credentials are not accepted. Production access uses the ECS task IAM role.',
      );
    }
  }
}

import { Module } from '@nestjs/common';
import { DashboardModule } from '../dashboard/dashboard.module';
import { StorageSettingsController } from './storage-settings.controller';
import { StorageSettingsService } from './storage-settings.service';

@Module({
  imports: [DashboardModule],
  controllers: [StorageSettingsController],
  providers: [StorageSettingsService],
})
export class StorageSettingsModule {}

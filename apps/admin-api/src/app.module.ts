import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { DashboardModule } from './dashboard/dashboard.module';
import { StorageSettingsModule } from './storage-settings/storage-settings.module';

@Module({
  imports: [DashboardModule, StorageSettingsModule],
  controllers: [AppController],
  providers: [],
})
export class AppModule {}

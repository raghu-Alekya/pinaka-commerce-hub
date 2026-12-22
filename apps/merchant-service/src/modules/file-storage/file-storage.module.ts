import { Global, Module } from '@nestjs/common';
import { FileStorageService } from './file-storage.service';
import { StorageConfigService } from './storage-config.service';

@Global()
@Module({
  providers: [StorageConfigService, FileStorageService],
  exports: [StorageConfigService, FileStorageService],
})
export class FileStorageModule {}

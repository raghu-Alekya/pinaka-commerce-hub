import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { MenuRepository } from './menu.repository';
import { StoreModifierGroupsController, StoreModifiersController } from './store-modifiers/store-modifiers.controller';
import { StoreModifiersService } from './store-modifiers/store-modifiers.service';
import { MenuBuilderService } from './menu-builder.service';
import { StoreMenuController } from './store-menu.controller';

@Module({
  imports: [],
  controllers: [AppController, StoreModifierGroupsController, StoreModifiersController, StoreMenuController],
  providers: [MenuRepository, StoreModifiersService, MenuBuilderService],
})
export class AppModule {}

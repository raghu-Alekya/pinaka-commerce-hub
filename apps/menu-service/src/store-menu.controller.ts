import { Body, Controller, Delete, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ModifierActor, StoreModifiersService } from './store-modifiers/store-modifiers.service';
import { MenuBuilderService } from './menu-builder.service';

@Controller(['api/v1/stores/:storeId/menus', 'connector/api/v1/stores/:storeId/menus'])
export class StoreMenuController {
  constructor(
    @Inject(StoreModifiersService) private readonly access: StoreModifiersService,
    @Inject(MenuBuilderService) private readonly menus: MenuBuilderService,
  ) {}

  private async actor(authorization?: string): Promise<ModifierActor> {
    return this.access.actorFromAuthorization(authorization);
  }

  @Get()
  async list(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Query('platform') platform: string | undefined,
    @Query('device_id') deviceId: string | undefined,
    @Query('include_all') includeAll: string | undefined,
    @Headers('authorization') authorization?: string,
  ) {
    return this.menus.list(storeId, await this.actor(authorization), { platform, deviceId, includeAll: includeAll === 'true' });
  }

  @Get('device-types')
  async deviceTypes(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Headers('authorization') authorization?: string,
  ) {
    return this.menus.listDeviceTypes(storeId, await this.actor(authorization));
  }

  @Post()
  async save(@Param('storeId', ParseUUIDPipe) storeId: string, @Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    return this.menus.save(storeId, body, await this.actor(authorization));
  }

  @Put(':menuId')
  async update(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('menuId', ParseUUIDPipe) menuId: string, @Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    return this.menus.save(storeId, body, await this.actor(authorization), menuId);
  }

  @Get('orderout-template')
  async orderOutTemplate(@Param('storeId', ParseUUIDPipe) storeId: string, @Headers('authorization') authorization?: string) { return this.menus.orderOutTemplate(storeId, await this.actor(authorization)); }

  @Post('sync')
  async sync(@Param('storeId', ParseUUIDPipe) storeId: string, @Headers('authorization') authorization?: string) {
    return this.menus.syncStoreMenus(storeId, await this.actor(authorization));
  }

  @Post(':menuId/publish')
  async publish(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('menuId', ParseUUIDPipe) menuId: string, @Headers('authorization') authorization?: string) {
    return this.menus.publishOrderOut(storeId, menuId, await this.actor(authorization));
  }

  @Post(':menuId/reactivate')
  async reactivate(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('menuId', ParseUUIDPipe) menuId: string, @Headers('authorization') authorization?: string) {
    return this.menus.reactivate(storeId, menuId, await this.actor(authorization));
  }

  @Delete(':menuId')
  async remove(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('menuId', ParseUUIDPipe) menuId: string, @Headers('authorization') authorization?: string) {
    return this.menus.remove(storeId, menuId, await this.actor(authorization));
  }
}

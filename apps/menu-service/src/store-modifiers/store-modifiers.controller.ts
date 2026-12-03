import { Body, Controller, Delete, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { StoreModifiersService } from './store-modifiers.service';

@Controller(['api/v1/stores/:storeId/modifier-groups', 'connector/api/v1/stores/:storeId/modifier-groups'])
export class StoreModifierGroupsController {
  constructor(@Inject(StoreModifiersService) private readonly service: StoreModifiersService) {}
  private actor(authorization?: string) { return this.service.actorFromAuthorization(authorization); }
  @Get() async list(@Param('storeId', ParseUUIDPipe) storeId: string, @Headers('authorization') authorization?: string) { return this.service.list('groups', storeId, await this.actor(authorization)); }
  @Get(':id') async get(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) { return this.service.get('groups', storeId, id, await this.actor(authorization)); }
  @Post() async create(@Param('storeId', ParseUUIDPipe) storeId: string, @Body('json_data') jsonData: unknown, @Headers('authorization') authorization?: string) { return this.service.create('groups', storeId, jsonData, await this.actor(authorization)); }
  @Put(':id') async update(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Body('json_data') jsonData: unknown, @Headers('authorization') authorization?: string) { return this.service.update('groups', storeId, id, jsonData, await this.actor(authorization)); }
  @Delete(':id') async remove(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) { return this.service.remove('groups', storeId, id, await this.actor(authorization)); }
  @Post(':id/reactivate') async reactivate(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) { return this.service.reactivate('groups', storeId, id, await this.actor(authorization)); }
}

@Controller(['api/v1/stores/:storeId/modifiers', 'connector/api/v1/stores/:storeId/modifiers'])
export class StoreModifiersController {
  constructor(@Inject(StoreModifiersService) private readonly service: StoreModifiersService) {}
  private actor(authorization?: string) { return this.service.actorFromAuthorization(authorization); }
  @Get() async list(@Param('storeId', ParseUUIDPipe) storeId: string, @Headers('authorization') authorization?: string) { return this.service.list('modifiers', storeId, await this.actor(authorization)); }
  @Get(':id') async get(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) { return this.service.get('modifiers', storeId, id, await this.actor(authorization)); }
  @Post() async create(@Param('storeId', ParseUUIDPipe) storeId: string, @Body('json_data') jsonData: unknown, @Headers('authorization') authorization?: string) { return this.service.create('modifiers', storeId, jsonData, await this.actor(authorization)); }
  @Put(':id') async update(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Body('json_data') jsonData: unknown, @Headers('authorization') authorization?: string) { return this.service.update('modifiers', storeId, id, jsonData, await this.actor(authorization)); }
  @Delete(':id') async remove(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) { return this.service.remove('modifiers', storeId, id, await this.actor(authorization)); }
  @Post(':id/reactivate') async reactivate(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) { return this.service.reactivate('modifiers', storeId, id, await this.actor(authorization)); }
}

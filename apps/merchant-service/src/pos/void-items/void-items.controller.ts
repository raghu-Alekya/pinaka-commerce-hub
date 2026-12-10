import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query, Req, UsePipes, ValidationPipe } from '@nestjs/common';
import { RequireAuth } from '../../modules/shared/session-auth.guard';
import { CreateVoidItemsEventDto } from './void-items.dto';
import { VoidItemsService } from './void-items.service';

type VoidItemsRequest = { user?: { id?: string; accountId?: string; merchantId?: string; storeId?: string; role?: string } };

@Controller(['api/v1/stores/:storeId/pos', 'connector/api/v1/stores/:storeId/pos'])
@RequireAuth()
export class VoidItemsController {
  constructor(@Inject(VoidItemsService) private readonly voidItems: VoidItemsService) {}

  @Get('void-items')
  list(
    @Param('storeId') storeId: string,
    @Query('page') page: string | undefined,
    @Query('perPage') perPage: string | undefined,
    @Req() request: VoidItemsRequest,
  ) {
    const parsedPage = Number(page ?? 1);
    const parsedPerPage = Number(perPage ?? 100);
    return this.voidItems.list(
      storeId,
      request.user,
      Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1,
      Number.isInteger(parsedPerPage) && parsedPerPage > 0 ? Math.min(parsedPerPage, 500) : 100,
    );
  }

  @Post('track-void-items-event')
  @HttpCode(200)
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
  create(
    @Param('storeId') storeId: string,
    @Body() body: CreateVoidItemsEventDto,
    @Headers('authorization') authorization: string | undefined,
    @Req() request: VoidItemsRequest,
  ) {
    return this.voidItems.create(storeId, body, authorization, request.user);
  }
}

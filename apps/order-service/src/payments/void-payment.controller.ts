import { BadRequestException, Body, Controller, Headers, HttpCode, HttpStatus, Inject, Post } from '@nestjs/common';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';
import { VoidPaymentService } from './void-payment.service';

@Controller([
  'api/v1/payments',
  'connector/api/v1/payments',
])
export class VoidPaymentController {
  constructor(@Inject(VoidPaymentService) private readonly voids: VoidPaymentService) {}

  @Post('void-payment')
  @HttpCode(HttpStatus.OK)
  voidPayment(
    @Body() body: Record<string, unknown>,
    @Headers('authorization') authorization?: string,
    @Headers('x-merchant-id') merchantId?: string,
    @Headers('x-store-id') storeId?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const token = verifyAccessToken(extractBearerToken(authorization));
    const merchant = String(merchantId || '').trim();
    const store = String(storeId || '').trim();
    if (!merchant) throw new BadRequestException('x-merchant-id header is required');
    if (!store) throw new BadRequestException('x-store-id header is required');
    return this.voids.voidPayment(body ?? {}, {
      merchantId: merchant,
      storeId: store,
      userId: token.sub,
      idempotencyKey,
    });
  }
}

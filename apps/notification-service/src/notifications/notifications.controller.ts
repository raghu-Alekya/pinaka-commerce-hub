import { BadRequestException, Body, Controller, Headers, HttpCode, Inject, Post, Req, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { NotificationDispatcher } from './notification.dispatcher';
import { assertOrderCreatedNotification, type OrderCreatedNotification } from './order-created.notification';

@Controller('api/v1/notifications')
export class NotificationsController {
  constructor(
    @Inject(NotificationDispatcher)
    private readonly dispatcher: NotificationDispatcher,
  ) {}

  @Post('orders')
  @HttpCode(200)
  async publishOrder(
    @Req() request: { socket?: { remoteAddress?: string | null }; ip?: string },
    @Headers('x-notification-key') key: string | undefined,
    @Body() body: Partial<OrderCreatedNotification>,
  ) {
    assertLocalCaller(request);
    assertNotificationKey(key);
    const notification: OrderCreatedNotification = {
      event: 'order.created',
      order_id: String(body?.order_id || '').trim(),
      merchant_id: String(body?.merchant_id || '').trim(),
      store_id: String(body?.store_id || '').trim(),
      source: String(body?.source || '').trim(),
      timestamp: String(body?.timestamp || '').trim(),
    };
    try {
      assertOrderCreatedNotification(notification);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid order notification';
      throw new BadRequestException(message);
    }
    await this.dispatcher.publishOrderCreated(notification);
    return { success: true };
  }
}

function assertLocalCaller(request: { socket?: { remoteAddress?: string | null }; ip?: string }): void {
  const address = request.socket?.remoteAddress || request.ip || '';
  const local = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  if (!local) throw new UnauthorizedException('Notification endpoint is local only');
}

function assertNotificationKey(header?: string): void {
  const expected = process.env.NOTIFICATION_INTERNAL_KEY?.trim() || '';
  const received = String(header || '').trim();
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);
  const matches = expected.length > 0
    && expectedBuffer.length === receivedBuffer.length
    && timingSafeEqual(expectedBuffer, receivedBuffer);
  if (!matches) throw new UnauthorizedException('Notification key was rejected');
}

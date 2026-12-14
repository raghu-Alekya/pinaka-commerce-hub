import { Inject, Injectable } from '@nestjs/common';
import {
  NOTIFICATION_PROVIDERS,
  type NotificationProvider,
} from './notification.provider';
import {
  assertOrderCreatedNotification,
  type OrderCreatedNotification,
} from './order-created.notification';

@Injectable()
export class NotificationDispatcher {
  constructor(
    @Inject(NOTIFICATION_PROVIDERS)
    private readonly providers: NotificationProvider[],
  ) {}

  async publishOrderCreated(notification: OrderCreatedNotification): Promise<void> {
    assertOrderCreatedNotification(notification);
    for (const provider of this.providers) {
      try {
        await provider.publishOrderCreated(notification);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[notification] ${provider.name} failed: ${message}`);
      }
    }
  }
}

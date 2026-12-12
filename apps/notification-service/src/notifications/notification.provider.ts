import type { OrderCreatedNotification } from './order-created.notification';

export const NOTIFICATION_PROVIDERS = 'NOTIFICATION_PROVIDERS';

export interface NotificationProvider {
  readonly name: string;
  publishOrderCreated(notification: OrderCreatedNotification): Promise<void>;
}

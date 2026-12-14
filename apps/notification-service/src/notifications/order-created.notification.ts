export interface OrderCreatedNotification {
  event: 'order.created';
  order_id: string;
  merchant_id: string;
  store_id: string;
  source: string;
  timestamp: string;
}

const REQUIRED_FIELDS = ['order_id', 'merchant_id', 'store_id', 'source', 'timestamp'] as const;

export function orderCreatedTopic(notification: OrderCreatedNotification): string {
  return `pch/merchants/${notification.merchant_id}/stores/${notification.store_id}/orders`;
}

export function assertOrderCreatedNotification(notification: OrderCreatedNotification): void {
  if (notification.event !== 'order.created') {
    throw new Error('Order notification event must be order.created');
  }
  for (const field of REQUIRED_FIELDS) {
    const value = notification[field];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`Order notification is missing ${field}`);
    }
    if (field === 'merchant_id' || field === 'store_id') {
      if (/[/.+#]/.test(value)) {
        throw new Error(`Order notification ${field} is not a single topic level`);
      }
    }
  }
}

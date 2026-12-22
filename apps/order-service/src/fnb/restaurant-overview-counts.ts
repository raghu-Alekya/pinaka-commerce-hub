import type { FnbOrderDocument } from './fnb-order.document';

export function restaurantOverviewCounts(documents: FnbOrderDocument[]) {
  const counts = {
    kitchen_preparing_kots: 0,
    cancelled_kots: 0,
    dine_in: 0,
    takeaways: 0,
    online_orders: 0,
  };
  for (const document of documents) {
    for (const kot of document.kots ?? []) {
      if (kot.status === 'preparing') counts.kitchen_preparing_kots++;
      if (kot.status === 'cancelled') counts.cancelled_kots++;
    }
    if (document.order_type === 'dine_in' && (document.kots ?? []).length > 0) counts.dine_in++;
    if (document.order_type === 'takeaway') counts.takeaways++;
    if (document.order_type === 'online') counts.online_orders++;
  }
  return counts;
}

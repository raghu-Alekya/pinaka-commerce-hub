import type { FnbOrderDocument } from './fnb-order.document';
import { restaurantOverviewCounts } from './restaurant-overview-counts';

export interface DashboardOrderRow {
  document: FnbOrderDocument | null;
  order_type?: string | null;
  is_today?: boolean;
  status: string;
  payment_status: string | null;
  tip_amount: string | number | null;
}

export function todayRestaurantOverview(orders: DashboardOrderRow[]) {
  const today = orders.filter((order) => order.is_today);
  const processing = today.filter((order) => order.status.toLowerCase() === 'processing');
  const documents = (items: DashboardOrderRow[]) =>
    items.flatMap((order) => order.document ? [order.document] : []);
  const counts = restaurantOverviewCounts(documents(processing));
  // Cancelled tickets remain visible in today's cancellation count.
  counts.cancelled_kots = restaurantOverviewCounts(documents(today)).cancelled_kots;
  counts.online_orders += processing.filter((order) => !order.document && order.order_type === 'online').length;
  return counts;
}

export function restaurantDashboard(
  orders: DashboardOrderRow[],
  resources: { customer_profiles: number; vendor_payments_today: number; date?: string },
) {
  const active = orders.filter((order) =>
    order.status.toLowerCase() === 'processing' && order.payment_status?.toUpperCase() !== 'PAID',
  );
  const documents = orders.flatMap((order) =>
    order.status.toLowerCase() === 'processing' && order.document ? [order.document] : []);
  const today = orders.filter((order) => order.is_today);
  const tips = (items: DashboardOrderRow[]) => items.reduce((sum, order) =>
    sum + (order.status.toLowerCase() === 'cancelled' ? 0 : Number(order.tip_amount ?? 0)), 0).toFixed(2);
  const countType = (type: string) => active.filter((order) => (order.document?.order_type ?? order.order_type) === type).length;
  const occupiedTables = new Set(active.flatMap((order) => {
    const doc = order.document;
    return doc?.order_type === 'dine_in' && doc.table_id && (doc.guest_count ?? 0) > 0 && !(doc.kots ?? []).length
      ? [doc.table_id.toLowerCase()] : [];
  }));
  return {
    date: resources.date ?? null,
    occupied_tables: occupiedTables.size,
    active_takeaways: countType('takeaway'),
    pending_online_orders: orders.filter((order) =>
      order.status.toLowerCase() === 'processing' && (order.document?.order_type ?? order.order_type) === 'online',
    ).length,
    kitchen_in_progress: documents.reduce((sum, doc) =>
      sum + (doc.kots ?? []).filter((kot) => kot.status === 'preparing').length, 0),
    total_orders: orders.length,
    total_orders_today: today.length,
    tips_total: tips(orders),
    tips_today: tips(today),
    upcoming_reservations: null,
    customer_profiles: resources.customer_profiles,
    vendor_payments_today: resources.vendor_payments_today,
  };
}

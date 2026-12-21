import assert from 'node:assert/strict';
import test from 'node:test';
import type { FnbOrderDocument } from './fnb-order.document';
import { restaurantDashboard, todayRestaurantOverview, type DashboardOrderRow } from './restaurant-dashboard';

test('dashboard includes paid online orders still processing and excludes cancelled tips', () => {
  const document = (order_type: string) => ({ order_type, kots: [] }) as unknown as FnbOrderDocument;
  const result = restaurantDashboard([
    { document: document('online'), status: 'processing', payment_status: 'PAID', tip_amount: '2.50', is_today: false },
    { document: document('takeaway'), status: 'processing', payment_status: 'PENDING', tip_amount: '1.25', is_today: true },
    { document: document('dine_in'), status: 'cancelled', payment_status: 'PENDING', tip_amount: '5.00', is_today: true },
  ], { customer_profiles: 48, vendor_payments_today: 1 });
  assert.equal(result.pending_online_orders, 1);
  assert.equal(result.active_takeaways, 1);
  assert.equal(result.total_orders, 3);
  assert.equal(result.total_orders_today, 2);
  assert.equal(result.tips_total, '3.75');
  assert.equal(result.tips_today, '1.25');
  assert.equal(result.upcoming_reservations, null);
});

test('completed and cancelled parents leave live counts while cancelled tickets remain visible', () => {
  const row = (status: string, is_today = true): DashboardOrderRow => ({
    status, is_today, payment_status: 'PENDING', tip_amount: 0,
    document: {
      order_type: 'dine_in',
      kots: [{ status: 'preparing' }, { status: 'cancelled' }],
    } as unknown as FnbOrderDocument,
  });
  const counts = todayRestaurantOverview([
    row('processing'), row('completed'), row('cancelled'), row('processing', false),
  ]);
  assert.equal(counts.dine_in, 1);
  assert.equal(counts.kitchen_preparing_kots, 1);
  assert.equal(counts.cancelled_kots, 3);
});

test('occupied tables refresh when a parent is completed or cancelled', () => {
  const count = (status: string) => restaurantDashboard([{
    status, payment_status: 'PENDING', tip_amount: 0,
    document: { order_type: 'dine_in', table_id: 'table-1', guest_count: 2, kots: [] } as unknown as FnbOrderDocument,
  }], { customer_profiles: 0, vendor_payments_today: 0 }).occupied_tables;
  assert.equal(count('processing'), 1);
  assert.equal(count('completed'), 0);
  assert.equal(count('cancelled'), 0);
});

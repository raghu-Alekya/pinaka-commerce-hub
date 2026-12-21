import assert from 'node:assert/strict';
import test from 'node:test';
import type { FnbOrderDocument } from './fnb-order.document';
import { restaurantOverviewCounts } from './restaurant-overview-counts';

test('counts tickets by status and orders by type', () => {
  const documents = [
    { order_type: 'dine_in', kots: [{ status: 'preparing' }, { status: 'cancelled' }] },
    { order_type: 'takeaway', kots: [{ status: 'ready' }] },
    { order_type: 'online', kots: [] },
  ] as unknown as FnbOrderDocument[];
  assert.deepEqual(restaurantOverviewCounts(documents), {
    kitchen_preparing_kots: 1, cancelled_kots: 1, dine_in: 1, takeaways: 1, online_orders: 1,
  });
});

test('returns zero counts for no orders', () => {
  assert.deepEqual(restaurantOverviewCounts([]), {
    kitchen_preparing_kots: 0, cancelled_kots: 0, dine_in: 0, takeaways: 0, online_orders: 0,
  });
});

test('a table parent without a KOT does not count as dine-in', () => {
  const parent = { order_type: 'dine_in', guest_count: 2, kots: [] } as unknown as FnbOrderDocument;
  assert.equal(restaurantOverviewCounts([parent]).dine_in, 0);
});

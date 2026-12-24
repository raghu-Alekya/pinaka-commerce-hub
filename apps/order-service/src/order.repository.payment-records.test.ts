import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderRepository } from './order.repository';

test('POS payment records select placed_by from the associated order', async () => {
  const repository = Object.create(OrderRepository.prototype) as OrderRepository;
  const rows = [{ id: 'payment-1', order_id: 'order-1', placed_by: '42', placed_by_name: 'Ada Lee' }];
  let sql = '';
  let parameters: unknown[] = [];
  Object.assign(repository, {
    isDbConnected: true,
    dataSource: {
      query: async (query: string, values: unknown[]) => {
        sql = query;
        parameters = values;
        return rows;
      },
    },
  });

  assert.deepEqual(await repository.getStorePosPayments('store-1'), rows);
  assert.match(sql, /NULLIF\(btrim\(store_sale\.placed_by\), ''\)/);
  assert.match(sql, /\) AS placed_by/);
  assert.match(sql, /employee_name\.name AS placed_by_name/);
  assert.match(sql, /e\.merchant_id = payment\.merchant_id/);
  assert.match(sql, /e\.user_id::text = attribution\.placed_by/);
  assert.match(sql, /LEFT JOIN public\.store_orders AS store_sale ON store_sale\.order_id = payment\.order_id/);
  assert.deepEqual(parameters, ['store-1']);
});

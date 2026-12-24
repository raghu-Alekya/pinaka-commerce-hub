import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { MerchantRepository } from './merchant.repository';

test('POS payment records include order attribution and employee name in one query', async () => {
  const repository: any = Object.create(MerchantRepository.prototype);
  const records = [{ order_id: 'order-1', user_id: 'user-1', placed_by: 'user-1', placed_by_name: 'Ada Lee' }];
  const queries: string[] = [];
  repository.requireStoreRecord = async () => ({ storeUuid: 'store-1' });
  repository.dataSource = {
    query: async (sql: string, params: unknown[]) => {
      queries.push(sql);
      assert.deepEqual(params, ['store-1']);
      return records;
    },
  };

  const result = await repository.getStorePosPaymentsForMerchant('merchant-1', 'store-1');
  assert.deepEqual(result, { success: true, storeId: 'store-1', count: 1, payments: records });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /employee_name\.name AS placed_by_name/);
  assert.match(queries[0], /e\.merchant_id = payment\.merchant_id/);
  assert.match(queries[0], /e\.user_id::text = attribution\.placed_by/);
  assert.match(queries[0], /_wc_order_created_by/);
});

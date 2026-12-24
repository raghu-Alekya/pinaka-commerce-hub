import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductOptionsService } from './product-options.service';

test('tax options include synced rates without the default WooCommerce entry', async () => {
  const db = {
    async query(sql: string) {
      if (sql.includes('FROM public.store_pos_configurations')) {
        return [{ id: 'config', configuration_value: { taxClasses: [{ name: 'Food', slug: 'food', rate: 7.5 }] } }];
      }
      if (sql.includes('FROM public.store_product_categories')) {
        return [{ id: 'category', name: 'Food', slug: 'food', payload: { pos_tax_class: 'Food' } }];
      }
      return [];
    },
  };
  const service = new ProductOptionsService({ requireDataSource: () => db } as any);
  const result = await service.getForStore('merchant', 'a77d0249-9e23-4b33-b3c6-2fd817c7670e');
  assert.deepEqual(result.tax_classes, [{ name: 'Food', slug: 'Food', rate: 7.5 }]);
});

test('product options use store-scoped PCH IDs for tags, attributes and terms', async () => {
  const storeId = 'a77d0249-9e23-4b33-b3c6-2fd817c7670e';
  const tagId = '11111111-1111-4111-8111-111111111111';
  const attributeId = '22222222-2222-4222-8222-222222222222';
  const termId = '33333333-3333-4333-8333-333333333333';
  const db = {
    async query(sql: string, params: string[]) {
      if (sql.includes('FROM public.store_pos_configurations')) {
        assert.deepEqual(params, [storeId, 'currency_taxes']);
        return [];
      }
      assert.deepEqual(params, [storeId]);
      if (sql.includes('public.store_product_tags')) {
        return [{ id: tagId, name: 'Restricted', slug: 'restricted', payload: { id: 35, count: 4 } }];
      }
      if (sql.includes('public.store_product_attributes')) {
        return [{ id: attributeId, name: 'Size', slug: 'size', status: 'active', terms: [{ id: termId, name: 'Large' }] }];
      }
      assert.ok(!sql.includes('public.store_categories'));
      return [];
    },
  };
  const service = new ProductOptionsService({ requireDataSource: () => db } as any);
  const result = await service.getForStore('merchant-id', storeId);
  assert.equal(result.tags[0].id, tagId);
  assert.equal(result.attributes[0].id, attributeId);
  assert.equal(result.attributes[0].terms[0].id, termId);
});

test('attribute name filter is applied only when requested', async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = { async query(sql: string, params: unknown[]) { calls.push({ sql, params }); return []; } };
  const service = new ProductOptionsService({ requireDataSource: () => db } as any);
  await service.getForStore('merchant', 'store', ['colors', 'size', 'packs', 'weight']);
  const filtered = calls.find(call => call.sql.includes('FROM public.store_product_attributes a'))!;
  assert.match(filtered.sql, /lower\(btrim\(a\.name\)\) = ANY\(\$2::text\[\]\)/);
  assert.deepEqual(filtered.params, ['store', ['colors', 'size', 'packs', 'weight']]);
  calls.length = 0;
  await service.getForStore('merchant', 'store');
  const unfiltered = calls.find(call => call.sql.includes('FROM public.store_product_attributes a'))!;
  assert.ok(!unfiltered.sql.includes('ANY($2'));
  assert.deepEqual(unfiltered.params, ['store']);
});

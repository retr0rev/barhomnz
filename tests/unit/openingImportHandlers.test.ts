// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as openingImport from '../../server/api/import/opening';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function context(db: DatabaseHandle, body: unknown) {
  return {
    request: jsonRequest('http://127.0.0.1/api/import/opening', 'POST', body),
    env: { DB: db },
    data: { actor: { email: 'tester', source: 'password' as const } },
  };
}

describe('POST /api/import/opening duplicate new SKUs', () => {
  it('creates one product but keeps every repeated new-SKU line in the purchase', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const { db } = handle;
    const row = {
      supplier: 'Duplicate Supplier',
      category: 'Food',
      sku: 'DUP-NEW-SKU',
      nameAr: 'منتج مكرر',
      nameEn: 'Duplicate Product',
      unit: 'piece',
      unitCostUsdCents: 100,
    };

    const response = await openingImport.onRequestPost(
      context(db, {
        clientRequestId: 'opening-duplicate-new-sku',
        rows: [
          { ...row, qty: 2 },
          { ...row, qty: 3 },
        ],
      }),
    );
    expect(response.status).toBe(201);
    const result = (await response.json()) as {
      productsCreated: number;
      lines: number;
      purchases: Array<{ totalCostUsdCents: number }>;
    };
    expect(result.productsCreated).toBe(1);
    expect(result.lines).toBe(2);
    expect(result.purchases).toHaveLength(1);
    expect(result.purchases[0].totalCostUsdCents).toBe(500);

    const product = await db
      .prepare('SELECT id, on_hand, cost_usd_cents FROM products WHERE sku = ?')
      .bind('DUP-NEW-SKU')
      .first<{ id: number; on_hand: number; cost_usd_cents: number }>();
    expect(product).toMatchObject({ on_hand: 5, cost_usd_cents: 100 });
    const items = await db
      .prepare('SELECT qty, base_qty, line_total_usd_cents FROM purchase_items ORDER BY id ASC')
      .bind()
      .all<{ qty: number; base_qty: number; line_total_usd_cents: number }>();
    expect(items.results).toEqual([
      { qty: 2, base_qty: 2, line_total_usd_cents: 200 },
      { qty: 3, base_qty: 3, line_total_usd_cents: 300 },
    ]);
  });

  it('deduplicates products by matching Arabic/English name without SKU and stores the highest base cost', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const { db } = handle;

    // First batch: same product name twice with different purchase prices ($3 and $5)
    const first = await openingImport.onRequestPost(
      context(db, {
        clientRequestId: 'opening-dup-name-batch-1',
        rows: [
          {
            supplier: 'Supplier A',
            category: 'Groceries',
            sku: null,
            nameAr: 'سكر أبيض',
            nameEn: null,
            unit: 'piece',
            qty: 4,
            unitCostUsdCents: 300,
          },
          {
            supplier: 'Supplier A',
            category: 'Groceries',
            sku: null,
            nameAr: '  سكر   أبيض ',
            nameEn: null,
            unit: 'piece',
            qty: 6,
            unitCostUsdCents: 500,
          },
          {
            supplier: 'Supplier A',
            category: 'Groceries',
            sku: null,
            nameAr: 'سكر أبيض',
            nameEn: null,
            unit: 'piece',
            qty: 2,
            unitCostUsdCents: 250,
          },
        ],
      }),
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      productsCreated: number;
      productsUpdated: number;
      lines: number;
    };
    expect(firstBody.productsCreated).toBe(1);
    expect(firstBody.productsUpdated).toBe(0);
    expect(firstBody.lines).toBe(3);

    const allProducts = await db
      .prepare('SELECT id, name_ar, on_hand, cost_usd_cents FROM products')
      .all<{ id: number; name_ar: string | null; on_hand: number; cost_usd_cents: number }>();
    expect(allProducts.results).toHaveLength(1);
    expect(allProducts.results[0]).toMatchObject({
      name_ar: 'سكر أبيض',
      on_hand: 12,
      cost_usd_cents: 500, // Highest base cost ($5.00), not the last line ($2.50)
    });

    // Second batch: same product name again at a lower price ($2) -> must NOT duplicate and must keep $5
    const second = await openingImport.onRequestPost(
      context(db, {
        clientRequestId: 'opening-dup-name-batch-2',
        rows: [
          {
            supplier: 'Supplier B',
            category: 'Groceries',
            sku: null,
            nameAr: 'سكر أبيض',
            nameEn: null,
            unit: 'piece',
            qty: 5,
            unitCostUsdCents: 200,
          },
        ],
      }),
    );
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as {
      productsCreated: number;
      productsUpdated: number;
    };
    expect(secondBody.productsCreated).toBe(0);
    expect(secondBody.productsUpdated).toBe(1);

    const afterSecond = await db
      .prepare('SELECT id, on_hand, cost_usd_cents FROM products')
      .all<{ id: number; on_hand: number; cost_usd_cents: number }>();
    expect(afterSecond.results).toHaveLength(1);
    expect(afterSecond.results[0]).toMatchObject({
      on_hand: 17,
      cost_usd_cents: 500,
    });
  });
});


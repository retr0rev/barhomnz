// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as inventoryStatementApi from '../../server/api/inventoryStatement';
import { createMigratedDb, insertRow, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request) {
  return {
    request,
    env: { DB: db },
    data: { actor: { email: 'tester', source: 'password' as const } },
  };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe('inventory statement timezone date resolution', () => {
  it('assigns UTC timestamps near midnight to the store-local business date', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;
    // Default store timezone is Asia/Damascus (UTC+3 in December).
    await db
      .prepare("UPDATE settings SET value = 'Asia/Damascus' WHERE key = 'timezone'")
      .bind()
      .run();

    const productId = await insertRow(db, 'products', {
      sku: 'TZ-1',
      name_en: 'Timezone product',
      name_ar: 'منتج التوقيت',
      cost_usd_cents: 100,
      on_hand: 15,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });
    const supplierId = await insertRow(db, 'suppliers', { name: 'Timezone supplier' });
    const purchaseId = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      received_at: '2026-12-19T22:45:00Z',
      total_cost_usd_cents: 500,
      client_request_id: 'tz-purchase-1',
    });
    // Both timestamps are UTC Dec 19 but local Damascus Dec 20.
    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: 10,
      type: 'adjustment',
      reason: 'count_correction',
      note: 'opening local day',
      actor: 'tester',
      created_at: '2026-12-19T22:30:00Z',
    });
    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: 5,
      type: 'purchase',
      reference_type: 'purchase',
      reference_id: purchaseId,
      actor: 'tester',
      created_at: '2026-12-19T22:50:00Z',
    });

    const summaryRes = await inventoryStatementApi.onRequestSummary(
      ctx(
        db,
        new Request(
          'http://localhost/api/reports/inventory-statement?from=2026-12-20&to=2026-12-20',
        ),
      ),
    );
    expect(summaryRes.status).toBe(200);
    const summary = await readJson<{
      rows: Array<{
        sku: string;
        openingQty: number;
        inQty: number;
        outQty: number;
        closingQty: number;
      }>;
    }>(summaryRes);
    const row = summary.rows.find((entry) => entry.sku === 'TZ-1');
    expect(row).toMatchObject({ openingQty: 0, inQty: 15, outQty: 0, closingQty: 15 });

    const moveRes = await inventoryStatementApi.onRequestMovements(
      ctx(
        db,
        new Request(
          `http://localhost/api/reports/inventory-statement/movements?productId=${productId}&from=2026-12-20&to=2026-12-20`,
        ),
      ),
    );
    expect(moveRes.status).toBe(200);
    const movements = await readJson<{
      openingQty: number;
      rows: Array<{ date: string; qtyDelta: number }>;
      totals: { inQty: number; outQty: number; closingQty: number };
    }>(moveRes);
    expect(movements.openingQty).toBe(0);
    expect(movements.rows.map((entry) => entry.date)).toEqual(['2026-12-20', '2026-12-20']);
    expect(movements.totals).toEqual({ inQty: 15, outQty: 0, closingQty: 15 });
  });
});

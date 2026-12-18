// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { onRequestPatch } from '../../server/api/purchases';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

describe('PATCH /api/purchases/:id regression', () => {
  it('edits a purchase invoice and stores a well-formed after snapshot', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier A' });
    const productId = await insertRow(db, 'products', {
      sku: 'PATCH-1',
      name_en: 'Patched product',
      cost_usd_cents: 100,
      on_hand: 10,
      unit: 'piece',
      base_unit: 'piece',
    });
    const purchaseId = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      invoice_ref: 'INV-1',
      received_at: '2026-12-01T05:00:00.000Z',
      total_cost_usd_cents: 1000,
      client_request_id: 'orig-purchase-1',
    });
    await insertRow(db, 'purchase_items', {
      purchase_id: purchaseId,
      product_id: productId,
      unit: 'piece',
      unit_factor: 1,
      qty: 10,
      base_qty: 10,
      unit_cost_usd_cents: 100,
      line_total_usd_cents: 1000,
    });

    const request = jsonRequest(`http://127.0.0.1/api/purchases/${purchaseId}`, 'PATCH', {
      clientRequestId: 'edit-purchase-1',
      supplierId,
      invoiceRef: 'INV-1-EDIT',
      note: 'edited',
      receivedDate: '2026-12-10',
      lines: [{ productId, qty: 5, unitCostUsdCents: 300 }],
    });

    const response = await onRequestPatch({
      request,
      env: { DB: db },
      params: { id: String(purchaseId) },
      data: { actor: { email: 'tester', source: 'password' } },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      invoiceRef: string;
      totalCostUsdCents: number;
      lines: Array<{ qty: number; lineTotalUsdCents: number }>;
    };
    expect(body.invoiceRef).toBe('INV-1-EDIT');
    expect(body.totalCostUsdCents).toBe(1500);
    expect(body.lines).toHaveLength(1);
    expect(body.lines[0].qty).toBe(5);
    expect(body.lines[0].lineTotalUsdCents).toBe(1500);

    const product = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(product?.on_hand).toBe(5);
    expect(product?.cost_usd_cents).toBe(300);

    const edit = await db
      .prepare('SELECT after_json FROM purchase_edits WHERE client_request_id = ?')
      .bind('edit-purchase-1')
      .first<{ after_json: string }>();
    expect(edit).not.toBeNull();
    const after = JSON.parse(edit?.after_json ?? '{}') as {
      lines: Array<{ lineTotalUsdCents: number; qty: number }>;
    };
    expect(after.lines).toHaveLength(1);
    expect(after.lines[0].lineTotalUsdCents).toBe(1500);
    expect(after.lines[0].qty).toBe(5);
  });
});

// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  onRequestDelete,
  onRequestPatch,
  onRequestPost,
  type PurchaseDto,
} from '../../server/api/purchases';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function seedProduct(
  db: DatabaseHandle,
  sku: string,
  name: string,
): Promise<number> {
  return insertRow(db, 'products', {
    sku,
    name_en: name,
    cost_usd_cents: 0,
    on_hand: 0,
    unit: 'piece',
    base_unit: 'piece',
  });
}

describe('purchases landed cost', () => {
  it('allocates landed cost by value, sums exactly, and derives product cost from the effective total', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier A' });
    const p1 = await seedProduct(db, 'LAND-1', 'Product 1');
    const p2 = await seedProduct(db, 'LAND-2', 'Product 2');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'land-create-1',
          supplierId,
          lines: [
            { productId: p1, qty: 2, unitCostUsdCents: 1000 },
            { productId: p2, qty: 1, unitCostUsdCents: 500 },
          ],
          landedCost: { amountUsdCents: 100, method: 'value', note: '  Freight  ' },
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    expect(body.totalCostUsdCents).toBe(2500);
    expect(body.landedCostUsdCents).toBe(100);
    expect(body.landedCostMethod).toBe('value');
    expect(body.landedCostNote).toBe('Freight');
    expect(body.returnsTotalUsdCents).toBe(0);
    expect(body.balanceUsdCents).toBe(2500);
    expect(body.paymentStatus).toBe('unpaid');
    expect(body.lines.map((line) => line.landedCostUsdCents)).toEqual([80, 20]);
    expect(body.lines.map((line) => line.effectiveLineTotalUsdCents)).toEqual([2080, 520]);

    const product1 = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(p1)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    const product2 = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(p2)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(product1).toEqual({ on_hand: 2, cost_usd_cents: 1040 });
    expect(product2).toEqual({ on_hand: 1, cost_usd_cents: 520 });

    const purchaseRow = await db
      .prepare(
        `SELECT landed_cost_usd_cents, landed_cost_method, landed_cost_note
           FROM purchases WHERE client_request_id = ?`,
      )
      .bind('land-create-1')
      .first<{
        landed_cost_usd_cents: number;
        landed_cost_method: string;
        landed_cost_note: string | null;
      }>();
    expect(purchaseRow).toEqual({
      landed_cost_usd_cents: 100,
      landed_cost_method: 'value',
      landed_cost_note: 'Freight',
    });
    const { results: itemRows } = await db
      .prepare(
        `SELECT pi.landed_cost_usd_cents
           FROM purchase_items pi
           JOIN purchases p ON p.id = pi.purchase_id
          WHERE p.client_request_id = ?
          ORDER BY pi.id ASC`,
      )
      .bind('land-create-1')
      .all<{ landed_cost_usd_cents: number }>();
    expect(itemRows.map((row) => row.landed_cost_usd_cents)).toEqual([80, 20]);

    // Rounding: 100 across three equal-weight lines => [34, 33, 33], summing to 100.
    const p3 = await seedProduct(db, 'LAND-3', 'Product 3');
    const p4 = await seedProduct(db, 'LAND-4', 'Product 4');
    const p5 = await seedProduct(db, 'LAND-5', 'Product 5');
    const roundedRes = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'land-create-round',
          supplierId,
          lines: [
            { productId: p3, qty: 1, unitCostUsdCents: 100 },
            { productId: p4, qty: 1, unitCostUsdCents: 100 },
            { productId: p5, qty: 1, unitCostUsdCents: 100 },
          ],
          landedCost: { amountUsdCents: 100 },
        }),
      ),
    );
    expect(roundedRes.status).toBe(201);
    const rounded = await readJson<PurchaseDto>(roundedRes);
    expect(rounded.landedCostMethod).toBe('value');
    expect(rounded.landedCostNote).toBeNull();
    const shares = rounded.lines.map((line) => line.landedCostUsdCents);
    expect(shares).toEqual([34, 33, 33]);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBe(100);
    expect(rounded.lines.map((line) => line.effectiveLineTotalUsdCents)).toEqual([134, 133, 133]);
  });

  it('allocates landed cost by base quantity when method is qty (unit factors)', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier B' });
    const p1 = await seedProduct(db, 'QTY-1', 'Dozen product');
    const p2 = await seedProduct(db, 'QTY-2', 'Piece product');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'land-qty-1',
          supplierId,
          lines: [
            { productId: p1, qty: 1, unit: 'dozen', unitCostUsdCents: 1200 },
            { productId: p2, qty: 5, unitCostUsdCents: 100 },
          ],
          landedCost: { amountUsdCents: 170, method: 'qty' },
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    expect(body.totalCostUsdCents).toBe(1700);
    expect(body.landedCostUsdCents).toBe(170);
    expect(body.landedCostMethod).toBe('qty');
    expect(body.lines[0]).toMatchObject({
      unit: 'dozen',
      unitFactor: 12,
      qty: 1,
      baseQty: 12,
      lineTotalUsdCents: 1200,
      landedCostUsdCents: 120,
      effectiveLineTotalUsdCents: 1320,
    });
    expect(body.lines[1]).toMatchObject({
      qty: 5,
      baseQty: 5,
      lineTotalUsdCents: 500,
      landedCostUsdCents: 50,
      effectiveLineTotalUsdCents: 550,
    });

    const product1 = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(p1)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    const product2 = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(p2)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(product1).toEqual({ on_hand: 12, cost_usd_cents: 110 });
    expect(product2).toEqual({ on_hand: 5, cost_usd_cents: 110 });
  });

  it('falls back to base-quantity weights when value weights sum to zero', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier C' });
    const p1 = await seedProduct(db, 'ZERO-1', 'Free product 1');
    const p2 = await seedProduct(db, 'ZERO-2', 'Free product 2');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'land-zero-weights',
          supplierId,
          lines: [
            { productId: p1, qty: 2, unitCostUsdCents: 0 },
            { productId: p2, qty: 1, unitCostUsdCents: 0 },
          ],
          landedCost: { amountUsdCents: 50, method: 'value' },
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    expect(body.totalCostUsdCents).toBe(0);
    expect(body.lines.map((line) => line.landedCostUsdCents)).toEqual([33, 17]);
    expect(body.lines.map((line) => line.effectiveLineTotalUsdCents)).toEqual([33, 17]);

    const product1 = await db
      .prepare('SELECT cost_usd_cents FROM products WHERE id = ?')
      .bind(p1)
      .first<{ cost_usd_cents: number }>();
    expect(product1?.cost_usd_cents).toBe(17);
  });

  it('recalculates allocation and product cost when a purchase is patched', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier D' });
    const productId = await seedProduct(db, 'PATCH-LAND', 'Patch product');

    const createRes = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'patch-land-create',
          supplierId,
          lines: [{ productId, qty: 4, unitCostUsdCents: 100 }],
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const created = await readJson<PurchaseDto>(createRes);
    expect(created.landedCostUsdCents).toBe(0);
    expect(created.lines[0].effectiveLineTotalUsdCents).toBe(400);

    const patchRes = await onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${created.id}`, 'PATCH', {
          clientRequestId: 'patch-land-1',
          supplierId,
          lines: [{ productId, qty: 4, unitCostUsdCents: 100 }],
          landedCost: { amountUsdCents: 40, method: 'qty', note: 'Handling' },
        }),
        { id: String(created.id) },
      ),
    );
    expect(patchRes.status).toBe(200);
    const patched = await readJson<PurchaseDto>(patchRes);
    expect(patched.totalCostUsdCents).toBe(400);
    expect(patched.landedCostUsdCents).toBe(40);
    expect(patched.landedCostMethod).toBe('qty');
    expect(patched.landedCostNote).toBe('Handling');
    expect(patched.lines[0].landedCostUsdCents).toBe(40);
    expect(patched.lines[0].effectiveLineTotalUsdCents).toBe(440);

    const afterPatch = await db
      .prepare('SELECT cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ cost_usd_cents: number }>();
    expect(afterPatch?.cost_usd_cents).toBe(110);

    const resetRes = await onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${created.id}`, 'PATCH', {
          clientRequestId: 'patch-land-2',
          supplierId,
          lines: [{ productId, qty: 4, unitCostUsdCents: 100 }],
        }),
        { id: String(created.id) },
      ),
    );
    expect(resetRes.status).toBe(200);
    const reset = await readJson<PurchaseDto>(resetRes);
    expect(reset.landedCostUsdCents).toBe(0);
    expect(reset.landedCostMethod).toBe('value');
    expect(reset.landedCostNote).toBeNull();
    expect(reset.lines[0].landedCostUsdCents).toBe(0);
    expect(reset.lines[0].effectiveLineTotalUsdCents).toBe(400);

    const afterReset = await db
      .prepare('SELECT cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ cost_usd_cents: number }>();
    expect(afterReset?.cost_usd_cents).toBe(100);
  });

  it('re-derives product cost from the latest remaining purchase line, landed included, after delete', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier E' });
    const productId = await seedProduct(db, 'DELETE-LAND', 'Delete product');

    const firstRes = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'del-land-first',
          supplierId,
          receivedDate: '2026-12-01',
          lines: [{ productId, qty: 10, unitCostUsdCents: 100 }],
          landedCost: { amountUsdCents: 100, method: 'value' },
        }),
      ),
    );
    expect(firstRes.status).toBe(201);

    const secondRes = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'del-land-second',
          supplierId,
          receivedDate: '2026-12-10',
          lines: [{ productId, qty: 2, unitCostUsdCents: 300 }],
          landedCost: { amountUsdCents: 40, method: 'value' },
        }),
      ),
    );
    expect(secondRes.status).toBe(201);
    const second = await readJson<PurchaseDto>(secondRes);

    const beforeDelete = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(beforeDelete).toEqual({ on_hand: 12, cost_usd_cents: 320 });

    const deleteRes = await onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${second.id}`, 'DELETE', {
          clientRequestId: 'del-land-delete',
        }),
        { id: String(second.id) },
      ),
    );
    expect(deleteRes.status).toBe(200);

    const afterDelete = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(afterDelete).toEqual({ on_hand: 10, cost_usd_cents: 110 });
  });

  it('keeps legacy behavior when landedCost is omitted', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier F' });
    const productId = await seedProduct(db, 'LEGACY-LAND', 'Legacy product');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'legacy-land-1',
          supplierId,
          lines: [{ productId, qty: 3, unitCostUsdCents: 333 }],
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    expect(body.totalCostUsdCents).toBe(999);
    expect(body.landedCostUsdCents).toBe(0);
    expect(body.landedCostMethod).toBe('value');
    expect(body.landedCostNote).toBeNull();
    expect(body.returnsTotalUsdCents).toBe(0);
    expect(body.balanceUsdCents).toBe(999);
    expect(body.paymentStatus).toBe('unpaid');
    expect(body.lines[0].landedCostUsdCents).toBe(0);
    expect(body.lines[0].effectiveLineTotalUsdCents).toBe(999);

    const product = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(product).toEqual({ on_hand: 3, cost_usd_cents: 333 });
  });
});

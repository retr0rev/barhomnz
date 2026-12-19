// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  onRequestDelete as deletePurchase,
  onRequestGet as getPurchases,
  onRequestPatch as patchPurchase,
  onRequestPost as postPurchase,
  type PurchaseDto,
} from '../../server/api/purchases';
import {
  onRequestGet as getPurchaseReturns,
  onRequestPost as postPurchaseReturn,
  type PurchaseReturnDto,
} from '../../server/api/purchaseReturns';
import { onRequestPost as postSupplierPayment } from '../../server/api/supplierPayments';
import {
  onRequestGet as getSupplierPrices,
  type ProductSupplierPricesDto,
} from '../../server/api/supplierPrices';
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
  nameEn: string,
  nameAr: string | null = null,
  active = 1,
): Promise<number> {
  return insertRow(db, 'products', {
    sku,
    name_en: nameEn,
    name_ar: nameAr,
    cost_usd_cents: 0,
    on_hand: 0,
    unit: 'piece',
    base_unit: 'piece',
    active,
  });
}

async function createPurchase(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ status: number; dto: PurchaseDto }> {
  const response = await postPurchase(
    ctx(db, jsonRequest('http://127.0.0.1/api/purchases', 'POST', body)),
  );
  return { status: response.status, dto: await readJson<PurchaseDto>(response) };
}

async function purchaseItemIds(
  db: DatabaseHandle,
  purchaseId: number,
): Promise<Array<{ id: number; product_id: number; qty: number }>> {
  const { results } = await db
    .prepare('SELECT id, product_id, qty FROM purchase_items WHERE purchase_id = ? ORDER BY id ASC')
    .bind(purchaseId)
    .all<{ id: number; product_id: number; qty: number }>();
  return results;
}

function returnRequest(body: Record<string, unknown>): Request {
  return jsonRequest('http://127.0.0.1/api/purchase-returns', 'POST', body);
}

describe('purchase returns (debit notes)', () => {
  it('creates a return, reduces stock, writes the movement ledger, formats return_no and audits', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier One' });
    const p1 = await seedProduct(db, 'RET-1', 'Return product 1', 'منتج ١');
    const p2 = await seedProduct(db, 'RET-2', 'Return product 2', null);

    const created = await createPurchase(db, {
      clientRequestId: 'ret-base-purchase',
      supplierId,
      lines: [
        { productId: p1, qty: 5, unitCostUsdCents: 200 },
        { productId: p2, qty: 2, unit: 'dozen', unitCostUsdCents: 1200 },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.dto.totalCostUsdCents).toBe(3400);
    const items = await purchaseItemIds(db, created.dto.id);
    expect(items).toHaveLength(2);

    const response = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-create-1',
          purchaseId: created.dto.id,
          lines: [
            { purchaseItemId: items[0].id, qty: 2, reason: '  damaged  ' },
            { purchaseItemId: items[1].id, qty: 1 },
          ],
          reason: '  wrong_batch  ',
          note: '  Returned to supplier  ',
        }),
      ),
    );
    expect(response.status).toBe(201);
    const dto = await readJson<PurchaseReturnDto>(response);
    expect(dto.id).toBeGreaterThan(0);
    expect(dto.returnNo).toMatch(/^PR-\d{8}-\d+$/);
    expect(dto.returnNo).toBe(
      `PR-${dto.businessDate.replace(/-/g, '')}-${dto.id}`,
    );
    expect(dto.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(dto.purchaseId).toBe(created.dto.id);
    expect(dto.supplierId).toBe(supplierId);
    expect(dto.supplierName).toBe('Supplier One');
    expect(dto.reason).toBe('wrong_batch');
    expect(dto.note).toBe('Returned to supplier');
    expect(dto.totalUsdCents).toBe(1600);
    expect(dto.actor).toBe('tester');
    expect(dto.clientRequestId).toBe('ret-create-1');
    expect(dto.items).toHaveLength(2);
    expect(dto.items[0]).toMatchObject({
      purchaseItemId: items[0].id,
      productId: p1,
      sku: 'RET-1',
      nameEn: 'Return product 1',
      nameAr: 'منتج ١',
      unit: 'piece',
      unitFactor: 1,
      qty: 2,
      baseQty: 2,
      unitCostUsdCents: 200,
      lineTotalUsdCents: 400,
      reason: 'damaged',
    });
    expect(dto.items[1]).toMatchObject({
      purchaseItemId: items[1].id,
      productId: p2,
      unit: 'dozen',
      unitFactor: 12,
      qty: 1,
      baseQty: 12,
      unitCostUsdCents: 1200,
      lineTotalUsdCents: 1200,
      reason: null,
    });

    const product1 = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(p1)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    const product2 = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(p2)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(product1).toEqual({ on_hand: 3, cost_usd_cents: 200 });
    expect(product2).toEqual({ on_hand: 12, cost_usd_cents: 100 });

    const { results: movements } = await db
      .prepare(
        `SELECT product_id, qty_delta, type, reason, note, reference_type, reference_id, actor
           FROM inventory_movements
          WHERE reference_type = 'purchase_return' AND reference_id = ?
          ORDER BY product_id ASC`,
      )
      .bind(dto.id)
      .all<{
        product_id: number;
        qty_delta: number;
        type: string;
        reason: string;
        note: string;
        reference_type: string;
        reference_id: number;
        actor: string;
      }>();
    expect(movements).toHaveLength(2);
    expect(movements[0]).toMatchObject({
      product_id: p1,
      qty_delta: -2,
      type: 'adjustment',
      reason: 'return_to_supplier',
      reference_type: 'purchase_return',
      reference_id: dto.id,
      actor: 'tester',
    });
    expect(movements[0].note).toContain(dto.returnNo);
    expect(movements[1]).toMatchObject({
      product_id: p2,
      qty_delta: -12,
      type: 'adjustment',
      reason: 'return_to_supplier',
    });
    expect(movements[1].note).toContain(dto.returnNo);

    // Purchase DTO reflects the return in returnsTotal / balance / status.
    const listRes = await getPurchases(ctx(db, new Request('http://127.0.0.1/api/purchases')));
    expect(listRes.status).toBe(200);
    const purchases = await readJson<PurchaseDto[]>(listRes);
    expect(purchases[0]).toMatchObject({
      id: created.dto.id,
      returnsTotalUsdCents: 1600,
      paidUsdCents: 0,
      balanceUsdCents: 1800,
      paymentStatus: 'unpaid',
    });

    const audit = await db
      .prepare(
        `SELECT action, entity_type, entity_id, username, summary, metadata_json
           FROM audit_log WHERE action = 'purchase.return'`,
      )
      .bind()
      .first<{
        action: string;
        entity_type: string;
        entity_id: string;
        username: string;
        summary: string;
        metadata_json: string;
      }>();
    expect(audit).not.toBeNull();
    expect(audit?.entity_type).toBe('purchase_return');
    expect(audit?.entity_id).toBe(String(dto.id));
    expect(audit?.username).toBe('tester');
    expect(audit?.summary).toContain(dto.returnNo);
    const metadata = JSON.parse(audit?.metadata_json ?? '{}') as {
      returnNo?: string;
      purchaseId?: number;
      totalUsdCents?: number;
    };
    expect(metadata.returnNo).toBe(dto.returnNo);
    expect(metadata.purchaseId).toBe(created.dto.id);
    expect(metadata.totalUsdCents).toBe(1600);
  });

  it('replays the same clientRequestId with 200 and does not double-decrement stock', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Replay' });
    const productId = await seedProduct(db, 'REPLAY-1', 'Replay product');
    const created = await createPurchase(db, {
      clientRequestId: 'replay-purchase',
      supplierId,
      lines: [{ productId, qty: 5, unitCostUsdCents: 200 }],
    });
    const [item] = await purchaseItemIds(db, created.dto.id);

    const body = {
      clientRequestId: 'ret-replay-key',
      purchaseId: created.dto.id,
      lines: [{ purchaseItemId: item.id, qty: 2 }],
    };
    const first = await postPurchaseReturn(ctx(db, returnRequest(body)));
    expect(first.status).toBe(201);
    const firstDto = await readJson<PurchaseReturnDto>(first);

    const second = await postPurchaseReturn(ctx(db, returnRequest(body)));
    expect(second.status).toBe(200);
    const secondDto = await readJson<PurchaseReturnDto>(second);
    expect(secondDto.id).toBe(firstDto.id);
    expect(secondDto.returnNo).toBe(firstDto.returnNo);

    const product = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number }>();
    expect(product?.on_hand).toBe(3);
    const returnCount = await db
      .prepare('SELECT COUNT(*) AS n FROM purchase_returns')
      .bind()
      .first<{ n: number }>();
    expect(returnCount?.n).toBe(1);
    const movementCount = await db
      .prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE reference_type = 'purchase_return'")
      .bind()
      .first<{ n: number }>();
    expect(movementCount?.n).toBe(1);
  });

  it('rejects return quantities beyond the remaining purchased quantity', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Limit' });
    const productId = await seedProduct(db, 'LIMIT-1', 'Limit product');
    const created = await createPurchase(db, {
      clientRequestId: 'limit-purchase',
      supplierId,
      lines: [{ productId, qty: 5, unitCostUsdCents: 200 }],
    });
    const [item] = await purchaseItemIds(db, created.dto.id);

    const first = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-limit-1',
          purchaseId: created.dto.id,
          lines: [{ purchaseItemId: item.id, qty: 4 }],
        }),
      ),
    );
    expect(first.status).toBe(201);

    const second = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-limit-2',
          purchaseId: created.dto.id,
          lines: [{ purchaseItemId: item.id, qty: 2 }],
        }),
      ),
    );
    expect(second.status).toBe(422);
    const error = (await second.json()) as {
      error: { code: string; details?: { purchaseItemId?: number; remainingQty?: number } };
    };
    expect(error.error.code).toBe('RETURN_QTY_EXCEEDS');
    expect(error.error.details).toEqual({ purchaseItemId: item.id, remainingQty: 1 });
  });

  it('validates purchase existence, line ownership, uniqueness and schema', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Validate' });
    const productId = await seedProduct(db, 'VALID-1', 'Validate product');
    const purchaseA = await createPurchase(db, {
      clientRequestId: 'valid-purchase-a',
      supplierId,
      lines: [{ productId, qty: 5, unitCostUsdCents: 200 }],
    });
    const purchaseB = await createPurchase(db, {
      clientRequestId: 'valid-purchase-b',
      supplierId,
      lines: [{ productId, qty: 3, unitCostUsdCents: 200 }],
    });
    const [itemA] = await purchaseItemIds(db, purchaseA.dto.id);
    const [itemB] = await purchaseItemIds(db, purchaseB.dto.id);

    const missingPurchase = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-missing-purchase',
          purchaseId: 99999,
          lines: [{ purchaseItemId: itemA.id, qty: 1 }],
        }),
      ),
    );
    expect(missingPurchase.status).toBe(404);
    expect(((await missingPurchase.json()) as { error: { code: string } }).error.code).toBe(
      'PURCHASE_NOT_FOUND',
    );

    const foreignLine = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-foreign-line',
          purchaseId: purchaseA.dto.id,
          lines: [{ purchaseItemId: itemB.id, qty: 1 }],
        }),
      ),
    );
    expect(foreignLine.status).toBe(422);
    expect(((await foreignLine.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_RETURN_LINES',
    );

    const duplicateLine = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-duplicate-line',
          purchaseId: purchaseA.dto.id,
          lines: [
            { purchaseItemId: itemA.id, qty: 1 },
            { purchaseItemId: itemA.id, qty: 1 },
          ],
        }),
      ),
    );
    expect(duplicateLine.status).toBe(422);
    expect(((await duplicateLine.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_RETURN_LINES',
    );

    const emptyLines = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-empty-lines',
          purchaseId: purchaseA.dto.id,
          lines: [],
        }),
      ),
    );
    expect(emptyLines.status).toBe(400);

    const zeroQty = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-zero-qty',
          purchaseId: purchaseA.dto.id,
          lines: [{ purchaseItemId: itemA.id, qty: 0 }],
        }),
      ),
    );
    expect(zeroQty.status).toBe(400);
  });

  it('rejects returns that exceed on-hand stock', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Stock' });
    const productId = await seedProduct(db, 'STOCK-1', 'Stock product');
    const created = await createPurchase(db, {
      clientRequestId: 'stock-purchase',
      supplierId,
      lines: [{ productId, qty: 5, unitCostUsdCents: 200 }],
    });
    const [item] = await purchaseItemIds(db, created.dto.id);
    await db.prepare('UPDATE products SET on_hand = 1 WHERE id = ?').bind(productId).run();

    const response = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'ret-insufficient',
          purchaseId: created.dto.id,
          lines: [{ purchaseItemId: item.id, qty: 2 }],
        }),
      ),
    );
    expect(response.status).toBe(422);
    const error = (await response.json()) as {
      error: { code: string; details?: { productId?: number; onHand?: number; requestedBaseQty?: number } };
    };
    expect(error.error.code).toBe('INSUFFICIENT_STOCK');
    expect(error.error.details).toEqual({
      productId,
      onHand: 1,
      requestedBaseQty: 2,
    });
    const product = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number }>();
    expect(product?.on_hand).toBe(1);
  });

  it('aggregates base quantities per product across multiple lines of one return', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Aggregate' });
    const productId = await seedProduct(db, 'AGG-1', 'Aggregate product');
    const created = await createPurchase(db, {
      clientRequestId: 'agg-purchase',
      supplierId,
      lines: [
        { productId, qty: 2, unitCostUsdCents: 100 },
        { productId, qty: 3, unitCostUsdCents: 100 },
      ],
    });
    const items = await purchaseItemIds(db, created.dto.id);
    expect(items).toHaveLength(2);
    await db.prepare('UPDATE products SET on_hand = 4 WHERE id = ?').bind(productId).run();

    const body = {
      clientRequestId: 'ret-aggregate',
      purchaseId: created.dto.id,
      lines: items.map((item) => ({ purchaseItemId: item.id, qty: item.qty })),
    };
    const insufficient = await postPurchaseReturn(ctx(db, returnRequest(body)));
    expect(insufficient.status).toBe(422);
    const error = (await insufficient.json()) as {
      error: { code: string; details?: { productId?: number; onHand?: number; requestedBaseQty?: number } };
    };
    expect(error.error.code).toBe('INSUFFICIENT_STOCK');
    expect(error.error.details).toEqual({
      productId,
      onHand: 4,
      requestedBaseQty: 5,
    });

    await db.prepare('UPDATE products SET on_hand = 5 WHERE id = ?').bind(productId).run();
    const ok = await postPurchaseReturn(ctx(db, returnRequest(body)));
    expect(ok.status).toBe(201);
    const dto = await readJson<PurchaseReturnDto>(ok);
    expect(dto.totalUsdCents).toBe(500);
    expect(dto.items.map((item) => item.baseQty)).toEqual([2, 3]);

    const product = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number }>();
    expect(product?.on_hand).toBe(0);
    const { results: movements } = await db
      .prepare(
        `SELECT qty_delta FROM inventory_movements
          WHERE reference_type = 'purchase_return' AND reference_id = ?`,
      )
      .bind(dto.id)
      .all<{ qty_delta: number }>();
    expect(movements).toEqual([{ qty_delta: -5 }]);
  });

  it('lists returns newest first with supplierName/items and supports purchaseId/supplierId filters', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierA = await insertRow(db, 'suppliers', { name: 'Supplier Alpha' });
    const supplierB = await insertRow(db, 'suppliers', { name: 'Supplier Beta' });
    const productA = await seedProduct(db, 'LIST-A', 'List product A');
    const productB = await seedProduct(db, 'LIST-B', 'List product B');

    const purchaseA = await createPurchase(db, {
      clientRequestId: 'list-purchase-a',
      supplierId: supplierA,
      lines: [{ productId: productA, qty: 5, unitCostUsdCents: 100 }],
    });
    const purchaseB = await createPurchase(db, {
      clientRequestId: 'list-purchase-b',
      supplierId: supplierB,
      lines: [{ productId: productB, qty: 5, unitCostUsdCents: 300 }],
    });
    const [itemA] = await purchaseItemIds(db, purchaseA.dto.id);
    const [itemB] = await purchaseItemIds(db, purchaseB.dto.id);

    const returnA1 = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'list-return-a1',
          purchaseId: purchaseA.dto.id,
          lines: [{ purchaseItemId: itemA.id, qty: 1 }],
        }),
      ),
    );
    expect(returnA1.status).toBe(201);
    const dtoA1 = await readJson<PurchaseReturnDto>(returnA1);

    const returnB = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'list-return-b',
          purchaseId: purchaseB.dto.id,
          lines: [{ purchaseItemId: itemB.id, qty: 2 }],
        }),
      ),
    );
    expect(returnB.status).toBe(201);
    const dtoB = await readJson<PurchaseReturnDto>(returnB);

    const allRes = await getPurchaseReturns(
      ctx(db, new Request('http://127.0.0.1/api/purchase-returns')),
    );
    expect(allRes.status).toBe(200);
    const all = await readJson<PurchaseReturnDto[]>(allRes);
    expect(all.map((entry) => entry.id)).toEqual([dtoB.id, dtoA1.id]);
    expect(all[0].supplierName).toBe('Supplier Beta');
    expect(all[0].items).toHaveLength(1);
    expect(all[1].supplierName).toBe('Supplier Alpha');

    const byPurchaseRes = await getPurchaseReturns(
      ctx(
        db,
        new Request(`http://127.0.0.1/api/purchase-returns?purchaseId=${purchaseA.dto.id}`),
      ),
    );
    const byPurchase = await readJson<PurchaseReturnDto[]>(byPurchaseRes);
    expect(byPurchase.map((entry) => entry.id)).toEqual([dtoA1.id]);

    const bySupplierRes = await getPurchaseReturns(
      ctx(
        db,
        new Request(`http://127.0.0.1/api/purchase-returns?supplierId=${supplierB}`),
      ),
    );
    const bySupplier = await readJson<PurchaseReturnDto[]>(bySupplierRes);
    expect(bySupplier.map((entry) => entry.id)).toEqual([dtoB.id]);

    const badFilter = await getPurchaseReturns(
      ctx(db, new Request('http://127.0.0.1/api/purchase-returns?purchaseId=abc')),
    );
    expect(badFilter.status).toBe(400);
  });

  it('subtracts returns from the supplier payment remaining balance', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Pay' });
    const productId = await seedProduct(db, 'PAY-1', 'Pay product');
    const created = await createPurchase(db, {
      clientRequestId: 'pay-purchase',
      supplierId,
      lines: [{ productId, qty: 5, unitCostUsdCents: 200 }],
    });
    const [item] = await purchaseItemIds(db, created.dto.id);

    const returned = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'pay-return',
          purchaseId: created.dto.id,
          lines: [{ purchaseItemId: item.id, qty: 2 }],
        }),
      ),
    );
    expect(returned.status).toBe(201);
    const returnDto = await readJson<PurchaseReturnDto>(returned);
    expect(returnDto.totalUsdCents).toBe(400);

    const overpay = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'pay-over',
          purchaseId: created.dto.id,
          amountUsdCents: 601,
          method: 'cash',
        }),
      ),
    );
    expect(overpay.status).toBe(422);
    const error = (await overpay.json()) as {
      error: { code: string; details?: { remainingUsdCents?: number; requestedUsdCents?: number } };
    };
    expect(error.error.code).toBe('PAYMENT_EXCEEDS_BALANCE');
    expect(error.error.details).toEqual({ remainingUsdCents: 600, requestedUsdCents: 601 });

    const partialPay = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'pay-partial',
          purchaseId: created.dto.id,
          amountUsdCents: 100,
          method: 'cash',
        }),
      ),
    );
    expect(partialPay.status).toBe(201);

    const listAfterPartial = await readJson<PurchaseDto[]>(
      await getPurchases(ctx(db, new Request('http://127.0.0.1/api/purchases'))),
    );
    expect(listAfterPartial[0]).toMatchObject({
      returnsTotalUsdCents: 400,
      paidUsdCents: 100,
      balanceUsdCents: 500,
      paymentStatus: 'partial',
    });

    const finalPay = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'pay-final',
          purchaseId: created.dto.id,
          amountUsdCents: 500,
          method: 'cash',
        }),
      ),
    );
    expect(finalPay.status).toBe(201);

    const listAfterPaid = await readJson<PurchaseDto[]>(
      await getPurchases(ctx(db, new Request('http://127.0.0.1/api/purchases'))),
    );
    expect(listAfterPaid[0]).toMatchObject({
      returnsTotalUsdCents: 400,
      paidUsdCents: 600,
      balanceUsdCents: 0,
      paymentStatus: 'paid',
    });
  });

  it('blocks patching and deleting a purchase that has returns', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Guard' });
    const productId = await seedProduct(db, 'GUARD-1', 'Guard product');
    const created = await createPurchase(db, {
      clientRequestId: 'guard-purchase',
      supplierId,
      lines: [{ productId, qty: 5, unitCostUsdCents: 200 }],
    });
    const [item] = await purchaseItemIds(db, created.dto.id);

    const returned = await postPurchaseReturn(
      ctx(
        db,
        returnRequest({
          clientRequestId: 'guard-return',
          purchaseId: created.dto.id,
          lines: [{ purchaseItemId: item.id, qty: 1 }],
        }),
      ),
    );
    expect(returned.status).toBe(201);

    const patchRes = await patchPurchase(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${created.dto.id}`, 'PATCH', {
          clientRequestId: 'guard-patch',
          supplierId,
          lines: [{ productId, qty: 5, unitCostUsdCents: 250 }],
        }),
        { id: String(created.dto.id) },
      ),
    );
    expect(patchRes.status).toBe(422);
    expect(((await patchRes.json()) as { error: { code: string } }).error.code).toBe(
      'PURCHASE_HAS_RETURNS',
    );

    const deleteRes = await deletePurchase(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${created.dto.id}`, 'DELETE', {
          clientRequestId: 'guard-delete',
        }),
        { id: String(created.dto.id) },
      ),
    );
    expect(deleteRes.status).toBe(409);
    expect(((await deleteRes.json()) as { error: { code: string } }).error.code).toBe(
      'PURCHASE_HAS_RETURNS',
    );

    const purchaseRow = await db
      .prepare('SELECT total_cost_usd_cents FROM purchases WHERE id = ?')
      .bind(created.dto.id)
      .first<{ total_cost_usd_cents: number }>();
    expect(purchaseRow?.total_cost_usd_cents).toBe(1000);
    const editCount = await db
      .prepare('SELECT COUNT(*) AS n FROM purchase_edits')
      .bind()
      .first<{ n: number }>();
    expect(editCount?.n).toBe(0);
  });

  it('compares supplier prices with latest-per-supplier, landed cost, best/latest and empty products', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierA = await insertRow(db, 'suppliers', { name: 'Supplier A' });
    const supplierB = await insertRow(db, 'suppliers', { name: 'Supplier B' });
    const productP = await seedProduct(db, 'PRICE-P', 'Beta product', 'منتج بيتا');
    const productQ = await seedProduct(db, 'PRICE-Q', 'Alpha product', null);
    const productEmpty = await seedProduct(db, 'PRICE-EMPTY', 'Empty product', null);
    const productInactive = await seedProduct(db, 'PRICE-OFF', 'Inactive product', null, 0);

    // Product P, supplier A: older purchase @ 100/base, newer purchase @ 140/base.
    const pa1 = await createPurchase(db, {
      clientRequestId: 'price-pa-1',
      supplierId: supplierA,
      receivedDate: '2026-12-01',
      lines: [{ productId: productP, qty: 10, unitCostUsdCents: 100 }],
    });
    expect(pa1.status).toBe(201);
    const pa2 = await createPurchase(db, {
      clientRequestId: 'price-pa-2',
      supplierId: supplierA,
      receivedDate: '2026-12-05',
      lines: [{ productId: productP, qty: 2, unitCostUsdCents: 140 }],
    });
    expect(pa2.status).toBe(201);
    // Product P, supplier B: newer than A's first, older than A's latest;
    // goods 2 × 500 = 1000 plus 100 landed => 550 per base unit.
    const pb = await createPurchase(db, {
      clientRequestId: 'price-pb',
      supplierId: supplierB,
      receivedDate: '2026-12-03',
      lines: [{ productId: productP, qty: 2, unitCostUsdCents: 500 }],
      landedCost: { amountUsdCents: 100, method: 'value' },
    });
    expect(pb.status).toBe(201);

    // Product Q and inactive product R both have purchase lines.
    const qPurchase = await createPurchase(db, {
      clientRequestId: 'price-q',
      supplierId: supplierB,
      receivedDate: '2026-12-02',
      lines: [{ productId: productQ, qty: 1, unitCostUsdCents: 50 }],
    });
    expect(qPurchase.status).toBe(201);
    const inactivePurchase = await createPurchase(db, {
      clientRequestId: 'price-inactive',
      supplierId: supplierA,
      receivedDate: '2026-12-02',
      lines: [{ productId: productInactive, qty: 1, unitCostUsdCents: 70 }],
    });
    expect(inactivePurchase.status).toBe(201);

    const allRes = await getSupplierPrices(
      ctx(db, new Request('http://127.0.0.1/api/supplier-prices')),
    );
    expect(allRes.status).toBe(200);
    const all = await readJson<ProductSupplierPricesDto[]>(allRes);
    expect(all.map((row) => row.productId)).toEqual([productQ, productP]);
    expect(all.some((row) => row.productId === productInactive)).toBe(false);

    const pRow = all.find((row) => row.productId === productP);
    expect(pRow).toMatchObject({
      sku: 'PRICE-P',
      nameEn: 'Beta product',
      nameAr: 'منتج بيتا',
      onHand: 14,
      baseUnit: 'piece',
      latestSupplierId: supplierA,
      latestBaseUnitCostUsdCents: 140,
      bestSupplierId: supplierA,
      minBaseUnitCostUsdCents: 140,
      maxBaseUnitCostUsdCents: 550,
    });
    expect(pRow?.suppliers).toHaveLength(2);
    expect(pRow?.suppliers[0]).toMatchObject({
      supplierId: supplierA,
      supplierName: 'Supplier A',
      purchaseId: pa2.dto.id,
      unit: 'piece',
      unitCostUsdCents: 140,
      qty: 2,
      baseQty: 2,
      baseUnitCostUsdCents: 140,
    });
    expect(pRow?.suppliers[1]).toMatchObject({
      supplierId: supplierB,
      supplierName: 'Supplier B',
      purchaseId: pb.dto.id,
      unitCostUsdCents: 500,
      qty: 2,
      baseQty: 2,
      baseUnitCostUsdCents: 550,
    });
    expect(pRow).toBeDefined();
    if (!pRow) throw new Error('expected supplier price row');
    expect(pRow.suppliers[0].receivedAt > pRow.suppliers[1].receivedAt).toBe(true);

    const requestedRes = await getSupplierPrices(
      ctx(db, new Request(`http://127.0.0.1/api/supplier-prices?productId=${productP}`)),
    );
    expect(requestedRes.status).toBe(200);
    const requested = await readJson<ProductSupplierPricesDto[]>(requestedRes);
    expect(requested).toHaveLength(1);
    expect(requested[0].productId).toBe(productP);

    const emptyRes = await getSupplierPrices(
      ctx(db, new Request(`http://127.0.0.1/api/supplier-prices?productId=${productEmpty}`)),
    );
    expect(emptyRes.status).toBe(200);
    const empty = await readJson<ProductSupplierPricesDto[]>(emptyRes);
    expect(empty).toEqual([
      {
        productId: productEmpty,
        sku: 'PRICE-EMPTY',
        nameEn: 'Empty product',
        nameAr: null,
        onHand: 0,
        baseUnit: 'piece',
        latestSupplierId: null,
        latestBaseUnitCostUsdCents: null,
        bestSupplierId: null,
        minBaseUnitCostUsdCents: null,
        maxBaseUnitCostUsdCents: null,
        suppliers: [],
      },
    ]);

    const missingRes = await getSupplierPrices(
      ctx(db, new Request('http://127.0.0.1/api/supplier-prices?productId=99999')),
    );
    expect(missingRes.status).toBe(404);

    const badRes = await getSupplierPrices(
      ctx(db, new Request('http://127.0.0.1/api/supplier-prices?productId=abc')),
    );
    expect(badRes.status).toBe(400);
  });
});

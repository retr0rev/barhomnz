// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as stocktakesApi from '../../server/api/stocktakes';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

function getRequest(url: string): Request {
  return new Request(url, { method: 'GET' });
}

async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function errorCode(response: Response): Promise<string> {
  const body = await readJson<{ error?: { code?: string } }>(response);
  return body.error?.code ?? '';
}

interface Seed {
  categoryA: number;
  categoryB: number;
  productA: number;
  productB: number;
  productOther: number;
  productInactive: number;
}

async function seed(db: DatabaseHandle): Promise<Seed> {
  const categoryA = await insertRow(db, 'categories', {
    name_en: 'Drinks',
    name_ar: 'مشروبات',
    color: '#112233',
    icon: 'cup',
  });
  const categoryB = await insertRow(db, 'categories', {
    name_en: 'Snacks',
    name_ar: 'وجبات خفيفة',
    color: '#445566',
    icon: 'cookie',
  });
  const productA = await insertRow(db, 'products', {
    sku: 'COF-1',
    name_en: 'Coffee',
    name_ar: 'قهوة',
    category_id: categoryA,
    cost_usd_cents: 250,
    on_hand: 10,
    active: 1,
    barcode: 'BC-ABC-1',
  });
  const productB = await insertRow(db, 'products', {
    sku: 'TEA-2',
    name_en: 'Tea',
    name_ar: 'شاي',
    category_id: categoryA,
    cost_usd_cents: 100,
    on_hand: 4,
    active: 1,
    barcode: 'BC-TEA-2',
  });
  const productOther = await insertRow(db, 'products', {
    sku: 'CHIP-3',
    name_en: 'Chips',
    name_ar: 'رقائق',
    category_id: categoryB,
    cost_usd_cents: 75,
    on_hand: 7,
    active: 1,
    barcode: 'BC-CHIP-3',
  });
  const productInactive = await insertRow(db, 'products', {
    sku: 'OLD-4',
    name_en: 'Old Item',
    name_ar: 'صنف قديم',
    category_id: categoryA,
    cost_usd_cents: 50,
    on_hand: 3,
    active: 0,
    barcode: 'BC-OLD-4',
  });
  return { categoryA, categoryB, productA, productB, productOther, productInactive };
}

interface Summary {
  id: number;
  name: string;
  status: string;
  categoryId: number | null;
  categoryName: string | null;
  categoryNameEn: string | null;
  blindCount: boolean;
  note: string | null;
  itemCount: number;
  countedCount: number;
  createdBy: string | null;
  createdAt: string;
  completedAt: string | null;
}

interface Item {
  id: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  categoryId: number | null;
  categoryColor: string | null;
  categoryIcon: string | null;
  unit: string;
  baseUnit: string;
  expectedQty: number;
  countedQty: number | null;
  variance: number | null;
  unitCostUsdCents: number;
  varianceValueUsdCents: number | null;
  note: string | null;
}

interface Detail {
  session: Summary;
  items: Item[];
  scanned?: {
    productId: number;
    nameAr: string | null;
    nameEn: string | null;
    sku: string;
    countedQty: number;
  };
  variances?: Array<{
    productId: number;
    sku: string;
    nameEn: string | null;
    nameAr: string | null;
    expectedQty: number;
    countedQty: number;
    variance: number;
    unitCostUsdCents: number;
    varianceValueUsdCents: number;
  }>;
}

function itemFor(detail: Detail, productId: number): Item {
  const item = detail.items.find((candidate) => candidate.productId === productId);
  if (!item) throw new Error(`missing item for product ${productId}`);
  return item;
}

async function createSession(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ status: number; detail: Detail }> {
  const res = await stocktakesApi.onRequestPost(
    ctx(db, jsonRequest('http://127.0.0.1/api/stocktakes', 'POST', body)),
  );
  return { status: res.status, detail: await readJson<Detail>(res) };
}

describe('stocktakes handlers', () => {
  it('creates a session with active products, is idempotent, and supports category filters', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const seeded = await seed(db);

    const created = await createSession(db, {
      clientRequestId: 'st-create-1',
      name: '  جرد أول  ',
      note: '  ملاحظة  ',
    });
    expect(created.status).toBe(201);
    expect(created.detail.session).toMatchObject({
      name: 'جرد أول',
      status: 'counting',
      categoryId: null,
      categoryName: null,
      categoryNameEn: null,
      blindCount: true,
      note: 'ملاحظة',
      itemCount: 3,
      countedCount: 0,
      createdBy: 'tester',
      completedAt: null,
    });
    expect(typeof created.detail.session.createdAt).toBe('string');
    // Active products only (inactive OLD-4 excluded).
    expect(created.detail.items.map((item) => item.productId).sort()).toEqual(
      [seeded.productA, seeded.productB, seeded.productOther].sort(),
    );
    const coffee = itemFor(created.detail, seeded.productA);
    expect(coffee).toMatchObject({
      sku: 'COF-1',
      nameEn: 'Coffee',
      nameAr: 'قهوة',
      categoryId: seeded.categoryA,
      categoryColor: '#112233',
      categoryIcon: 'cup',
      unit: 'piece',
      baseUnit: 'piece',
      expectedQty: 10,
      countedQty: null,
      variance: null,
      unitCostUsdCents: 250,
      varianceValueUsdCents: null,
      note: null,
    });

    // Replay with the same clientRequestId → 200, same session, no duplicate.
    const replay = await createSession(db, {
      clientRequestId: 'st-create-1',
      name: 'اسم مختلف',
    });
    expect(replay.status).toBe(200);
    expect(replay.detail.session.id).toBe(created.detail.session.id);
    const countRow = await db
      .prepare('SELECT COUNT(*) AS n FROM stocktake_sessions')
      .bind()
      .first<{ n: number }>();
    expect(countRow?.n).toBe(1);

    // Category filter + non-blind.
    const filtered = await createSession(db, {
      clientRequestId: 'st-create-2',
      name: 'جرد المشروبات',
      categoryId: seeded.categoryA,
      blindCount: false,
    });
    expect(filtered.status).toBe(201);
    expect(filtered.detail.session).toMatchObject({
      categoryId: seeded.categoryA,
      categoryName: 'مشروبات',
      categoryNameEn: 'Drinks',
      blindCount: false,
      itemCount: 2,
    });
    expect(filtered.detail.items.map((item) => item.productId).sort()).toEqual(
      [seeded.productA, seeded.productB].sort(),
    );

    // Validation errors.
    const emptyName = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/stocktakes', 'POST', {
          clientRequestId: 'st-bad',
          name: '   ',
        }),
      ),
    );
    expect(emptyName.status).toBe(400);
    expect(await errorCode(emptyName)).toBe('VALIDATION_ERROR');

    const missingCategory = await createSession(db, {
      clientRequestId: 'st-bad-cat',
      name: 'Jرد',
      categoryId: 9999,
    });
    expect(missingCategory.status).toBe(422);

    // List + detail (path-parsed and params-provided).
    const listRes = await stocktakesApi.onRequestGet(
      ctx(db, getRequest('http://127.0.0.1/api/stocktakes')),
    );
    expect(listRes.status).toBe(200);
    const list = await readJson<Summary[]>(listRes);
    expect(list).toHaveLength(2);
    expect(list.map((row) => row.id)).toContain(created.detail.session.id);

    const detailByPath = await stocktakesApi.onRequestGet(
      ctx(db, getRequest(`http://127.0.0.1/api/stocktakes/${created.detail.session.id}`)),
    );
    expect(detailByPath.status).toBe(200);
    expect((await readJson<Detail>(detailByPath)).session.id).toBe(created.detail.session.id);

    const detailByParams = await stocktakesApi.onRequestGet(
      ctx(db, getRequest('http://127.0.0.1/api/stocktakes'), {
        id: String(filtered.detail.session.id),
      }),
    );
    expect(detailByParams.status).toBe(200);
    expect((await readJson<Detail>(detailByParams)).session.id).toBe(filtered.detail.session.id);

    const missing = await stocktakesApi.onRequestGet(
      ctx(db, getRequest('http://127.0.0.1/api/stocktakes/9999')),
    );
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe('STOCKTAKE_NOT_FOUND');
  });

  it('scans by barcode, sku, and numeric id; increments counts; adds absent/inactive products', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const seeded = await seed(db);
    const { detail } = await createSession(db, {
      clientRequestId: 'st-scan',
      name: 'جرد المسح',
      categoryId: seeded.categoryA,
    });
    const id = detail.session.id;

    // Barcode, case-insensitive.
    const scanBarcode = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', { code: 'bc-abc-1' }),
      ),
    );
    expect(scanBarcode.status).toBe(200);
    const first = await readJson<Detail>(scanBarcode);
    expect(first.scanned).toEqual({
      productId: seeded.productA,
      nameAr: 'قهوة',
      nameEn: 'Coffee',
      sku: 'COF-1',
      countedQty: 1,
    });
    expect(itemFor(first, seeded.productA).countedQty).toBe(1);
    expect(first.session.countedCount).toBe(1);

    // Same product again via SKU (lowercase) → increments to 2.
    const scanSku = await stocktakesApi.onRequestScan(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', { code: 'cof-1' }),
      ),
    );
    expect(scanSku.status).toBe(200);
    const second = await readJson<Detail>(scanSku);
    expect(second.scanned?.countedQty).toBe(2);
    expect(itemFor(second, seeded.productA).countedQty).toBe(2);

    // Numeric product id.
    const scanId = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', {
          code: String(seeded.productB),
        }),
      ),
    );
    expect(scanId.status).toBe(200);
    const third = await readJson<Detail>(scanId);
    expect(third.scanned?.productId).toBe(seeded.productB);
    expect(third.scanned?.countedQty).toBe(1);

    // Product outside the category filter → added as an item.
    const scanOther = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', {
          code: 'BC-CHIP-3',
        }),
      ),
    );
    expect(scanOther.status).toBe(200);
    const withOther = await readJson<Detail>(scanOther);
    expect(itemFor(withOther, seeded.productOther).countedQty).toBe(1);
    expect(withOther.session.itemCount).toBe(3);

    // Inactive product → also added when scanned.
    const scanInactive = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', {
          code: 'bc-old-4',
        }),
      ),
    );
    expect(scanInactive.status).toBe(200);
    const withInactive = await readJson<Detail>(scanInactive);
    expect(withInactive.session.itemCount).toBe(4);
    expect(itemFor(withInactive, seeded.productInactive).countedQty).toBe(1);

    // Unknown code → 404 PRODUCT_NOT_FOUND.
    const unknown = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', { code: 'NOPE' }),
      ),
    );
    expect(unknown.status).toBe(404);
    expect(await errorCode(unknown)).toBe('PRODUCT_NOT_FOUND');

    // Missing session → 404 STOCKTAKE_NOT_FOUND.
    const missingSession = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/stocktakes/9999/scan', 'POST', { code: 'COF-1' }),
      ),
    );
    expect(missingSession.status).toBe(404);
    expect(await errorCode(missingSession)).toBe('STOCKTAKE_NOT_FOUND');

    // Invalid body → 400.
    const invalid = await stocktakesApi.onRequestPost(
      ctx(db, jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', { code: '  ' })),
    );
    expect(invalid.status).toBe(400);
  });

  it('patches item counts, computes variance, clears counts, and rejects foreign items', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const seeded = await seed(db);
    const first = await createSession(db, { clientRequestId: 'st-patch-1', name: 'جرد 1' });
    const second = await createSession(db, { clientRequestId: 'st-patch-2', name: 'جرد 2' });
    const id = first.detail.session.id;
    const coffee = itemFor(first.detail, seeded.productA); // on_hand 10, cost 250

    const setRes = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`,
          'PATCH',
          { countedQty: 6, note: '  damaged box  ' },
        ),
      ),
    );
    expect(setRes.status).toBe(200);
    const set = await readJson<Detail>(setRes);
    expect(itemFor(set, seeded.productA)).toMatchObject({
      expectedQty: 10,
      countedQty: 6,
      variance: -4,
      varianceValueUsdCents: -1000,
      note: 'damaged box',
    });
    expect(set.session.countedCount).toBe(1);

    // Update count only → note preserved.
    const updateRes = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`,
          'PATCH',
          { countedQty: 13 },
        ),
      ),
    );
    expect(updateRes.status).toBe(200);
    const updated = await readJson<Detail>(updateRes);
    expect(itemFor(updated, seeded.productA)).toMatchObject({
      countedQty: 13,
      variance: 3,
      varianceValueUsdCents: 750,
      note: 'damaged box',
    });

    // Zero is a valid count.
    const zeroRes = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`,
          'PATCH',
          { countedQty: 0 },
        ),
      ),
    );
    expect(zeroRes.status).toBe(200);
    expect(itemFor(await readJson<Detail>(zeroRes), seeded.productA)).toMatchObject({
      countedQty: 0,
      variance: -10,
      varianceValueUsdCents: -2500,
    });

    // Clear back to uncounted (null).
    const clearRes = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`,
          'PATCH',
          { countedQty: null },
        ),
      ),
    );
    expect(clearRes.status).toBe(200);
    const cleared = await readJson<Detail>(clearRes);
    expect(itemFor(cleared, seeded.productA)).toMatchObject({
      countedQty: null,
      variance: null,
      varianceValueUsdCents: null,
    });
    expect(cleared.session.countedCount).toBe(0);

    // Negative count → validation error.
    const negative = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`,
          'PATCH',
          { countedQty: -1 },
        ),
      ),
    );
    expect(negative.status).toBe(400);
    expect(await errorCode(negative)).toBe('VALIDATION_ERROR');

    // Item from another session → 404 ITEM_NOT_FOUND.
    const otherItem = itemFor(second.detail, seeded.productA);
    const foreign = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${id}/items/${otherItem.id}`,
          'PATCH',
          { countedQty: 1 },
        ),
      ),
    );
    expect(foreign.status).toBe(404);
    expect(await errorCode(foreign)).toBe('ITEM_NOT_FOUND');

    // Unknown item id → 404 ITEM_NOT_FOUND; unknown session → 404 STOCKTAKE_NOT_FOUND.
    const missingItem = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/items/99999`, 'PATCH', {
          countedQty: 1,
        }),
      ),
    );
    expect(missingItem.status).toBe(404);
    expect(await errorCode(missingItem)).toBe('ITEM_NOT_FOUND');

    const missingSession = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/9999/items/${coffee.id}`, 'PATCH', {
          countedQty: 1,
        }),
      ),
    );
    expect(missingSession.status).toBe(404);
    expect(await errorCode(missingSession)).toBe('STOCKTAKE_NOT_FOUND');
  });

  it('completes a session: snapshots expected, adjusts stock, writes movements, preserves history', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const seeded = await seed(db);
    const { detail } = await createSession(db, {
      clientRequestId: 'st-complete',
      name: 'جرد نهاية الشهر',
    });
    const id = detail.session.id;

    // Coffee: on_hand 10, cost 250 → count 8 (variance -2).
    // Tea: on_hand 4, cost 100 → count 4 (zero variance, no movement).
    // Chips: on_hand 7 → left uncounted.
    const coffee = itemFor(detail, seeded.productA);
    const tea = itemFor(detail, seeded.productB);

    await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`, 'PATCH', {
          countedQty: 8,
          note: 'two missing',
        }),
      ),
    );
    await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/items/${tea.id}`, 'PATCH', {
          countedQty: 4,
        }),
      ),
    );

    const completeRes = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/complete`, 'POST', {
          clientRequestId: 'complete-1',
        }),
      ),
    );
    expect(completeRes.status).toBe(200);
    const completed = await readJson<Detail>(completeRes);
    expect(completed.session.status).toBe('completed');
    expect(completed.session.completedAt).not.toBeNull();
    expect(completed.session.countedCount).toBe(2);

    // Detail shows the BEFORE expected snapshot and variance after completion.
    expect(itemFor(completed, seeded.productA)).toMatchObject({
      expectedQty: 10,
      countedQty: 8,
      variance: -2,
      unitCostUsdCents: 250,
      varianceValueUsdCents: -500,
    });
    expect(itemFor(completed, seeded.productB)).toMatchObject({
      expectedQty: 4,
      countedQty: 4,
      variance: 0,
      varianceValueUsdCents: 0,
    });
    expect(itemFor(completed, seeded.productOther)).toMatchObject({
      expectedQty: 7,
      countedQty: null,
      variance: null,
      varianceValueUsdCents: null,
    });

    // Variances array includes every counted item (including zero variance).
    expect(completed.variances).toEqual([
      {
        productId: seeded.productA,
        sku: 'COF-1',
        nameEn: 'Coffee',
        nameAr: 'قهوة',
        expectedQty: 10,
        countedQty: 8,
        variance: -2,
        unitCostUsdCents: 250,
        varianceValueUsdCents: -500,
      },
      {
        productId: seeded.productB,
        sku: 'TEA-2',
        nameEn: 'Tea',
        nameAr: 'شاي',
        expectedQty: 4,
        countedQty: 4,
        variance: 0,
        unitCostUsdCents: 100,
        varianceValueUsdCents: 0,
      },
    ]);

    // Product stock: only the differing counted item is adjusted.
    const products = await db
      .prepare('SELECT id, on_hand FROM products ORDER BY id ASC')
      .bind()
      .all<{ id: number; on_hand: number }>();
    const onHand = new Map(products.results.map((row) => [row.id, row.on_hand]));
    expect(onHand.get(seeded.productA)).toBe(8);
    expect(onHand.get(seeded.productB)).toBe(4);
    expect(onHand.get(seeded.productOther)).toBe(7);
    expect(onHand.get(seeded.productInactive)).toBe(3);

    // One adjustment movement for Coffee only.
    const movements = await db
      .prepare(
        `SELECT product_id, qty_delta, type, reason, note, reference_type,
                reference_id, actor
           FROM inventory_movements ORDER BY id ASC`,
      )
      .bind()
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
    expect(movements.results).toEqual([
      {
        product_id: seeded.productA,
        qty_delta: -2,
        type: 'adjustment',
        reason: 'count_correction',
        note: 'جرد: جرد نهاية الشهر',
        reference_type: 'stocktake',
        reference_id: id,
        actor: 'tester',
      },
    ]);

    // Every item (including uncounted) got an expected snapshot.
    const snapshots = await db
      .prepare('SELECT product_id, expected_qty FROM stocktake_items WHERE session_id = ?')
      .bind(id)
      .all<{ product_id: number; expected_qty: number | null }>();
    const expectedById = new Map(snapshots.results.map((row) => [row.product_id, row.expected_qty]));
    expect(expectedById.get(seeded.productA)).toBe(10);
    expect(expectedById.get(seeded.productB)).toBe(4);
    expect(expectedById.get(seeded.productOther)).toBe(7);

    // Completed detail survives later stock changes (uses stored snapshot).
    await db.prepare('UPDATE products SET on_hand = 999 WHERE id = ?').bind(seeded.productA).run();
    const afterRes = await stocktakesApi.onRequestGet(
      ctx(db, getRequest(`http://127.0.0.1/api/stocktakes/${id}`)),
    );
    expect(afterRes.status).toBe(200);
    const after = await readJson<Detail>(afterRes);
    expect(itemFor(after, seeded.productA)).toMatchObject({
      expectedQty: 10,
      countedQty: 8,
      variance: -2,
    });

    // Completed session is closed to scan / patch / complete / cancel.
    const scanClosed = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/scan`, 'POST', { code: 'COF-1' }),
      ),
    );
    expect(scanClosed.status).toBe(409);
    expect(await errorCode(scanClosed)).toBe('STOCKTAKE_NOT_OPEN');

    const patchClosed = await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/items/${coffee.id}`, 'PATCH', {
          countedQty: 1,
        }),
      ),
    );
    expect(patchClosed.status).toBe(409);
    expect(await errorCode(patchClosed)).toBe('STOCKTAKE_NOT_OPEN');

    const completeAgain = await stocktakesApi.onRequestComplete(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${id}/complete`, 'POST', {
          clientRequestId: 'complete-2',
        }),
      ),
    );
    expect(completeAgain.status).toBe(409);
    expect(await errorCode(completeAgain)).toBe('STOCKTAKE_NOT_OPEN');

    // Audit rows are optional while the audit module is landing, but when
    // present they must record create/complete.
    const auditRows = await db
      .prepare('SELECT action FROM audit_log ORDER BY id ASC')
      .bind()
      .all<{ action: string }>();
    if (auditRows.results.length > 0) {
      const actions = auditRows.results.map((row) => row.action);
      expect(actions).toContain('stocktake.create');
      expect(actions).toContain('stocktake.complete');
    }
  });

  it('adjusts stock upward and to zero, and cancels sessions without touching stock', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const seeded = await seed(db);

    // Upward adjustment + zeroing in one completion.
    const up = await createSession(db, { clientRequestId: 'st-up', name: 'جرد زيادة' });
    const upId = up.detail.session.id;
    await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${upId}/items/${itemFor(up.detail, seeded.productA).id}`,
          'PATCH',
          { countedQty: 15 },
        ),
      ),
    );
    await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${upId}/items/${itemFor(up.detail, seeded.productOther).id}`,
          'PATCH',
          { countedQty: 0 },
        ),
      ),
    );

    const complete = await stocktakesApi.onRequestPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/stocktakes/${upId}/complete`, 'POST', {}),
      ),
    );
    expect(complete.status).toBe(200);
    const completed = await readJson<Detail>(complete);
    expect(completed.variances).toEqual([
      {
        productId: seeded.productA,
        sku: 'COF-1',
        nameEn: 'Coffee',
        nameAr: 'قهوة',
        expectedQty: 10,
        countedQty: 15,
        variance: 5,
        unitCostUsdCents: 250,
        varianceValueUsdCents: 1250,
      },
      {
        productId: seeded.productOther,
        sku: 'CHIP-3',
        nameEn: 'Chips',
        nameAr: 'رقائق',
        expectedQty: 7,
        countedQty: 0,
        variance: -7,
        unitCostUsdCents: 75,
        varianceValueUsdCents: -525,
      },
    ]);

    const products = await db
      .prepare('SELECT id, on_hand FROM products WHERE active = 1 ORDER BY id ASC')
      .bind()
      .all<{ id: number; on_hand: number }>();
    const onHand = new Map(products.results.map((row) => [row.id, row.on_hand]));
    expect(onHand.get(seeded.productA)).toBe(15);
    expect(onHand.get(seeded.productB)).toBe(4);
    expect(onHand.get(seeded.productOther)).toBe(0);

    const movements = await db
      .prepare(
        `SELECT product_id, qty_delta FROM inventory_movements
          WHERE reference_type = 'stocktake' AND reference_id = ? ORDER BY id ASC`,
      )
      .bind(upId)
      .all<{ product_id: number; qty_delta: number }>();
    expect(movements.results).toEqual([
      { product_id: seeded.productA, qty_delta: 5 },
      { product_id: seeded.productOther, qty_delta: -7 },
    ]);

    // Cancel: no stock change, no movements, session locked afterwards.
    const cancelSession = await createSession(db, {
      clientRequestId: 'st-cancel',
      name: 'جرد ملغى',
    });
    const cancelId = cancelSession.detail.session.id;
    await stocktakesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(
          `http://127.0.0.1/api/stocktakes/${cancelId}/items/${itemFor(cancelSession.detail, seeded.productA).id}`,
          'PATCH',
          { countedQty: 1 },
        ),
      ),
    );
    const cancelRes = await stocktakesApi.onRequestCancel(
      ctx(db, jsonRequest(`http://127.0.0.1/api/stocktakes/${cancelId}/cancel`, 'POST', {})),
    );
    expect(cancelRes.status).toBe(200);
    const cancelled = await readJson<Detail>(cancelRes);
    expect(cancelled.session.status).toBe('cancelled');
    // Cancelled sessions use live on_hand (no snapshot was taken).
    expect(itemFor(cancelled, seeded.productA).expectedQty).toBe(15);

    const coffeeAfterCancel = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(seeded.productA)
      .first<{ on_hand: number }>();
    expect(coffeeAfterCancel?.on_hand).toBe(15);

    const cancelAgain = await stocktakesApi.onRequestPost(
      ctx(db, jsonRequest(`http://127.0.0.1/api/stocktakes/${cancelId}/cancel`, 'POST', {})),
    );
    expect(cancelAgain.status).toBe(409);
    expect(await errorCode(cancelAgain)).toBe('STOCKTAKE_NOT_OPEN');

    const missingCancel = await stocktakesApi.onRequestCancel(
      ctx(db, jsonRequest('http://127.0.0.1/api/stocktakes/4242/cancel', 'POST', {})),
    );
    expect(missingCancel.status).toBe(404);
    expect(await errorCode(missingCancel)).toBe('STOCKTAKE_NOT_FOUND');

    const missingComplete = await stocktakesApi.onRequestComplete(
      ctx(db, jsonRequest('http://127.0.0.1/api/stocktakes/4242/complete', 'POST', {})),
    );
    expect(missingComplete.status).toBe(404);
    expect(await errorCode(missingComplete)).toBe('STOCKTAKE_NOT_FOUND');

    const auditRows = await db
      .prepare('SELECT action FROM audit_log ORDER BY id ASC')
      .bind()
      .all<{ action: string }>();
    if (auditRows.results.length > 0) {
      const actions = auditRows.results.map((row) => row.action);
      expect(actions).toContain('stocktake.create');
      expect(actions).toContain('stocktake.complete');
      expect(actions).toContain('stocktake.cancel');
    }
  });
});

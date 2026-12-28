// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as valuationApi from '../../server/api/inventoryValuation';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, insertRow, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, url: string) {
  return {
    request: new Request(url, { method: 'GET' }),
    env: { DB: db },
    data: { actor },
  };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

type LayerSource = 'purchase' | 'opening' | 'adjustment' | 'layer';

interface ValuationLayer {
  date: string;
  source: LayerSource;
  ref: string | null;
  qty: number;
  remainingQty: number;
  unitCostUsdCents: number;
  remainingValueUsdCents: number;
}

interface ValuationRow {
  productId: number;
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  categoryId: number | null;
  categoryNameAr: string | null;
  categoryNameEn: string | null;
  unit: string;
  baseUnit: string;
  onHandQty: number;
  unitCostUsdCents: number;
  totalValueUsdCents: number;
  layers: ValuationLayer[];
}

interface ValuationResponse {
  method: 'average' | 'moving_average' | 'fifo';
  categoryId: number | null;
  q: string;
  includeZero: boolean;
  rows: ValuationRow[];
  totals: { totalQty: number; totalValueUsdCents: number };
}

async function getValuation(
  db: DatabaseHandle,
  query = '',
): Promise<{ status: number; body: ValuationResponse }> {
  const response = await valuationApi.onRequestGet(
    ctx(db, `http://localhost/api/reports/inventory-valuation${query}`),
  );
  return { status: response.status, body: await readJson<ValuationResponse>(response) };
}

interface Seed {
  today: string;
  catRoot: number;
  catChild: number;
  catGrandchild: number;
  catOther: number;
  p1: number;
  p2: number;
  p3: number;
  p4: number;
  p6: number;
  p7: number;
  pInactive: number;
}

async function seedScenario(db: DatabaseHandle): Promise<Seed> {
  const today = businessDateInTz(new Date(), await storeTimezone(db));
  const d = (offset: number) => shiftDate(today, offset);

  const catRoot = await insertRow(db, 'categories', {
    name_en: 'Drinks',
    name_ar: 'مشروبات',
    active: 1,
    sort_order: 1,
  });
  const catChild = await insertRow(db, 'categories', {
    name_en: 'Hot drinks',
    name_ar: 'مشروبات ساخنة',
    active: 1,
    parent_id: catRoot,
    sort_order: 1,
  });
  const catGrandchild = await insertRow(db, 'categories', {
    name_en: 'Coffee',
    name_ar: 'قهوة',
    active: 1,
    parent_id: catChild,
    sort_order: 1,
  });
  const catOther = await insertRow(db, 'categories', {
    name_en: 'Cleaning',
    name_ar: 'تنظيف',
    active: 1,
    sort_order: 2,
  });

  const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier One' });

  /* P1: two purchases, then a sale that depletes the oldest layer. */
  const p1 = await insertRow(db, 'products', {
    sku: 'VAL-1',
    name_en: 'Coffee Beans',
    name_ar: 'حبوب قهوة',
    category_id: catGrandchild,
    cost_usd_cents: 500,
    on_hand: 7,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const purchaseA = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'P-A',
    received_at: `${d(-5)}T09:00:00Z`,
    total_cost_usd_cents: 4000,
    client_request_id: 'val-p-a',
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: purchaseA,
    product_id: p1,
    unit: 'piece',
    unit_factor: 1,
    qty: 10,
    base_qty: 10,
    unit_cost_usd_cents: 400,
    line_total_usd_cents: 4000,
  });
  await insertRow(db, 'inventory_movements', {
    product_id: p1,
    qty_delta: 10,
    type: 'purchase',
    reference_type: 'purchase',
    reference_id: purchaseA,
    created_at: `${d(-5)}T09:00:00Z`,
  });

  const purchaseB = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'P-B',
    received_at: `${d(-3)}T09:00:00Z`,
    total_cost_usd_cents: 6500,
    client_request_id: 'val-p-b',
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: purchaseB,
    product_id: p1,
    unit: 'piece',
    unit_factor: 1,
    qty: 10,
    base_qty: 10,
    unit_cost_usd_cents: 650,
    line_total_usd_cents: 6500,
  });
  await insertRow(db, 'inventory_movements', {
    product_id: p1,
    qty_delta: 10,
    type: 'purchase',
    reference_type: 'purchase',
    reference_id: purchaseB,
    created_at: `${d(-3)}T09:00:00Z`,
  });

  // Sale of 13 base units dated two days ago (falls back to local created_at date).
  await insertRow(db, 'inventory_movements', {
    product_id: p1,
    qty_delta: -13,
    type: 'sale',
    reference_type: null,
    reference_id: null,
    created_at: `${d(-2)}T12:00:00Z`,
  });

  /* P2: opening stock movement (opening layer at current cost). */
  const p2 = await insertRow(db, 'products', {
    sku: 'VAL-2',
    name_en: 'Green Tea',
    name_ar: 'شاي أخضر',
    category_id: catChild,
    cost_usd_cents: 300,
    on_hand: 5,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  await insertRow(db, 'inventory_movements', {
    product_id: p2,
    qty_delta: 5,
    type: 'adjustment',
    reason: 'count_correction',
    note: 'opening stock',
    created_at: `${d(-4)}T10:00:00Z`,
  });

  /* P3: on-hand with no movements at all (legacy fallback adjustment layer). */
  const p3 = await insertRow(db, 'products', {
    sku: 'VAL-3',
    name_en: 'Legacy Item',
    name_ar: 'صنف قديم',
    category_id: catGrandchild,
    cost_usd_cents: 100,
    on_hand: 4,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });

  /* P4: zero quantity active product. */
  const p4 = await insertRow(db, 'products', {
    sku: 'VAL-4',
    name_en: 'Zero Item',
    name_ar: 'بدون كمية',
    category_id: catOther,
    cost_usd_cents: 250,
    on_hand: 0,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });

  /* P6: purchase entered as a 3-piece pack (1000 cents / 3 base units → ceil
     334) + a later adjustment gain at current cost. */
  const p6 = await insertRow(db, 'products', {
    sku: 'VAL-6',
    name_en: 'Soap',
    name_ar: 'صابون',
    category_id: catOther,
    cost_usd_cents: 200,
    on_hand: 5,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const purchaseC = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'P-C',
    received_at: `${d(-6)}T09:00:00Z`,
    total_cost_usd_cents: 1000,
    client_request_id: 'val-p-c',
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: purchaseC,
    product_id: p6,
    unit: 'pack',
    unit_factor: 3,
    qty: 1,
    base_qty: 3,
    unit_cost_usd_cents: 1000,
    line_total_usd_cents: 1000,
  });
  await insertRow(db, 'inventory_movements', {
    product_id: p6,
    qty_delta: 3,
    type: 'purchase',
    reference_type: 'purchase',
    reference_id: purchaseC,
    created_at: `${d(-6)}T09:00:00Z`,
  });
  await insertRow(db, 'inventory_movements', {
    product_id: p6,
    qty_delta: 2,
    type: 'adjustment',
    reason: 'count_correction',
    note: 'stock gain',
    created_at: `${d(-1)}T09:00:00Z`,
  });

  /* P7: ledger layers (5) exceed on_hand (3) → oldest layers are trimmed. */
  const p7 = await insertRow(db, 'products', {
    sku: 'VAL-7',
    name_en: 'Mismatch Item',
    name_ar: 'فرق جرد',
    category_id: catOther,
    cost_usd_cents: 150,
    on_hand: 3,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const purchaseD = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'P-D',
    received_at: `${d(-7)}T09:00:00Z`,
    total_cost_usd_cents: 500,
    client_request_id: 'val-p-d',
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: purchaseD,
    product_id: p7,
    unit: 'piece',
    unit_factor: 1,
    qty: 5,
    base_qty: 5,
    unit_cost_usd_cents: 100,
    line_total_usd_cents: 500,
  });
  await insertRow(db, 'inventory_movements', {
    product_id: p7,
    qty_delta: 5,
    type: 'purchase',
    reference_type: 'purchase',
    reference_id: purchaseD,
    created_at: `${d(-7)}T09:00:00Z`,
  });

  /* Archived product: never valued. */
  const pInactive = await insertRow(db, 'products', {
    sku: 'VAL-OLD',
    name_en: 'Archived',
    name_ar: 'مؤرشف',
    category_id: catGrandchild,
    cost_usd_cents: 50,
    on_hand: 9,
    unit: 'piece',
    base_unit: 'piece',
    active: 0,
  });

  return {
    today,
    catRoot,
    catChild,
    catGrandchild,
    catOther,
    p1,
    p2,
    p3,
    p4,
    p6,
    p7,
    pInactive,
  };
}

describe('inventory valuation report', () => {
  it('values stock using current product cost', async () => {
    const dbHandle = await createMigratedDb();
    open.push(dbHandle);
    const { db } = dbHandle;
    const seed = await seedScenario(db);

    const { status, body } = await getValuation(db);
    expect(status).toBe(200);
    expect(body.method).toBe('average');
    expect(body.categoryId).toBeNull();
    expect(body.q).toBe('');
    expect(body.includeZero).toBe(false);

    // Active non-zero products only, ordered by category (sort order, id)
    // then SKU: Hot drinks → Coffee → Cleaning.
    expect(body.rows.map((r) => r.sku)).toEqual([
      'VAL-2',
      'VAL-1',
      'VAL-3',
      'VAL-6',
      'VAL-7',
    ]);
    const bySku = new Map(body.rows.map((row) => [row.sku, row]));

    const p1 = bySku.get('VAL-1')!;
    expect(p1).toMatchObject({
      productId: seed.p1,
      nameEn: 'Coffee Beans',
      nameAr: 'حبوب قهوة',
      categoryId: seed.catGrandchild,
      categoryNameEn: 'Coffee',
      categoryNameAr: 'قهوة',
      onHandQty: 7,
      unitCostUsdCents: 500,
      totalValueUsdCents: 3500,
      layers: [],
    });
    expect(bySku.get('VAL-2')).toMatchObject({
      productId: seed.p2,
      onHandQty: 5,
      unitCostUsdCents: 300,
      totalValueUsdCents: 1500,
      layers: [],
    });
    expect(bySku.get('VAL-3')).toMatchObject({
      productId: seed.p3,
      onHandQty: 4,
      unitCostUsdCents: 100,
      totalValueUsdCents: 400,
    });
    expect(bySku.get('VAL-6')).toMatchObject({
      productId: seed.p6,
      onHandQty: 5,
      unitCostUsdCents: 200,
      totalValueUsdCents: 1000,
    });
    expect(bySku.get('VAL-7')).toMatchObject({
      productId: seed.p7,
      onHandQty: 3,
      unitCostUsdCents: 150,
      totalValueUsdCents: 450,
    });

    // Zero product and archived product are hidden.
    expect(body.rows.some((r) => r.productId === seed.p4)).toBe(false);
    expect(body.rows.some((r) => r.productId === seed.pInactive)).toBe(false);

    expect(body.totals).toEqual({ totalQty: 24, totalValueUsdCents: 6850 });
  });

  it('builds and depletes FIFO purchase layers chronologically', async () => {
    const dbHandle = await createMigratedDb();
    open.push(dbHandle);
    const { db } = dbHandle;
    const seed = await seedScenario(db);

    const { status, body } = await getValuation(db, '?method=fifo');
    expect(status).toBe(200);
    expect(body.method).toBe('fifo');
    expect(body.rows.map((r) => r.sku)).toEqual([
      'VAL-2',
      'VAL-1',
      'VAL-3',
      'VAL-6',
      'VAL-7',
    ]);
    const bySku = new Map(body.rows.map((row) => [row.sku, row]));

    // P1: 10 @ 400 + 10 @ 650 − 13 sold → 7 remaining from the second purchase.
    const p1 = bySku.get('VAL-1')!;
    expect(p1.totalValueUsdCents).toBe(4550);
    expect(p1.unitCostUsdCents).toBe(650);
    expect(p1.layers).toEqual([
      {
        date: shiftDate(seed.today, -3),
        source: 'purchase',
        ref: 'P-B',
        qty: 10,
        remainingQty: 7,
        unitCostUsdCents: 650,
        remainingValueUsdCents: 4550,
      },
    ]);

    // P2: opening stock layer at current cost.
    const p2 = bySku.get('VAL-2')!;
    expect(p2.totalValueUsdCents).toBe(1500);
    expect(p2.unitCostUsdCents).toBe(300);
    expect(p2.layers).toEqual([
      {
        date: shiftDate(seed.today, -4),
        source: 'opening',
        ref: 'opening stock',
        qty: 5,
        remainingQty: 5,
        unitCostUsdCents: 300,
        remainingValueUsdCents: 1500,
      },
    ]);

    // P3: no movements → reconciliation adjustment layer at current cost.
    const p3 = bySku.get('VAL-3')!;
    expect(p3.totalValueUsdCents).toBe(400);
    expect(p3.unitCostUsdCents).toBe(100);
    expect(p3.layers).toHaveLength(1);
    expect(p3.layers[0]).toMatchObject({
      date: seed.today,
      source: 'adjustment',
      ref: 'stock adjustment',
      qty: 4,
      remainingQty: 4,
      unitCostUsdCents: 100,
      remainingValueUsdCents: 400,
    });

    // P6: purchase cost uses ceil(1000 / 3) = 334; later adjustment gain uses
    // the product's current cost (200).
    const p6 = bySku.get('VAL-6')!;
    expect(p6.layers).toEqual([
      {
        date: shiftDate(seed.today, -6),
        source: 'purchase',
        ref: 'P-C',
        qty: 3,
        remainingQty: 3,
        unitCostUsdCents: 334,
        remainingValueUsdCents: 1002,
      },
      {
        date: shiftDate(seed.today, -1),
        source: 'adjustment',
        ref: 'stock gain',
        qty: 2,
        remainingQty: 2,
        unitCostUsdCents: 200,
        remainingValueUsdCents: 400,
      },
    ]);
    expect(p6.totalValueUsdCents).toBe(1402);
    expect(p6.unitCostUsdCents).toBe(280); // round(1402 / 5)

    // P7: layers (5) trimmed to on_hand (3).
    const p7 = bySku.get('VAL-7')!;
    expect(p7.layers).toEqual([
      {
        date: shiftDate(seed.today, -7),
        source: 'purchase',
        ref: 'P-D',
        qty: 5,
        remainingQty: 3,
        unitCostUsdCents: 100,
        remainingValueUsdCents: 300,
      },
    ]);
    expect(p7.totalValueUsdCents).toBe(300);
    expect(p7.unitCostUsdCents).toBe(100);

    // Remaining layer quantities always sum to on-hand.
    for (const row of body.rows) {
      const layerQty = row.layers.reduce((sum, layer) => sum + layer.remainingQty, 0);
      expect(layerQty).toBe(row.onHandQty);
      const layerValue = row.layers.reduce(
        (sum, layer) => sum + layer.remainingValueUsdCents,
        0,
      );
      expect(layerValue).toBe(row.totalValueUsdCents);
    }

    expect(body.totals).toEqual({ totalQty: 24, totalValueUsdCents: 8152 });
  });

  it('filters by category subtree, search text and includeZero', async () => {
    const dbHandle = await createMigratedDb();
    open.push(dbHandle);
    const { db } = dbHandle;
    const seed = await seedScenario(db);

    const root = await getValuation(db, `?categoryId=${seed.catRoot}`);
    expect(root.body.categoryId).toBe(seed.catRoot);
    expect(root.body.rows.map((r) => r.sku)).toEqual(['VAL-2', 'VAL-1', 'VAL-3']);
    expect(root.body.totals).toEqual({ totalQty: 16, totalValueUsdCents: 5400 });

    const child = await getValuation(db, `?method=fifo&categoryId=${seed.catChild}`);
    expect(child.body.rows.map((r) => r.sku)).toEqual(['VAL-2', 'VAL-1', 'VAL-3']);
    expect(child.body.totals).toEqual({ totalQty: 16, totalValueUsdCents: 6450 });

    const other = await getValuation(db, `?categoryId=${seed.catOther}&includeZero=1`);
    expect(other.body.includeZero).toBe(true);
    expect(other.body.rows.map((r) => r.sku)).toEqual(['VAL-4', 'VAL-6', 'VAL-7']);
    const zeroRow = other.body.rows.find((r) => r.productId === seed.p4)!;
    expect(zeroRow).toMatchObject({ onHandQty: 0, totalValueUsdCents: 0, layers: [] });
    expect(other.body.totals).toEqual({ totalQty: 8, totalValueUsdCents: 1450 });

    const zeroFifo = await getValuation(db, '?method=fifo&includeZero=1');
    expect(zeroFifo.body.rows.find((r) => r.productId === seed.p4)?.layers).toEqual([]);

    const byName = await getValuation(db, '?q=soap');
    expect(byName.body.q).toBe('soap');
    expect(byName.body.rows.map((r) => r.sku)).toEqual(['VAL-6']);

    const byArabicName = await getValuation(db, `?q=${encodeURIComponent('شاي')}`);
    expect(byArabicName.body.rows.map((r) => r.sku)).toEqual(['VAL-2']);

    const bySku = await getValuation(db, '?q=val-7');
    expect(bySku.body.rows.map((r) => r.sku)).toEqual(['VAL-7']);
    expect(bySku.body.totals).toEqual({ totalQty: 3, totalValueUsdCents: 450 });

    const noMatch = await getValuation(db, '?q=does-not-exist');
    expect(noMatch.body.rows).toEqual([]);
    expect(noMatch.body.totals).toEqual({ totalQty: 0, totalValueUsdCents: 0 });
  });

  it('rejects an invalid method or categoryId', async () => {
    const dbHandle = await createMigratedDb();
    open.push(dbHandle);
    const { db } = dbHandle;

    const badMethod = await valuationApi.onRequestGet(
      ctx(db, 'http://localhost/api/reports/inventory-valuation?method=weighted'),
    );
    expect(badMethod.status).toBe(422);
    const badMethodBody = await readJson<{ error: { code: string; details: { field: string } } }>(
      badMethod,
    );
    expect(badMethodBody.error.code).toBe('VALIDATION_ERROR');
    expect(badMethodBody.error.details.field).toBe('method');

    const badCategory = await valuationApi.onRequestGet(
      ctx(db, 'http://localhost/api/reports/inventory-valuation?categoryId=abc'),
    );
    expect(badCategory.status).toBe(422);

    const zeroCategory = await valuationApi.onRequestGet(
      ctx(db, 'http://localhost/api/reports/inventory-valuation?categoryId=0'),
    );
    expect(zeroCategory.status).toBe(422);

    const upper = await valuationApi.onRequestGet(
      ctx(db, 'http://localhost/api/reports/inventory-valuation?method=FIFO'),
    );
    expect(upper.status).toBe(200);
    expect((await readJson<ValuationResponse>(upper)).method).toBe('fifo');
  });

  it('handles purchase outflows and multiple purchases for one product', async () => {
    const dbHandle = await createMigratedDb();
    open.push(dbHandle);
    const { db } = dbHandle;
    const today = businessDateInTz(new Date(), await storeTimezone(db));
    const d = (offset: number) => shiftDate(today, offset);
    const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier Two' });

    // Two purchase layers (5 @ 100, 5 @ 200), a purchase return outflow of 6
    // (depleting the first layer and 1 of the second), on_hand = 4.
    const productId = await insertRow(db, 'products', {
      sku: 'VAL-MULTI',
      name_en: 'Multi Layer',
      name_ar: 'طبقات',
      cost_usd_cents: 999,
      on_hand: 4,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });
    const purchase1 = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      invoice_ref: 'M-1',
      received_at: `${d(-10)}T09:00:00Z`,
      total_cost_usd_cents: 500,
      client_request_id: 'val-m-1',
    });
    await insertRow(db, 'purchase_items', {
      purchase_id: purchase1,
      product_id: productId,
      qty: 5,
      base_qty: 5,
      unit_cost_usd_cents: 100,
      line_total_usd_cents: 500,
    });
    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: 5,
      type: 'purchase',
      reference_type: 'purchase',
      reference_id: purchase1,
      created_at: `${d(-10)}T09:00:00Z`,
    });

    const purchase2 = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      invoice_ref: 'M-2',
      received_at: `${d(-8)}T09:00:00Z`,
      total_cost_usd_cents: 1000,
      client_request_id: 'val-m-2',
    });
    await insertRow(db, 'purchase_items', {
      purchase_id: purchase2,
      product_id: productId,
      qty: 5,
      base_qty: 5,
      unit_cost_usd_cents: 200,
      line_total_usd_cents: 1000,
    });
    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: 5,
      type: 'purchase',
      reference_type: 'purchase',
      reference_id: purchase2,
      created_at: `${d(-8)}T09:00:00Z`,
    });

    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: -6,
      type: 'sale',
      reference_type: null,
      reference_id: null,
      created_at: `${d(-4)}T09:00:00Z`,
    });

    const { status, body } = await getValuation(db, '?method=fifo');
    expect(status).toBe(200);
    const row = body.rows.find((r) => r.productId === productId)!;
    expect(row.onHandQty).toBe(4);
    expect(row.layers).toEqual([
      {
        date: d(-8),
        source: 'purchase',
        ref: 'M-2',
        qty: 5,
        remainingQty: 4,
        unitCostUsdCents: 200,
        remainingValueUsdCents: 800,
      },
    ]);
    expect(row.totalValueUsdCents).toBe(800);
    expect(row.unitCostUsdCents).toBe(200);

    const avg = await getValuation(db, '?method=average');
    const avgRow = avg.body.rows.find((r) => r.productId === productId)!;
    expect(avgRow.unitCostUsdCents).toBe(999);
    expect(avgRow.totalValueUsdCents).toBe(4 * 999);

    // True moving weighted average: 5 @ 100 + 5 @ 200 = 10 @ 150 -> sell 6 -> 4 @ 150 = 600.
    const moving = await getValuation(db, '?method=moving_average');
    expect(moving.status).toBe(200);
    expect(moving.body.method).toBe('moving_average');
    const movingRow = moving.body.rows.find((r) => r.productId === productId)!;
    expect(movingRow.unitCostUsdCents).toBe(150);
    expect(movingRow.totalValueUsdCents).toBe(600);
  });

  it('computes perpetual moving weighted average across purchases and outflows', async () => {
    const dbHandle = await createMigratedDb();
    open.push(dbHandle);
    const { db } = dbHandle;
    await seedScenario(db);

    const { status, body } = await getValuation(db, '?method=moving_average');
    expect(status).toBe(200);
    expect(body.method).toBe('moving_average');

    const bySku = new Map(body.rows.map((row) => [row.sku, row]));
    // VAL-1: 10 @ 400 + 10 @ 650 = 20 @ 525 -> -13 -> 7 @ 525 = 3675
    expect(bySku.get('VAL-1')).toMatchObject({
      onHandQty: 7,
      unitCostUsdCents: 525,
      totalValueUsdCents: 3675,
    });
    // VAL-7: 5 @ 100 trimmed to on_hand 3 -> 3 @ 100 = 300
    expect(bySku.get('VAL-7')).toMatchObject({
      onHandQty: 3,
      unitCostUsdCents: 100,
      totalValueUsdCents: 300,
    });
  });
});

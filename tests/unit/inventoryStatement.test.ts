// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as inventoryStatementApi from '../../server/api/inventoryStatement';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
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

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

interface SummaryRow {
  productId: number;
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  categoryId: number | null;
  categoryNameAr: string | null;
  categoryNameEn: string | null;
  unit: string;
  baseUnit: string;
  openingQty: number;
  inQty: number;
  outQty: number;
  closingQty: number;
  costUsdCents: number;
  openingValueUsdCents: number;
  closingValueUsdCents: number;
}

interface SummaryReport {
  from: string;
  to: string;
  rows: SummaryRow[];
  totals: {
    openingQty: number;
    inQty: number;
    outQty: number;
    closingQty: number;
    openingValueUsdCents: number;
    closingValueUsdCents: number;
  };
}

interface MovementRow {
  id: number;
  date: string;
  createdAt: string;
  rawType: string;
  kind: string;
  reason: string | null;
  qtyDelta: number;
  direction: 'in' | 'out';
  runningQty: number;
  referenceType: string | null;
  referenceId: number | null;
  refNo: string | null;
  description: string | null;
  partyName: string | null;
  note: string | null;
  actor: string | null;
  unitCostUsdCents: number | null;
  valueUsdCents: number | null;
}

interface MovementsReport {
  from: string;
  to: string;
  product: {
    productId: number;
    sku: string;
    nameAr: string | null;
    nameEn: string | null;
    categoryId: number | null;
    categoryNameAr: string | null;
    categoryNameEn: string | null;
    unit: string;
    baseUnit: string;
    costUsdCents: number;
  };
  openingQty: number;
  rows: MovementRow[];
  totals: { inQty: number; outQty: number; closingQty: number };
}

async function seedScenario(db: DatabaseHandle) {
  const today = businessDateInTz(new Date(), await storeTimezone(db));
  const from = shiftDate(today, -9);
  const to = shiftDate(today, -1);
  const beforeFrom = shiftDate(from, -10);
  const afterTo = today;

  const catRoot = await insertRow(db, 'categories', {
    name_en: 'Drinks',
    name_ar: 'مشروبات',
    active: 1,
  });
  const catChild = await insertRow(db, 'categories', {
    name_en: 'Hot drinks',
    name_ar: 'مشروبات ساخنة',
    active: 1,
    parent_id: catRoot,
  });
  const catGrandchild = await insertRow(db, 'categories', {
    name_en: 'Tea',
    name_ar: 'شاي',
    active: 1,
    parent_id: catChild,
  });
  const catOther = await insertRow(db, 'categories', {
    name_en: 'Cleaning',
    name_ar: 'تنظيف',
    active: 1,
  });

  const productP1 = await insertRow(db, 'products', {
    sku: 'INV-1',
    name_en: 'Tea Pack',
    name_ar: 'عبوة شاي',
    category_id: catGrandchild,
    cost_usd_cents: 500,
    on_hand: 100,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const productP2 = await insertRow(db, 'products', {
    sku: 'INV-2',
    name_en: 'Soap',
    name_ar: 'صابون',
    category_id: catOther,
    cost_usd_cents: 200,
    on_hand: 10,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const productP3 = await insertRow(db, 'products', {
    sku: 'INV-3',
    name_en: 'Zero Product',
    name_ar: 'بدون حركة',
    category_id: catOther,
    cost_usd_cents: 100,
    on_hand: 0,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const productP4 = await insertRow(db, 'products', {
    sku: 'INV-4',
    name_en: 'Inactive Product',
    name_ar: 'غير نشط',
    category_id: catGrandchild,
    cost_usd_cents: 300,
    on_hand: 5,
    unit: 'piece',
    base_unit: 'piece',
    active: 0,
  });

  const shiftId = await insertRow(db, 'shifts', {
    business_date: today,
    status: 'closed',
    opened_at: `${today}T08:00:00Z`,
  });
  const supplierId = await insertRow(db, 'suppliers', { name: 'Supplier One' });

  const addMovement = (
    productId: number,
    qtyDelta: number,
    type: 'sale' | 'refund' | 'purchase' | 'adjustment',
    opts: {
      reason?: string | null;
      note?: string | null;
      referenceType?: string | null;
      referenceId?: number | null;
      createdAt: string;
      actor?: string | null;
    },
  ) =>
    insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: qtyDelta,
      type,
      reason: opts.reason ?? null,
      note: opts.note ?? null,
      reference_type: opts.referenceType ?? null,
      reference_id: opts.referenceId ?? null,
      actor: opts.actor ?? 'tester',
      created_at: opts.createdAt,
    });

  // Opening purchase (business date before `from`, but created much later).
  const openingPurchaseId = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'INV-OPEN',
    received_at: `${beforeFrom}T09:00:00Z`,
    total_cost_usd_cents: 10000,
    client_request_id: 'inv-open-purchase',
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: openingPurchaseId,
    product_id: productP1,
    unit: 'piece',
    unit_factor: 1,
    qty: 20,
    base_qty: 20,
    unit_cost_usd_cents: 500,
    line_total_usd_cents: 10000,
    landed_cost_usd_cents: 0,
  });
  await addMovement(productP1, 20, 'purchase', {
    referenceType: 'purchase',
    referenceId: openingPurchaseId,
    createdAt: `${afterTo}T20:00:00Z`,
  });

  // Sale 1 at `from` (boundary inclusive), with a line cost of 450.
  const sale1Id = await insertRow(db, 'sales', {
    receipt_no: 'BH-INV-1',
    shift_id: shiftId,
    business_date: from,
    status: 'completed',
    subtotal_usd_cents: 1350,
    discount_usd_cents: 0,
    net_usd_cents: 1350,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: 1350,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: 1350,
    receipt_snapshot: '{}',
    client_request_id: 'inv-sale-1',
    customer_id: null,
    customer_name: 'Customer X',
  });
  const sale1ItemId = await insertRow(db, 'sale_items', {
    sale_id: sale1Id,
    product_id: productP1,
    sku: 'INV-1',
    name_en: 'Tea Pack',
    name_ar: 'عبوة شاي',
    unit: 'piece',
    unit_factor: 1,
    qty: 3,
    base_qty: 3,
    unit_price_usd_cents: 450,
    unit_cost_usd_cents: 450,
    gross_line_total_usd_cents: 1350,
    allocated_discount_usd_cents: 0,
    net_line_total_usd_cents: 1350,
    profit_usd_cents: 0,
  });
  await addMovement(productP1, -3, 'sale', {
    referenceType: 'sale',
    referenceId: sale1Id,
    createdAt: `${afterTo}T21:00:00Z`,
  });

  // Refund on from+1 (movement created long before the business date to
  // prove the linked refund business_date wins).
  const refundId = await insertRow(db, 'refunds', {
    sale_id: sale1Id,
    shift_id: shiftId,
    business_date: shiftDate(from, 1),
    subtotal_usd_cents: 450,
    discount_usd_cents: 0,
    net_usd_cents: 450,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: 450,
    discount_payment_minor: 0,
    total_due_minor: 450,
    receipt_snapshot: '{}',
    client_request_id: 'inv-refund-1',
    reason: 'defective',
  });
  await insertRow(db, 'refund_items', {
    refund_id: refundId,
    sale_item_id: sale1ItemId,
    product_id: productP1,
    sku: 'INV-1',
    name_en: 'Tea Pack',
    name_ar: 'عبوة شاي',
    qty: 1,
    unit_price_usd_cents: 450,
    unit_cost_usd_cents: 450,
    refund_usd_cents: 450,
    refund_payment_minor: 450,
    cost_usd_cents: 450,
    restock: 1,
  });
  await addMovement(productP1, 1, 'refund', {
    referenceType: 'refund',
    referenceId: refundId,
    createdAt: `${beforeFrom}T01:00:00Z`,
  });

  // Purchase on from+2 with base unit cost 520.
  const purchaseId = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'INV-P-1',
    received_at: `${shiftDate(from, 2)}T11:30:00Z`,
    total_cost_usd_cents: 2600,
    client_request_id: 'inv-purchase-1',
  });
  const purchaseItemId = await insertRow(db, 'purchase_items', {
    purchase_id: purchaseId,
    product_id: productP1,
    unit: 'piece',
    unit_factor: 1,
    qty: 5,
    base_qty: 5,
    unit_cost_usd_cents: 520,
    line_total_usd_cents: 2600,
    landed_cost_usd_cents: 0,
  });
  await addMovement(productP1, 5, 'purchase', {
    referenceType: 'purchase',
    referenceId: purchaseId,
    createdAt: `${shiftDate(from, 2)}T12:00:00Z`,
  });

  // Stocktake adjustment on from+3 (created_at fallback).
  const stocktakeId = await insertRow(db, 'stocktake_sessions', {
    name: 'جرد نهاية الشهر',
    status: 'completed',
    created_at: `${shiftDate(from, 3)}T15:00:00Z`,
  });
  await addMovement(productP1, -1, 'adjustment', {
    reason: 'count_correction',
    note: 'جرد: جرد نهاية الشهر',
    referenceType: 'stocktake',
    referenceId: stocktakeId,
    createdAt: `${shiftDate(from, 3)}T15:05:00Z`,
  });

  // Damage adjustment on from+4.
  await addMovement(productP1, -2, 'adjustment', {
    reason: 'damage',
    note: 'كسر',
    referenceType: 'product',
    referenceId: productP1,
    createdAt: `${shiftDate(from, 4)}T10:00:00Z`,
  });

  // Purchase return on from+5 (adjustment type, reference purchase_return).
  const purchaseReturnId = await insertRow(db, 'purchase_returns', {
    return_no: 'PR-TEST-1',
    purchase_id: purchaseId,
    supplier_id: supplierId,
    business_date: shiftDate(from, 5),
    total_usd_cents: 1040,
    client_request_id: 'inv-return-1',
  });
  await insertRow(db, 'purchase_return_items', {
    return_id: purchaseReturnId,
    purchase_item_id: purchaseItemId,
    product_id: productP1,
    sku: 'INV-1',
    name_en: 'Tea Pack',
    name_ar: 'عبوة شاي',
    unit: 'piece',
    unit_factor: 1,
    qty: 2,
    base_qty: 2,
    unit_cost_usd_cents: 520,
    line_total_usd_cents: 1040,
  });
  await addMovement(productP1, -2, 'adjustment', {
    reason: 'return_to_supplier',
    note: 'مرتجع مشتريات PR-TEST-1',
    referenceType: 'purchase_return',
    referenceId: purchaseReturnId,
    createdAt: `${shiftDate(from, 5)}T09:00:00Z`,
  });

  // Sale 2 on from+6 with no customer name and line cost 480.
  const sale2Id = await insertRow(db, 'sales', {
    receipt_no: 'BH-INV-2',
    shift_id: shiftId,
    business_date: shiftDate(from, 6),
    status: 'completed',
    subtotal_usd_cents: 960,
    discount_usd_cents: 0,
    net_usd_cents: 960,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: 960,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: 960,
    receipt_snapshot: '{}',
    client_request_id: 'inv-sale-2',
    customer_name: null,
  });
  await insertRow(db, 'sale_items', {
    sale_id: sale2Id,
    product_id: productP1,
    sku: 'INV-1',
    name_en: 'Tea Pack',
    name_ar: 'عبوة شاي',
    unit: 'piece',
    unit_factor: 1,
    qty: 2,
    base_qty: 2,
    unit_price_usd_cents: 480,
    unit_cost_usd_cents: 480,
    gross_line_total_usd_cents: 960,
    allocated_discount_usd_cents: 0,
    net_line_total_usd_cents: 960,
    profit_usd_cents: 0,
  });
  await addMovement(productP1, -2, 'sale', {
    referenceType: 'sale',
    referenceId: sale2Id,
    createdAt: `${shiftDate(from, 6)}T12:00:00Z`,
  });

  // Sale after `to` is excluded from closing and movement rows.
  const saleAfterId = await insertRow(db, 'sales', {
    receipt_no: 'BH-INV-AFTER',
    shift_id: shiftId,
    business_date: afterTo,
    status: 'completed',
    subtotal_usd_cents: 500,
    discount_usd_cents: 0,
    net_usd_cents: 500,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: 500,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: 500,
    receipt_snapshot: '{}',
    client_request_id: 'inv-sale-after',
  });
  await addMovement(productP1, -1, 'sale', {
    referenceType: 'sale',
    referenceId: saleAfterId,
    createdAt: `${afterTo}T23:00:00Z`,
  });

  // P2 only has a movement after `to` → all zeros for the period.
  const afterPurchaseId = await insertRow(db, 'purchases', {
    supplier_id: supplierId,
    invoice_ref: 'INV-AFTER',
    received_at: `${afterTo}T08:00:00Z`,
    total_cost_usd_cents: 2000,
    client_request_id: 'inv-after-purchase',
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: afterPurchaseId,
    product_id: productP2,
    unit: 'piece',
    unit_factor: 1,
    qty: 10,
    base_qty: 10,
    unit_cost_usd_cents: 200,
    line_total_usd_cents: 2000,
    landed_cost_usd_cents: 0,
  });
  await addMovement(productP2, 10, 'purchase', {
    referenceType: 'purchase',
    referenceId: afterPurchaseId,
    createdAt: `${afterTo}T08:05:00Z`,
  });

  // Inactive product has a period movement but must be excluded.
  await addMovement(productP4, -1, 'adjustment', {
    reason: 'damage',
    note: 'متلف',
    createdAt: `${shiftDate(from, 1)}T10:00:00Z`,
  });

  return {
    today,
    from,
    to,
    beforeFrom,
    afterTo,
    catRoot,
    catChild,
    catGrandchild,
    catOther,
    productP1,
    productP2,
    productP3,
    productP4,
    sale1Id,
    sale2Id,
    purchaseId,
    refundId,
    purchaseReturnId,
    stocktakeId,
  };
}

async function summary(db: DatabaseHandle, query: string): Promise<Response> {
  return inventoryStatementApi.onRequestSummary(
    ctx(db, new Request(`http://127.0.0.1/api/reports/inventory-statement${query}`)),
  );
}

async function movements(db: DatabaseHandle, query: string): Promise<Response> {
  return inventoryStatementApi.onRequestMovements(
    ctx(
      db,
      new Request(`http://127.0.0.1/api/reports/inventory-statement/movements${query}`),
    ),
  );
}

describe('inventory statement summary', () => {
  it('computes opening, in, out, closing and values; filters by subtree, search and includeZero', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const s = await seedScenario(db);

    const res = await summary(db, `?from=${s.from}&to=${s.to}`);
    expect(res.status).toBe(200);
    const report = await readJson<SummaryReport>(res);
    expect(report.from).toBe(s.from);
    expect(report.to).toBe(s.to);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toEqual({
      productId: s.productP1,
      sku: 'INV-1',
      nameAr: 'عبوة شاي',
      nameEn: 'Tea Pack',
      categoryId: s.catGrandchild,
      categoryNameAr: 'شاي',
      categoryNameEn: 'Tea',
      unit: 'piece',
      baseUnit: 'piece',
      openingQty: 20,
      inQty: 6,
      outQty: 10,
      closingQty: 16,
      costUsdCents: 500,
      openingValueUsdCents: 10000,
      closingValueUsdCents: 8000,
    });
    expect(report.totals).toEqual({
      openingQty: 20,
      inQty: 6,
      outQty: 10,
      closingQty: 16,
      openingValueUsdCents: 10000,
      closingValueUsdCents: 8000,
    });

    // Parent category filter includes the whole descendant subtree.
    for (const categoryId of [s.catRoot, s.catChild, s.catGrandchild]) {
      const subtree = await readJson<SummaryReport>(
        await summary(db, `?from=${s.from}&to=${s.to}&categoryId=${categoryId}`),
      );
      expect(subtree.rows.map((row) => row.productId)).toEqual([s.productP1]);
    }

    // Other category hides the zero rows by default, shows them with includeZero=1.
    const otherDefault = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.to}&categoryId=${s.catOther}`),
    );
    expect(otherDefault.rows).toEqual([]);
    const otherZero = await readJson<SummaryReport>(
      await summary(
        db,
        `?from=${s.from}&to=${s.to}&categoryId=${s.catOther}&includeZero=1`,
      ),
    );
    expect(otherZero.rows.map((row) => row.productId).sort()).toEqual(
      [s.productP2, s.productP3].sort(),
    );
    for (const row of otherZero.rows) {
      expect(row).toMatchObject({
        openingQty: 0,
        inQty: 0,
        outQty: 0,
        closingQty: 0,
        openingValueUsdCents: 0,
        closingValueUsdCents: 0,
      });
    }

    // includeZero=1 without category shows P1 + P2 + P3 (inactive P4 excluded).
    const allZero = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.to}&includeZero=1`),
    );
    expect(allZero.rows.map((row) => row.productId).sort()).toEqual(
      [s.productP1, s.productP2, s.productP3].sort(),
    );

    // Search filters by SKU / Arabic / English name.
    const byEn = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.to}&q=tea`),
    );
    expect(byEn.rows.map((row) => row.productId)).toEqual([s.productP1]);
    const byAr = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.to}&q=${encodeURIComponent('صابون')}&includeZero=1`),
    );
    expect(byAr.rows.map((row) => row.productId)).toEqual([s.productP2]);
    const bySku = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.to}&q=inv-3&includeZero=1`),
    );
    expect(bySku.rows.map((row) => row.productId)).toEqual([s.productP3]);
  });

  it('respects inclusive date boundaries at from and to', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const s = await seedScenario(db);

    // Single-day window at `from`: opening 20, only sale 1 out, closing 17.
    const single = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.from}`),
    );
    expect(single.rows).toHaveLength(1);
    expect(single.rows[0]).toMatchObject({
      openingQty: 20,
      inQty: 0,
      outQty: 3,
      closingQty: 17,
    });

    // Ending at from+2 includes sale1 (-3), refund (+1) and purchase (+5).
    const early = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${shiftDate(s.from, 2)}`),
    );
    expect(early.rows[0]).toMatchObject({
      openingQty: 20,
      inQty: 6,
      outQty: 3,
      closingQty: 23,
    });

    // Ending at `to` excludes the after-to sale.
    const full = await readJson<SummaryReport>(
      await summary(db, `?from=${s.from}&to=${s.to}`),
    );
    expect(full.rows[0]).toMatchObject({ closingQty: 16 });
  });

  it('validates date and filter params and defaults to the current month', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const today = businessDateInTz(new Date(), await storeTimezone(db));

    const defaults = await summary(db, '');
    expect(defaults.status).toBe(200);
    const report = await readJson<SummaryReport>(defaults);
    expect(report.from).toBe(`${today.slice(0, 7)}-01`);
    expect(report.to).toBe(today);

    expect((await summary(db, '?from=2026-13-40')).status).toBe(422);
    expect((await summary(db, '?from=2026-12-10&to=2026-12-01')).status).toBe(422);
    expect((await summary(db, '?categoryId=abc')).status).toBe(422);
    expect((await summary(db, '?categoryId=0')).status).toBe(422);
  });
});

describe('inventory statement movements', () => {
  it('resolves document references, running qty, costs and totals', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const s = await seedScenario(db);

    const res = await movements(db, `?productId=${s.productP1}&from=${s.from}&to=${s.to}`);
    expect(res.status).toBe(200);
    const report = await readJson<MovementsReport>(res);

    expect(report.from).toBe(s.from);
    expect(report.to).toBe(s.to);
    expect(report.product).toEqual({
      productId: s.productP1,
      sku: 'INV-1',
      nameAr: 'عبوة شاي',
      nameEn: 'Tea Pack',
      categoryId: s.catGrandchild,
      categoryNameAr: 'شاي',
      categoryNameEn: 'Tea',
      unit: 'piece',
      baseUnit: 'piece',
      costUsdCents: 500,
    });
    expect(report.openingQty).toBe(20);
    expect(report.rows).toHaveLength(7);
    expect(report.rows.map((row) => row.date)).toEqual([
      s.from,
      shiftDate(s.from, 1),
      shiftDate(s.from, 2),
      shiftDate(s.from, 3),
      shiftDate(s.from, 4),
      shiftDate(s.from, 5),
      shiftDate(s.from, 6),
    ]);

    const [sale1, refund, purchase, stocktake, damage, purchaseReturn, sale2] = report.rows;

    expect(sale1).toMatchObject({
      rawType: 'sale',
      kind: 'sale',
      qtyDelta: -3,
      direction: 'out',
      runningQty: 17,
      referenceType: 'sale',
      referenceId: s.sale1Id,
      refNo: 'BH-INV-1',
      description: 'فاتورة بيع BH-INV-1',
      partyName: 'Customer X',
      unitCostUsdCents: 450,
      valueUsdCents: 1350,
    });
    expect(sale1.createdAt).toBe(`${s.afterTo}T21:00:00Z`);

    expect(refund).toMatchObject({
      rawType: 'refund',
      kind: 'return',
      qtyDelta: 1,
      direction: 'in',
      runningQty: 18,
      referenceType: 'refund',
      referenceId: s.refundId,
      refNo: 'BH-INV-1',
      description: 'مرتجع بيع — BH-INV-1',
      partyName: 'Customer X',
      unitCostUsdCents: 450,
      valueUsdCents: 450,
    });

    expect(purchase).toMatchObject({
      rawType: 'purchase',
      kind: 'purchase',
      qtyDelta: 5,
      direction: 'in',
      runningQty: 23,
      referenceType: 'purchase',
      referenceId: s.purchaseId,
      refNo: 'INV-P-1',
      description: 'فاتورة شراء INV-P-1',
      partyName: 'Supplier One',
      unitCostUsdCents: 520,
      valueUsdCents: 2600,
    });

    expect(stocktake).toMatchObject({
      rawType: 'adjustment',
      kind: 'adjustment',
      reason: 'count_correction',
      qtyDelta: -1,
      direction: 'out',
      runningQty: 22,
      referenceType: 'stocktake',
      referenceId: s.stocktakeId,
      refNo: 'جرد نهاية الشهر',
      description: 'جرد: جرد نهاية الشهر',
      unitCostUsdCents: 500,
      valueUsdCents: 500,
    });

    expect(damage).toMatchObject({
      rawType: 'adjustment',
      kind: 'damage',
      reason: 'damage',
      qtyDelta: -2,
      direction: 'out',
      runningQty: 20,
      refNo: null,
      description: 'كسر',
      note: 'كسر',
      unitCostUsdCents: 500,
      valueUsdCents: 1000,
    });

    expect(purchaseReturn).toMatchObject({
      rawType: 'adjustment',
      kind: 'other',
      reason: 'return_to_supplier',
      qtyDelta: -2,
      direction: 'out',
      runningQty: 18,
      referenceType: 'purchase_return',
      referenceId: s.purchaseReturnId,
      refNo: 'PR-TEST-1',
      description: 'مرتجع مشتريات PR-TEST-1',
      partyName: 'Supplier One',
      unitCostUsdCents: 520,
      valueUsdCents: 1040,
    });

    expect(sale2).toMatchObject({
      rawType: 'sale',
      kind: 'sale',
      qtyDelta: -2,
      direction: 'out',
      runningQty: 16,
      referenceType: 'sale',
      referenceId: s.sale2Id,
      refNo: 'BH-INV-2',
      description: 'فاتورة بيع BH-INV-2',
      partyName: null,
      unitCostUsdCents: 480,
      valueUsdCents: 960,
    });

    expect(report.totals).toEqual({ inQty: 6, outQty: 10, closingQty: 16 });
  });

  it('computes opening qty from movements before from and handles empty products', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const s = await seedScenario(db);

    const window = await readJson<MovementsReport>(
      await movements(
        db,
        `?productId=${s.productP1}&from=${shiftDate(s.from, 3)}&to=${shiftDate(s.from, 4)}`,
      ),
    );
    expect(window.openingQty).toBe(23);
    expect(window.rows.map((row) => row.kind)).toEqual(['adjustment', 'damage']);
    expect(window.rows.map((row) => row.runningQty)).toEqual([22, 20]);
    expect(window.totals).toEqual({ inQty: 0, outQty: 3, closingQty: 20 });

    const empty = await readJson<MovementsReport>(
      await movements(db, `?productId=${s.productP3}&from=${s.from}&to=${s.to}`),
    );
    expect(empty.openingQty).toBe(0);
    expect(empty.rows).toEqual([]);
    expect(empty.totals).toEqual({ inQty: 0, outQty: 0, closingQty: 0 });
  });

  it('validates productId and date params', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const s = await seedScenario(db);

    expect((await movements(db, '?from=2026-12-01')).status).toBe(422);
    expect((await movements(db, '?productId=abc')).status).toBe(422);
    expect((await movements(db, `?productId=${s.productP1}&from=2026-13-01`)).status).toBe(422);
    expect(
      (await movements(db, `?productId=${s.productP1}&from=2026-12-10&to=2026-12-01`)).status,
    ).toBe(422);
    const missing = await movements(db, '?productId=99999');
    expect(missing.status).toBe(404);
    expect((await readJson<any>(missing)).error.code).toBe('PRODUCT_NOT_FOUND');
  });
});

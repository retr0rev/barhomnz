// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as reportsApi from '../../server/api/reports';
import { businessDateInTz } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, insertRow, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const TIMEZONE = 'Asia/Damascus';

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

/** `YYYY-MM-DD` shifted by whole UTC days (same calendar math as reports). */
function addDays(date: string, delta: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + delta);
  return base.toISOString().slice(0, 10);
}

function todayInStore(): string {
  return businessDateInTz(new Date(), TIMEZONE);
}

async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function reportRequest(db: DatabaseHandle, path: string): Promise<Response> {
  return reportsApi.onRequest({
    request: new Request(`http://127.0.0.1${path}`, { method: 'GET' }),
    env: { DB: db },
  });
}

interface ProductInput {
  sku: string;
  nameEn?: string | null;
  nameAr?: string | null;
  costUsdCents: number;
  onHand: number;
  active?: number;
  lowStockThreshold?: number | null;
  salePriceUsdCents?: number;
  createdAt?: string;
}

function insertProduct(db: DatabaseHandle, input: ProductInput): Promise<number> {
  return insertRow(db, 'products', {
    sku: input.sku,
    name_en: input.nameEn ?? input.sku,
    name_ar: input.nameAr ?? null,
    cost_usd_cents: input.costUsdCents,
    on_hand: input.onHand,
    active: input.active ?? 1,
    low_stock_threshold: input.lowStockThreshold ?? null,
    sale_price_usd_cents: input.salePriceUsdCents ?? 0,
    ...(input.createdAt !== undefined ? { created_at: input.createdAt } : {}),
  });
}

interface ShiftState {
  shiftId: number;
  saleSeq: number;
  refundSeq: number;
  purchaseSeq: number;
  poSeq: number;
}

async function createShift(db: DatabaseHandle, today: string): Promise<ShiftState> {
  const shiftId = await insertRow(db, 'shifts', {
    business_date: today,
    status: 'open',
    opened_at: `${today}T08:00:00Z`,
  });
  return { shiftId, saleSeq: 0, refundSeq: 0, purchaseSeq: 0, poSeq: 0 };
}

interface SaleLineInput {
  businessDate: string;
  productId: number;
  sku: string;
  qty: number;
  unitCostUsdCents?: number;
}

async function insertSaleLine(
  db: DatabaseHandle,
  state: ShiftState,
  input: SaleLineInput,
): Promise<{ saleId: number; saleItemId: number }> {
  state.saleSeq += 1;
  const seq = state.saleSeq;
  const unitPrice = 1000;
  const unitCost = input.unitCostUsdCents ?? 200;
  const gross = input.qty * unitPrice;
  const profit = gross - input.qty * unitCost;
  const saleId = await insertRow(db, 'sales', {
    receipt_no: `R-${seq}`,
    shift_id: state.shiftId,
    business_date: input.businessDate,
    subtotal_usd_cents: gross,
    discount_usd_cents: 0,
    net_usd_cents: gross,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: gross,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: gross,
    receipt_snapshot: JSON.stringify({ businessDate: input.businessDate }),
    client_request_id: `sale-key-${seq}`,
  });
  const saleItemId = await insertRow(db, 'sale_items', {
    sale_id: saleId,
    product_id: input.productId,
    sku: input.sku,
    name_en: input.sku,
    unit: 'piece',
    unit_factor: 1,
    qty: input.qty,
    base_qty: input.qty,
    unit_price_usd_cents: unitPrice,
    unit_cost_usd_cents: unitCost,
    gross_line_total_usd_cents: gross,
    allocated_discount_usd_cents: 0,
    net_line_total_usd_cents: gross,
    profit_usd_cents: profit,
  });
  return { saleId, saleItemId };
}

async function insertSaleItemRefund(
  db: DatabaseHandle,
  state: ShiftState,
  ref: { saleId: number; saleItemId: number },
  input: { businessDate: string; productId: number; sku: string; qty: number },
): Promise<void> {
  state.refundSeq += 1;
  const seq = state.refundSeq;
  const refundId = await insertRow(db, 'refunds', {
    sale_id: ref.saleId,
    shift_id: state.shiftId,
    business_date: input.businessDate,
    subtotal_usd_cents: 0,
    discount_usd_cents: 0,
    net_usd_cents: 0,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: 0,
    discount_payment_minor: 0,
    total_due_minor: 0,
    receipt_snapshot: JSON.stringify({ businessDate: input.businessDate }),
    client_request_id: `refund-key-${seq}`,
  });
  await insertRow(db, 'refund_items', {
    refund_id: refundId,
    sale_item_id: ref.saleItemId,
    product_id: input.productId,
    sku: input.sku,
    qty: input.qty,
    unit_price_usd_cents: 1000,
    unit_cost_usd_cents: 200,
    refund_usd_cents: input.qty * 1000,
    refund_payment_minor: input.qty * 1000,
    cost_usd_cents: input.qty * 200,
  });
}

async function insertSupplier(db: DatabaseHandle, name: string): Promise<number> {
  return insertRow(db, 'suppliers', { name });
}

async function insertPurchase(
  db: DatabaseHandle,
  state: ShiftState,
  input: {
    supplierId: number;
    receivedAt: string;
    productId: number;
    qty: number;
    unitCostUsdCents: number;
  },
): Promise<void> {
  state.purchaseSeq += 1;
  const seq = state.purchaseSeq;
  const purchaseId = await insertRow(db, 'purchases', {
    supplier_id: input.supplierId,
    received_at: input.receivedAt,
    total_cost_usd_cents: input.qty * input.unitCostUsdCents,
    client_request_id: `purchase-key-${seq}`,
  });
  await insertRow(db, 'purchase_items', {
    purchase_id: purchaseId,
    product_id: input.productId,
    unit: 'piece',
    unit_factor: 1,
    qty: input.qty,
    base_qty: input.qty,
    unit_cost_usd_cents: input.unitCostUsdCents,
    line_total_usd_cents: input.qty * input.unitCostUsdCents,
  });
}

async function insertPurchaseOrder(
  db: DatabaseHandle,
  state: ShiftState,
  input: {
    supplierId: number;
    status: string;
    productId: number;
    sku: string;
    qty: number;
    qtyReceived: number;
    unitFactor: number;
  },
): Promise<void> {
  state.poSeq += 1;
  const seq = state.poSeq;
  const orderId = await insertRow(db, 'purchase_orders', {
    po_no: `PO-${seq}`,
    supplier_id: input.supplierId,
    status: input.status,
    created_at: '2026-01-01T00:00:00Z',
  });
  await insertRow(db, 'purchase_order_items', {
    purchase_order_id: orderId,
    product_id: input.productId,
    sku: input.sku,
    unit: 'piece',
    unit_factor: input.unitFactor,
    qty: input.qty,
    qty_received: input.qtyReceived,
    unit_cost_usd_cents: 100,
    total_usd_cents: input.qty * 100,
  });
}

function csvLines(csv: string): string[] {
  return csv.split('\r\n').filter((line) => line.length > 0);
}

describe('GET /api/reports/reorder', () => {
  it('computes sold30, onOrder, suggested qty, supplier and inclusion rules', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const today = todayInStore();
    const state = await createShift(db, today);

    const supplierOne = await insertSupplier(db, 'Supplier One');
    const supplierTwo = await insertSupplier(db, 'Supplier Two');

    const coffee = await insertProduct(db, {
      sku: 'COF-1',
      nameEn: 'Coffee',
      nameAr: 'قهوة',
      costUsdCents: 500,
      onHand: 10,
    });
    const tea = await insertProduct(db, {
      sku: 'TEA-2',
      nameEn: 'Tea',
      nameAr: 'شاي',
      costUsdCents: 300,
      onHand: 3,
      lowStockThreshold: 5,
    });
    const chips = await insertProduct(db, {
      sku: 'CHIP-3',
      nameEn: 'Chips',
      nameAr: 'رقائق',
      costUsdCents: 150,
      onHand: 0,
    });
    const water = await insertProduct(db, {
      sku: 'WAT-4',
      nameEn: 'Water',
      costUsdCents: 100,
      onHand: 0,
    });
    await insertProduct(db, {
      sku: 'JUI-5',
      nameEn: 'Juice',
      costUsdCents: 200,
      onHand: 20,
    });
    const inactive = await insertProduct(db, {
      sku: 'OLD-6',
      nameEn: 'Old',
      costUsdCents: 100,
      onHand: 0,
      active: 0,
    });

    // Coffee: 30 today + 30 on today-29 = 60; refund 6 → sold30 54.
    // The today-30 sale and refund fall outside the 30-day window.
    const saleToday = await insertSaleLine(db, state, {
      businessDate: today,
      productId: coffee,
      sku: 'COF-1',
      qty: 30,
    });
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -29),
      productId: coffee,
      sku: 'COF-1',
      qty: 30,
    });
    const saleOld = await insertSaleLine(db, state, {
      businessDate: addDays(today, -30),
      productId: coffee,
      sku: 'COF-1',
      qty: 100,
    });
    await insertSaleItemRefund(
      db,
      state,
      saleToday,
      { businessDate: addDays(today, -10), productId: coffee, sku: 'COF-1', qty: 6 },
    );
    await insertSaleItemRefund(
      db,
      state,
      saleOld,
      { businessDate: addDays(today, -30), productId: coffee, sku: 'COF-1', qty: 50 },
    );

    // Chips: out of stock, 15 sold in window.
    await insertSaleLine(db, state, {
      businessDate: today,
      productId: chips,
      sku: 'CHIP-3',
      qty: 15,
    });
    // Inactive product with sales must not appear.
    await insertSaleLine(db, state, {
      businessDate: today,
      productId: inactive,
      sku: 'OLD-6',
      qty: 30,
    });

    // Supplier latest purchase for Coffee = Supplier Two (newer received_at).
    await insertPurchase(db, state, {
      supplierId: supplierOne,
      receivedAt: `${addDays(today, -40)}T10:00:00Z`,
      productId: coffee,
      qty: 5,
      unitCostUsdCents: 400,
    });
    await insertPurchase(db, state, {
      supplierId: supplierTwo,
      receivedAt: `${addDays(today, -5)}T10:00:00Z`,
      productId: coffee,
      qty: 5,
      unitCostUsdCents: 500,
    });

    // Coffee on order: ordered (2 − 1) * 6 = 6; cancelled/received ignored.
    await insertPurchaseOrder(db, state, {
      supplierId: supplierOne,
      status: 'ordered',
      productId: coffee,
      sku: 'COF-1',
      qty: 2,
      qtyReceived: 1,
      unitFactor: 6,
    });
    await insertPurchaseOrder(db, state, {
      supplierId: supplierOne,
      status: 'cancelled',
      productId: coffee,
      sku: 'COF-1',
      qty: 10,
      qtyReceived: 0,
      unitFactor: 1,
    });
    await insertPurchaseOrder(db, state, {
      supplierId: supplierOne,
      status: 'received',
      productId: coffee,
      sku: 'COF-1',
      qty: 5,
      qtyReceived: 5,
      unitFactor: 2,
    });

    const res = await reportRequest(db, '/api/reports/reorder');
    expect(res.status).toBe(200);
    const report = await readJson<{
      leadDays: number;
      coverDays: number;
      generatedAt: string;
      rows: Array<Record<string, unknown>>;
    }>(res);
    expect(report.leadDays).toBe(7);
    expect(report.coverDays).toBe(14);
    expect(typeof report.generatedAt).toBe('string');

    // P1 suggested 22, P3 suggested 11, P2 low-only 0 → sorted suggested desc.
    expect(report.rows.map((row) => row.productId)).toEqual([coffee, chips, tea]);
    expect(report.rows[0]).toEqual({
      productId: coffee,
      sku: 'COF-1',
      nameEn: 'Coffee',
      nameAr: 'قهوة',
      onHand: 10,
      unit: 'piece',
      baseUnit: 'piece',
      reorderPoint: 13,
      lowStockThreshold: 0,
      sold30: 54,
      avgDaily: 1.8,
      daysLeft: 5.6,
      onOrder: 6,
      suggestedQty: 22,
      unitCostUsdCents: 500,
      estimatedCostUsdCents: 11000,
      supplierId: supplierTwo,
      supplierName: 'Supplier Two',
    });
    expect(report.rows[1]).toEqual({
      productId: chips,
      sku: 'CHIP-3',
      nameEn: 'Chips',
      nameAr: 'رقائق',
      onHand: 0,
      unit: 'piece',
      baseUnit: 'piece',
      reorderPoint: 4,
      lowStockThreshold: 0,
      sold30: 15,
      avgDaily: 0.5,
      daysLeft: 0,
      onOrder: 0,
      suggestedQty: 11,
      unitCostUsdCents: 150,
      estimatedCostUsdCents: 1650,
      supplierId: null,
      supplierName: null,
    });
    expect(report.rows[2]).toEqual({
      productId: tea,
      sku: 'TEA-2',
      nameEn: 'Tea',
      nameAr: 'شاي',
      onHand: 3,
      unit: 'piece',
      baseUnit: 'piece',
      reorderPoint: 5,
      lowStockThreshold: 5,
      sold30: 0,
      avgDaily: 0,
      daysLeft: null,
      onOrder: 0,
      suggestedQty: 0,
      unitCostUsdCents: 300,
      estimatedCostUsdCents: 0,
      supplierId: null,
      supplierName: null,
    });
    expect(report.rows.map((row) => row.productId)).not.toContain(water);
    expect(report.rows.map((row) => row.productId)).not.toContain(inactive);

    // Settings drive lead/cover days.
    await db
      .prepare("UPDATE settings SET value = '5' WHERE key = 'reorder_lead_days'")
      .bind()
      .run();
    await db
      .prepare("UPDATE settings SET value = '10' WHERE key = 'reorder_cover_days'")
      .bind()
      .run();
    const res2 = await reportRequest(db, '/api/reports/reorder');
    const report2 = await readJson<{
      leadDays: number;
      coverDays: number;
      rows: Array<Record<string, unknown>>;
    }>(res2);
    expect(report2.leadDays).toBe(5);
    expect(report2.coverDays).toBe(10);
    const coffee2 = report2.rows.find((row) => row.productId === coffee);
    expect(coffee2).toMatchObject({
      // target = ceil(1.8 * 15) = 27; suggested = 27 - 10 - 6 = 11
      suggestedQty: 11,
      reorderPoint: 9,
      estimatedCostUsdCents: 5500,
    });
    const chips2 = report2.rows.find((row) => row.productId === chips);
    expect(chips2).toMatchObject({
      // target = ceil(0.5 * 15) = 8
      suggestedQty: 8,
      reorderPoint: 3,
    });

    // CSV export.
    const csvRes = await reportRequest(db, '/api/reports/export.csv?type=reorder');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    expect(csvRes.headers.get('content-disposition')).toContain('barhomnz-reorder-');
    const lines = csvLines(await csvRes.text());
    expect(lines[0]).toBe(
      'product,sku,name,onHand,sold30,avgDaily,daysLeft,onOrder,suggestedQty,unitCost,estimatedCost,supplier',
    );
    expect(lines).toHaveLength(4);
    // Settings were updated above → suggested 11, estimated 55.00.
    expect(lines[1]).toBe(
      `${coffee},COF-1,Coffee,10,54,1.8,5.6,6,11,5.00,55.00,Supplier Two`,
    );
  });
});

describe('GET /api/reports/dead-stock', () => {
  it('filters by days and last sale, computes totals, and exports CSV', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const today = todayInStore();
    const state = await createShift(db, today);

    const deadOne = await insertProduct(db, {
      sku: 'D1',
      nameEn: 'Dead One',
      costUsdCents: 200,
      onHand: 10,
      salePriceUsdCents: 400,
    });
    const neverSold = await insertProduct(db, {
      sku: 'D2',
      nameEn: 'Never Sold',
      costUsdCents: 100,
      onHand: 5,
      salePriceUsdCents: 150,
    });
    const boundary = await insertProduct(db, {
      sku: 'D3',
      nameEn: 'Boundary',
      costUsdCents: 50,
      onHand: 4,
      salePriceUsdCents: 80,
    });
    const deadTwo = await insertProduct(db, {
      sku: 'D4',
      nameEn: 'Dead Two',
      costUsdCents: 100,
      onHand: 3,
      salePriceUsdCents: 120,
    });
    const zeroStock = await insertProduct(db, {
      sku: 'D5',
      nameEn: 'Zero Stock',
      costUsdCents: 100,
      onHand: 0,
      salePriceUsdCents: 150,
    });
    const inactive = await insertProduct(db, {
      sku: 'D6',
      nameEn: 'Inactive',
      costUsdCents: 100,
      onHand: 10,
      salePriceUsdCents: 150,
      active: 0,
    });

    await insertSaleLine(db, state, {
      businessDate: addDays(today, -70),
      productId: deadOne,
      sku: 'D1',
      qty: 2,
    });
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -60),
      productId: boundary,
      sku: 'D3',
      qty: 1,
    });
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -61),
      productId: deadTwo,
      sku: 'D4',
      qty: 1,
    });

    // Default setting dead_stock_days = 60.
    const res = await reportRequest(db, '/api/reports/dead-stock');
    expect(res.status).toBe(200);
    const report = await readJson<{
      days: number;
      totals: {
        count: number;
        stockValueUsdCents: number;
        retailValueUsdCents: number;
      };
      rows: Array<Record<string, unknown>>;
    }>(res);
    expect(report.days).toBe(60);
    expect(report.totals).toEqual({
      count: 3,
      stockValueUsdCents: 2800,
      retailValueUsdCents: 5110,
    });
    expect(report.rows).toEqual([
      {
        productId: deadOne,
        sku: 'D1',
        nameEn: 'Dead One',
        nameAr: null,
        onHand: 10,
        unit: 'piece',
        baseUnit: 'piece',
        unitCostUsdCents: 200,
        stockValueUsdCents: 2000,
        retailValueUsdCents: 4000,
        lastSoldDate: addDays(today, -70),
        daysSinceLastSale: 70,
      },
      {
        productId: neverSold,
        sku: 'D2',
        nameEn: 'Never Sold',
        nameAr: null,
        onHand: 5,
        unit: 'piece',
        baseUnit: 'piece',
        unitCostUsdCents: 100,
        stockValueUsdCents: 500,
        retailValueUsdCents: 750,
        lastSoldDate: null,
        daysSinceLastSale: null,
      },
      {
        productId: deadTwo,
        sku: 'D4',
        nameEn: 'Dead Two',
        nameAr: null,
        onHand: 3,
        unit: 'piece',
        baseUnit: 'piece',
        unitCostUsdCents: 100,
        stockValueUsdCents: 300,
        retailValueUsdCents: 360,
        lastSoldDate: addDays(today, -61),
        daysSinceLastSale: 61,
      },
    ]);
    const ids = report.rows.map((row) => row.productId);
    expect(ids).not.toContain(boundary);
    expect(ids).not.toContain(zeroStock);
    expect(ids).not.toContain(inactive);

    // Explicit days=30 pulls the T-60 boundary sale into dead stock.
    const res30 = await reportRequest(db, '/api/reports/dead-stock?days=30');
    expect(res30.status).toBe(200);
    const report30 = await readJson<{
      days: number;
      totals: {
        count: number;
        stockValueUsdCents: number;
        retailValueUsdCents: number;
      };
      rows: Array<Record<string, unknown>>;
    }>(res30);
    expect(report30.days).toBe(30);
    expect(report30.rows.map((row) => row.productId)).toEqual([
      deadOne,
      neverSold,
      deadTwo,
      boundary,
    ]);
    expect(report30.totals).toEqual({
      count: 4,
      stockValueUsdCents: 3000,
      retailValueUsdCents: 5430,
    });
    expect(report30.rows[3]).toMatchObject({
      productId: boundary,
      lastSoldDate: addDays(today, -60),
      daysSinceLastSale: 60,
    });

    // Custom default setting.
    await db
      .prepare("UPDATE settings SET value = '30' WHERE key = 'dead_stock_days'")
      .bind()
      .run();
    const resDefault = await reportRequest(db, '/api/reports/dead-stock');
    expect((await readJson<{ days: number }>(resDefault)).days).toBe(30);

    // Validation.
    for (const bad of ['0', 'abc', '3651', '-5']) {
      const invalid = await reportRequest(db, `/api/reports/dead-stock?days=${bad}`);
      expect(invalid.status).toBe(400);
      const body = await readJson<{ error: { code: string } }>(invalid);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    }

    // CSV export with explicit days=30.
    const csvRes = await reportRequest(db, '/api/reports/export.csv?type=dead-stock&days=30');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const lines = csvLines(await csvRes.text());
    expect(lines[0]).toBe(
      'product,sku,name,onHand,unitCost,stockValue,retailValue,lastSoldDate,daysSinceLastSale',
    );
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe(
      `${deadOne},D1,Dead One,10,2.00,20.00,40.00,${addDays(today, -70)},70`,
    );
    expect(lines[2]).toBe(`${neverSold},D2,Never Sold,5,1.00,5.00,7.50,,`);
  });
});

describe('GET /api/reports/inventory-age', () => {
  it('computes age from last sale, latest purchase, or created_at and buckets rows', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const today = todayInStore();
    const state = await createShift(db, today);
    const supplier = await insertSupplier(db, 'Supplier One');
    const oldCreated = `${addDays(today, -200)}T00:00:00Z`;

    const a1 = await insertProduct(db, {
      sku: 'A1',
      nameEn: 'Item A1',
      costUsdCents: 100,
      onHand: 10,
      createdAt: oldCreated,
    });
    const a2 = await insertProduct(db, {
      sku: 'A2',
      nameEn: 'Item A2',
      costUsdCents: 100,
      onHand: 6,
      createdAt: oldCreated,
    });
    const a3 = await insertProduct(db, {
      sku: 'A3',
      nameEn: 'Item A3',
      costUsdCents: 100,
      onHand: 4,
      createdAt: `${addDays(today, -150)}T00:00:00Z`,
    });
    const a4 = await insertProduct(db, {
      sku: 'A4',
      nameEn: 'Item A4',
      costUsdCents: 100,
      onHand: 3,
      createdAt: oldCreated,
    });
    const a5 = await insertProduct(db, {
      sku: 'A5',
      nameEn: 'Item A5',
      costUsdCents: 100,
      onHand: 2,
      createdAt: oldCreated,
    });
    const a6 = await insertProduct(db, {
      sku: 'A6',
      nameEn: 'Item A6',
      costUsdCents: 100,
      onHand: 1,
      createdAt: oldCreated,
    });
    const inactive = await insertProduct(db, {
      sku: 'A7',
      nameEn: 'Inactive',
      costUsdCents: 100,
      onHand: 5,
      active: 0,
      createdAt: oldCreated,
    });
    await insertProduct(db, {
      sku: 'A8',
      nameEn: 'Zero',
      costUsdCents: 100,
      onHand: 0,
      createdAt: oldCreated,
    });

    // A1: last sale today-10 → age 10.
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -10),
      productId: a1,
      sku: 'A1',
      qty: 1,
    });
    // A2: never sold; latest purchase received today-20 → age 20.
    await insertPurchase(db, state, {
      supplierId: supplier,
      receivedAt: `${addDays(today, -20)}T12:00:00Z`,
      productId: a2,
      qty: 6,
      unitCostUsdCents: 100,
    });
    // A4: sold today-45 AND purchased today-5 → sale wins → age 45.
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -45),
      productId: a4,
      sku: 'A4',
      qty: 1,
    });
    await insertPurchase(db, state, {
      supplierId: supplier,
      receivedAt: `${addDays(today, -5)}T12:00:00Z`,
      productId: a4,
      qty: 3,
      unitCostUsdCents: 100,
    });
    // A5: age 90 (<=90 bucket); A6: age 91 (90_plus).
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -90),
      productId: a5,
      sku: 'A5',
      qty: 1,
    });
    await insertSaleLine(db, state, {
      businessDate: addDays(today, -91),
      productId: a6,
      sku: 'A6',
      qty: 1,
    });

    const res = await reportRequest(db, '/api/reports/inventory-age');
    expect(res.status).toBe(200);
    const report = await readJson<{
      buckets: Array<{
        key: string;
        units: number;
        productsCount: number;
        stockValueUsdCents: number;
      }>;
      rows: Array<Record<string, unknown>>;
    }>(res);
    expect(report.buckets).toEqual([
      { key: '0_30', units: 16, productsCount: 2, stockValueUsdCents: 1600 },
      { key: '31_60', units: 3, productsCount: 1, stockValueUsdCents: 300 },
      { key: '61_90', units: 2, productsCount: 1, stockValueUsdCents: 200 },
      { key: '90_plus', units: 5, productsCount: 2, stockValueUsdCents: 500 },
    ]);
    // Sorted ageDays desc.
    expect(report.rows.map((row) => row.productId)).toEqual([a3, a6, a5, a4, a2, a1]);
    expect(report.rows[0]).toEqual({
      productId: a3,
      sku: 'A3',
      nameEn: 'Item A3',
      nameAr: null,
      onHand: 4,
      unit: 'piece',
      baseUnit: 'piece',
      unitCostUsdCents: 100,
      stockValueUsdCents: 400,
      lastSoldDate: null,
      ageDays: 150,
      bucket: '90_plus',
    });
    expect(report.rows[1]).toMatchObject({
      productId: a6,
      ageDays: 91,
      bucket: '90_plus',
      lastSoldDate: addDays(today, -91),
    });
    expect(report.rows[2]).toMatchObject({
      productId: a5,
      ageDays: 90,
      bucket: '61_90',
    });
    expect(report.rows[3]).toMatchObject({
      productId: a4,
      ageDays: 45,
      bucket: '31_60',
      lastSoldDate: addDays(today, -45),
    });
    expect(report.rows[4]).toMatchObject({
      productId: a2,
      ageDays: 20,
      bucket: '0_30',
      lastSoldDate: null,
    });
    expect(report.rows[5]).toMatchObject({
      productId: a1,
      ageDays: 10,
      bucket: '0_30',
      lastSoldDate: addDays(today, -10),
    });
    const ids = report.rows.map((row) => row.productId);
    expect(ids).not.toContain(inactive);

    // CSV export.
    const csvRes = await reportRequest(db, '/api/reports/export.csv?type=inventory-age');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const lines = csvLines(await csvRes.text());
    expect(lines[0]).toBe(
      'product,sku,name,onHand,unitCost,stockValue,lastSoldDate,ageDays,bucket',
    );
    expect(lines).toHaveLength(7);
    expect(lines[1]).toBe(`${a3},A3,Item A3,4,1.00,4.00,,150,90_plus`);
  });
});

describe('existing report routes remain intact', () => {
  it('unknown export type is still rejected and old report shapes respond', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const invalid = await reportRequest(db, '/api/reports/export.csv?type=bogus');
    expect(invalid.status).toBe(400);
    expect((await readJson<{ error: { code: string } }>(invalid)).error.code).toBe(
      'VALIDATION_ERROR',
    );

    const stockRes = await reportRequest(db, '/api/reports/stock');
    expect(stockRes.status).toBe(200);
    expect(await readJson<unknown[]>(stockRes)).toEqual([]);

    const lowRes = await reportRequest(db, '/api/reports/low-stock');
    expect(lowRes.status).toBe(200);
    expect(await readJson<unknown[]>(lowRes)).toEqual([]);
  });
});

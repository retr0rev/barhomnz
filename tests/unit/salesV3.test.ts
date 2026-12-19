// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { onRequestGet as salesGet, onRequestPost as salesPost } from '../../server/api/sales';
import { onRequestPost as refundsPost } from '../../server/api/refunds';
import { onRequest as shiftsRequest } from '../../server/api/shifts';
import { hashPassword } from '../../server/api/_lib/password';
import { businessDateInTz } from '../../server/api/_lib/shiftMath';
import {
  createMigratedDb,
  insertRow,
  jsonRequest,
  type TestDatabase,
} from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const db of open.splice(0).reverse()) db.cleanup();
});

const OWNER_ACTOR = {
  email: 'owner',
  source: 'password',
  role: 'owner',
  permissions: ['*'],
  maxDiscountPercent: 100,
};

function cashierActor(maxDiscountPercent = 5): Record<string, unknown> {
  return {
    email: 'sara',
    source: 'password',
    role: 'cashier',
    permissions: ['pos_sell', 'sales_view', 'shifts_view', 'shifts_manage'],
    maxDiscountPercent,
  };
}

interface CtxOptions {
  params?: Record<string, string>;
  actor?: Record<string, unknown> | null;
}

function ctx(
  method: string,
  path: string,
  db: DatabaseHandle,
  body?: unknown,
  options: CtxOptions = {},
): any {
  const request =
    body === undefined
      ? new Request(`http://127.0.0.1${path}`, { method })
      : jsonRequest(`http://127.0.0.1${path}`, method, body);
  const actor = options.actor === undefined ? OWNER_ACTOR : options.actor;
  return {
    request,
    env: { DB: db },
    params: options.params ?? {},
    data: actor === null ? {} : { actor },
  };
}

async function readJson<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface Fixture {
  db: DatabaseHandle;
  productId: number;
  categoryId: number;
  shiftId: number;
  today: string;
}

async function setup(): Promise<Fixture> {
  const testDb = await createMigratedDb();
  open.push(testDb);
  const db = testDb.db;
  const categoryId = await insertRow(db, 'categories', {
    name_en: 'Drinks',
    active: 1,
  });
  const productId = await insertRow(db, 'products', {
    sku: 'P-1',
    name_en: 'Widget',
    name_ar: 'أداة',
    cost_usd_cents: 1000,
    on_hand: 100,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const opened = await shiftsRequest(
    ctx('POST', '/api/shifts/open', db, { floats: { USD: 0, TL: 0, SYP: 0 } }),
  );
  expect(opened.status).toBe(201);
  const shift = await readJson<{ id: number }>(opened);
  const today = businessDateInTz(new Date(), 'Asia/Damascus');
  return { db, productId, categoryId, shiftId: shift.id, today };
}

async function addRate(
  db: DatabaseHandle,
  currency: 'TL' | 'SYP',
  unitsPerUsd: string,
  effectiveDate: string,
): Promise<number> {
  return insertRow(db, 'exchange_rates', {
    currency,
    effective_date: effectiveDate,
    units_per_usd: unitsPerUsd,
  });
}

async function seedUser(
  db: DatabaseHandle,
  username: string,
  role: string,
  maxDiscountPercent: number,
  pin?: string,
): Promise<number> {
  return insertRow(db, 'users', {
    username,
    password_hash: await hashPassword('password123'),
    role,
    active: 1,
    max_discount_percent: maxDiscountPercent,
    approval_pin_hash: pin ? await hashPassword(pin) : null,
  });
}

async function auditRows(db: DatabaseHandle): Promise<any[]> {
  const { results } = await db
    .prepare('SELECT * FROM audit_log ORDER BY id ASC')
    .bind()
    .all<Record<string, unknown>>();
  return results;
}

async function countRows(db: DatabaseHandle, table: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
    .bind()
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe('sales v3 — promotions', () => {
  it('applies the best promotion per line, stores snapshot/promo columns and returns promo DTO fields', async () => {
    const { db, productId, categoryId } = await setup();
    const p1 = await insertRow(db, 'products', {
      sku: 'P-A',
      name_en: 'A',
      cost_usd_cents: 1000,
      on_hand: 50,
      unit: 'piece',
      base_unit: 'piece',
      category_id: categoryId,
      active: 1,
    });
    const p2 = await insertRow(db, 'products', {
      sku: 'P-B',
      name_en: 'B',
      cost_usd_cents: 1000,
      on_hand: 50,
      unit: 'piece',
      base_unit: 'piece',
      category_id: categoryId,
      active: 1,
    });
    const now = Date.now();
    await insertRow(db, 'promotions', {
      name: 'Inactive 50%',
      type: 'percent_off',
      target_type: 'all',
      percent_bp: 5000,
      active: 0,
    });
    await insertRow(db, 'promotions', {
      name: 'Expired 90%',
      type: 'percent_off',
      target_type: 'all',
      percent_bp: 9000,
      active: 1,
      ends_at: now - 60_000,
    });
    await insertRow(db, 'promotions', {
      name: 'Future 90%',
      type: 'percent_off',
      target_type: 'all',
      percent_bp: 9000,
      active: 1,
      starts_at: now + 60_000,
    });
    const catPromoId = await insertRow(db, 'promotions', {
      name: 'Cats 10%',
      type: 'percent_off',
      target_type: 'category',
      category_id: categoryId,
      percent_bp: 1000,
      active: 1,
    });
    const productPromoId = await insertRow(db, 'promotions', {
      name: 'A $8 off',
      type: 'amount_off',
      target_type: 'product',
      product_id: p1,
      amount_usd_cents: 800,
      active: 1,
    });

    const res = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'promo-target-sale',
        paymentCurrency: 'USD',
        paymentMethod: 'cash',
        tenderedMinor: 10000,
        lines: [
          { productId: p1, qty: 1, unitPriceMinor: 5000 },
          { productId: p2, qty: 1, unitPriceMinor: 2000 },
          { productId, qty: 1, unitPriceMinor: 3000 },
        ],
      }),
    );
    expect(res.status).toBe(201);
    const sale = await readJson(res);
    expect(sale).toMatchObject({
      subtotalUsdCents: 10000,
      discountUsdCents: 1000,
      netUsdCents: 9000,
      convertedSubtotalMinor: 10000,
      discountPaymentMinor: 1000,
      promoDiscountPaymentMinor: 1000,
      promoDiscountUsdCents: 1000,
      totalDueMinor: 9000,
      tenderedMinor: 10000,
      changeMinor: 1000,
      paymentMethod: 'cash',
      appliedPromotions: [
        { promotionId: catPromoId, name: 'Cats 10%', type: 'percent_off', discountMinor: 200 },
        { promotionId: productPromoId, name: 'A $8 off', type: 'amount_off', discountMinor: 800 },
      ],
    });
    expect(sale.lines).toHaveLength(3);
    expect(sale.lines[0]).toMatchObject({
      promoDiscountMinor: 800,
      promoDiscountUsdCents: 800,
      allocatedDiscountPaymentMinor: 800,
      netLineTotalMinor: 4200,
    });
    expect(sale.lines[1]).toMatchObject({
      promoDiscountMinor: 200,
      promoDiscountUsdCents: 200,
      allocatedDiscountPaymentMinor: 200,
      netLineTotalMinor: 1800,
    });
    expect(sale.lines[2]).toMatchObject({
      promoDiscountMinor: 0,
      promoDiscountUsdCents: 0,
      allocatedDiscountPaymentMinor: 0,
      netLineTotalMinor: 3000,
    });
    expect(sale.payments[0]).toMatchObject({
      method: 'cash',
      amountMinor: 9000,
      appliedInvoiceMinor: 9000,
      tenderedMinor: 10000,
      changeMinor: 1000,
      tenderedInvoiceMinor: 10000,
      changeInvoiceMinor: 1000,
      currency: 'USD',
      rateId: null,
      rateUnitsPerUsd: null,
    });

    const saleRow = await db
      .prepare(
        `SELECT discount_usd_cents, discount_payment_minor,
                promo_discount_usd_cents, promo_discount_payment_minor,
                promotions_snapshot, receipt_snapshot
           FROM sales WHERE id = ?`,
      )
      .bind(sale.id)
      .first<Record<string, any>>();
    expect(saleRow).toMatchObject({
      discount_usd_cents: 1000,
      discount_payment_minor: 1000,
      promo_discount_usd_cents: 1000,
      promo_discount_payment_minor: 1000,
    });
    const snapshot = JSON.parse(saleRow!.promotions_snapshot);
    expect(snapshot.appliedPromotions).toEqual([
      { promotionId: catPromoId, name: 'Cats 10%', type: 'percent_off', discountMinor: 200 },
      { promotionId: productPromoId, name: 'A $8 off', type: 'amount_off', discountMinor: 800 },
    ]);
    expect(snapshot.lines).toEqual([
      { index: 0, promotionId: productPromoId, name: 'A $8 off', discountMinor: 800 },
      { index: 1, promotionId: catPromoId, name: 'Cats 10%', discountMinor: 200 },
    ]);
    const receipt = JSON.parse(saleRow!.receipt_snapshot);
    expect(receipt).toMatchObject({
      promoDiscountPaymentMinor: 1000,
      promoDiscountUsdCents: 1000,
    });
    expect(receipt.appliedPromotions).toEqual([
      { name: 'Cats 10%', discountMinor: 200 },
      { name: 'A $8 off', discountMinor: 800 },
    ]);

    const { results: itemRows } = await db
      .prepare(
        `SELECT promo_discount_payment_minor, promo_discount_usd_cents
           FROM sale_items WHERE sale_id = ? ORDER BY id ASC`,
      )
      .bind(sale.id)
      .all<Record<string, number>>();
    expect(itemRows.map((row) => row.promo_discount_payment_minor)).toEqual([800, 200, 0]);
    expect(itemRows.map((row) => row.promo_discount_usd_cents)).toEqual([800, 200, 0]);

    // List + detail reads both include the promo fields and snapshot.
    const listed = await readJson(
      await salesGet(ctx('GET', '/api/sales?limit=10', db)),
    );
    expect(listed[0]).toMatchObject({
      id: sale.id,
      promoDiscountUsdCents: 1000,
      promoDiscountPaymentMinor: 1000,
      appliedPromotions: [
        { promotionId: catPromoId, name: 'Cats 10%', type: 'percent_off', discountMinor: 200 },
        { promotionId: productPromoId, name: 'A $8 off', type: 'amount_off', discountMinor: 800 },
      ],
    });
    const detail = await readJson(
      await salesGet(
        ctx('GET', `/api/sales/${sale.id}`, db, undefined, { params: { id: String(sale.id) } }),
      ),
    );
    expect(detail.promoDiscountPaymentMinor).toBe(1000);
    expect(detail.lines[0].promoDiscountMinor).toBe(800);

    const audits = await auditRows(db);
    const saleAudit = audits.find((row) => row.action === 'sale.create');
    expect(saleAudit).toMatchObject({
      entity_type: 'sale',
      entity_id: String(sale.id),
    });
    expect(saleAudit!.summary).toContain(sale.receiptNo);
    expect(saleAudit!.summary.startsWith('فاتورة ')).toBe(true);
    const auditMetadata = JSON.parse(saleAudit!.metadata_json);
    expect(auditMetadata).toMatchObject({
      receiptNo: sale.receiptNo,
      promoDiscountPaymentMinor: 1000,
      promoDiscountUsdCents: 1000,
      approvedBy: null,
    });
    expect(auditMetadata.payments).toEqual([
      expect.objectContaining({
        method: 'cash',
        currency: 'USD',
        amountMinor: 9000,
        appliedInvoiceMinor: 9000,
      }),
    ]);
  });
});

describe('sales v3 — single-currency parity and payment columns', () => {
  it('keeps legacy single-currency results and populates the new payment columns', async () => {
    const { db, productId } = await setup();

    const singleRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'single-cash-1',
        lines: [{ productId, qty: 1, unitPriceMinor: 6000 }],
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        tenderedMinor: 7000,
      }),
    );
    expect(singleRes.status).toBe(201);
    const single = await readJson(singleRes);
    expect(single).toMatchObject({
      subtotalUsdCents: 6000,
      discountUsdCents: 0,
      netUsdCents: 6000,
      discountPaymentMinor: 0,
      promoDiscountUsdCents: 0,
      promoDiscountPaymentMinor: 0,
      appliedPromotions: [],
      totalDueMinor: 6000,
      tenderedMinor: 7000,
      changeMinor: 1000,
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      rateId: null,
      rateUnitsPerUsd: null,
    });
    expect(single.lines[0]).toMatchObject({
      promoDiscountMinor: 0,
      promoDiscountUsdCents: 0,
      netLineTotalMinor: 6000,
    });
    expect(single.payments).toEqual([
      expect.objectContaining({
        method: 'cash',
        amountMinor: 6000,
        tenderedMinor: 7000,
        changeMinor: 1000,
        usdCents: 6000,
        points: 0,
        currency: 'USD',
        rateId: null,
        rateUnitsPerUsd: null,
        appliedInvoiceMinor: 6000,
        tenderedInvoiceMinor: 7000,
        changeInvoiceMinor: 1000,
      }),
    ]);
    const row = await db
      .prepare(
        `SELECT amount_payment_minor, tendered_payment_minor, change_payment_minor,
                currency, rate_id, rate_units_per_usd, applied_invoice_minor,
                tendered_invoice_minor, change_invoice_minor
           FROM sale_payments WHERE sale_id = ?`,
      )
      .bind(single.id)
      .first<Record<string, unknown>>();
    expect(row).toEqual({
      amount_payment_minor: 6000,
      tendered_payment_minor: 7000,
      change_payment_minor: 1000,
      currency: 'USD',
      rate_id: null,
      rate_units_per_usd: null,
      applied_invoice_minor: 6000,
      tendered_invoice_minor: 7000,
      change_invoice_minor: 1000,
    });
    const saleRow = await db
      .prepare('SELECT promotions_snapshot FROM sales WHERE id = ?')
      .bind(single.id)
      .first<{ promotions_snapshot: string }>();
    expect(JSON.parse(saleRow!.promotions_snapshot)).toEqual({
      appliedPromotions: [],
      lines: [],
    });

    // Single-currency split (card + cash): same-currency logic unchanged.
    const splitRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'single-split-1',
        lines: [{ productId, qty: 1, unitPriceMinor: 6000 }],
        paymentCurrency: 'USD',
        payments: [
          { method: 'card', amountMinor: 2000 },
          { method: 'cash', amountMinor: 5000 },
        ],
      }),
    );
    expect(splitRes.status).toBe(201);
    const split = await readJson(splitRes);
    expect(split).toMatchObject({
      totalDueMinor: 6000,
      paymentMethod: 'cash',
      tenderedMinor: 6000,
      changeMinor: 0,
    });
    expect(split.payments).toHaveLength(2);
    expect(split.payments[0]).toMatchObject({
      method: 'card',
      amountMinor: 2000,
      tenderedMinor: null,
      changeMinor: null,
      currency: 'USD',
      rateId: null,
      rateUnitsPerUsd: null,
      appliedInvoiceMinor: 2000,
      tenderedInvoiceMinor: null,
      changeInvoiceMinor: null,
    });
    expect(split.payments[1]).toMatchObject({
      method: 'cash',
      amountMinor: 4000,
      tenderedMinor: 5000,
      changeMinor: 1000,
      currency: 'USD',
      appliedInvoiceMinor: 4000,
      tenderedInvoiceMinor: 5000,
      changeInvoiceMinor: 1000,
    });
  });

  it('stores TL rate columns and parses legacy sales / legacy payment rows', async () => {
    const { db, productId, shiftId, today } = await setup();
    const tlRateId = await addRate(db, 'TL', '38.50', today);

    const tlRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'tl-cash-1',
        lines: [{ productId, qty: 1, unitPriceMinor: 100000 }],
        paymentMethod: 'cash',
        paymentCurrency: 'TL',
        tenderedMinor: 120000,
      }),
    );
    expect(tlRes.status).toBe(201);
    const tlSale = await readJson(tlRes);
    expect(tlSale).toMatchObject({
      subtotalUsdCents: 2597,
      netUsdCents: 2597,
      totalDueMinor: 100000,
      tenderedMinor: 120000,
      changeMinor: 20000,
      rateId: tlRateId,
      rateUnitsPerUsd: '38.50',
      promoDiscountUsdCents: 0,
      promoDiscountPaymentMinor: 0,
      appliedPromotions: [],
    });
    expect(tlSale.payments).toEqual([
      expect.objectContaining({
        method: 'cash',
        amountMinor: 100000,
        tenderedMinor: 120000,
        changeMinor: 20000,
        usdCents: 2597,
        currency: 'TL',
        rateId: tlRateId,
        rateUnitsPerUsd: '38.50',
        appliedInvoiceMinor: 100000,
        tenderedInvoiceMinor: 120000,
        changeInvoiceMinor: 20000,
      }),
    ]);

    // Legacy sale_payments row (new columns NULL) falls back to the sale currency.
    const legacySaleId = await insertRow(db, 'sales', {
      receipt_no: 'BH-LEGACY-1',
      shift_id: shiftId,
      business_date: today,
      status: 'completed',
      subtotal_usd_cents: 1000,
      discount_usd_cents: 0,
      net_usd_cents: 1000,
      payment_method: 'cash',
      payment_currency: 'USD',
      rate_id: null,
      rate_units_per_usd: null,
      converted_subtotal_minor: 1000,
      discount_payment_minor: 0,
      discount_currency: 'USD',
      total_due_minor: 1000,
      tendered_minor: 1500,
      change_minor: 500,
      duplicate_acknowledged: 0,
      receipt_snapshot: '{"receiptNo":"BH-LEGACY-1"}',
      client_request_id: 'legacy-row-1',
      actor: 'old',
    });
    await insertRow(db, 'sale_items', {
      sale_id: legacySaleId,
      product_id: productId,
      sku: 'P-1',
      name_en: 'Widget',
      unit: 'piece',
      unit_factor: 1,
      qty: 1,
      base_qty: 1,
      unit_price_usd_cents: 1000,
      unit_price_minor: 1000,
      line_total_minor: 1000,
      net_line_total_minor: 1000,
      unit_cost_usd_cents: 400,
      gross_line_total_usd_cents: 1000,
      allocated_discount_usd_cents: 0,
      net_line_total_usd_cents: 1000,
      profit_usd_cents: 600,
      tax_rate_bp: 0,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      net_ex_tax_usd_cents: 1000,
    });
    await insertRow(db, 'sale_payments', {
      sale_id: legacySaleId,
      method: 'cash',
      amount_payment_minor: 1000,
      tendered_payment_minor: 1500,
      change_payment_minor: 500,
      usd_cents: 1000,
      points: 0,
    });
    const legacyDto = await readJson(
      await salesGet(ctx('GET', `/api/sales/${legacySaleId}`, db)),
    );
    expect(legacyDto).toMatchObject({
      promoDiscountUsdCents: 0,
      promoDiscountPaymentMinor: 0,
      appliedPromotions: [],
    });
    expect(legacyDto.payments).toEqual([
      expect.objectContaining({
        method: 'cash',
        amountMinor: 1000,
        tenderedMinor: 1500,
        changeMinor: 500,
        usdCents: 1000,
        currency: 'USD',
        rateId: null,
        rateUnitsPerUsd: null,
        appliedInvoiceMinor: 1000,
        tenderedInvoiceMinor: 1500,
        changeInvoiceMinor: 500,
      }),
    ]);

    // Legacy sale with no sale_payments rows: synthesized payment carries hints.
    const noRowsSaleId = await insertRow(db, 'sales', {
      receipt_no: 'BH-LEGACY-2',
      shift_id: shiftId,
      business_date: today,
      status: 'completed',
      subtotal_usd_cents: 2000,
      discount_usd_cents: 0,
      net_usd_cents: 2000,
      payment_method: 'cash',
      payment_currency: 'USD',
      rate_id: null,
      rate_units_per_usd: null,
      converted_subtotal_minor: 2000,
      discount_payment_minor: 0,
      discount_currency: 'USD',
      total_due_minor: 2000,
      tendered_minor: 2500,
      change_minor: 500,
      duplicate_acknowledged: 0,
      receipt_snapshot: '{"receiptNo":"BH-LEGACY-2"}',
      client_request_id: 'legacy-row-2',
    });
    await insertRow(db, 'sale_items', {
      sale_id: noRowsSaleId,
      product_id: productId,
      sku: 'P-1',
      name_en: 'Widget',
      unit: 'piece',
      unit_factor: 1,
      qty: 1,
      base_qty: 1,
      unit_price_usd_cents: 2000,
      unit_price_minor: 2000,
      line_total_minor: 2000,
      net_line_total_minor: 2000,
      unit_cost_usd_cents: 400,
      gross_line_total_usd_cents: 2000,
      allocated_discount_usd_cents: 0,
      net_line_total_usd_cents: 2000,
      profit_usd_cents: 1600,
      tax_rate_bp: 0,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      net_ex_tax_usd_cents: 2000,
    });
    const noRowsDto = await readJson(
      await salesGet(ctx('GET', `/api/sales/${noRowsSaleId}`, db)),
    );
    expect(noRowsDto.payments).toEqual([
      expect.objectContaining({
        id: 0,
        saleId: noRowsSaleId,
        method: 'cash',
        amountMinor: 2000,
        tenderedMinor: 2500,
        changeMinor: 500,
        usdCents: 2000,
        currency: 'USD',
        rateId: null,
        rateUnitsPerUsd: null,
        appliedInvoiceMinor: 2000,
        tenderedInvoiceMinor: 2500,
        changeInvoiceMinor: 500,
      }),
    ]);

    // Legacy TL sale synthesized payment carries the sale's rate snapshot.
    const legacyTlId = await insertRow(db, 'sales', {
      receipt_no: 'BH-LEGACY-TL',
      shift_id: shiftId,
      business_date: today,
      status: 'completed',
      subtotal_usd_cents: 2597,
      discount_usd_cents: 0,
      net_usd_cents: 2597,
      payment_method: 'cash',
      payment_currency: 'TL',
      rate_id: tlRateId,
      rate_units_per_usd: '38.50',
      converted_subtotal_minor: 100000,
      discount_payment_minor: 0,
      discount_currency: 'TL',
      total_due_minor: 100000,
      tendered_minor: 120000,
      change_minor: 20000,
      duplicate_acknowledged: 0,
      receipt_snapshot: '{"receiptNo":"BH-LEGACY-TL"}',
      client_request_id: 'legacy-row-tl',
    });
    await insertRow(db, 'sale_items', {
      sale_id: legacyTlId,
      product_id: productId,
      sku: 'P-1',
      name_en: 'Widget',
      unit: 'piece',
      unit_factor: 1,
      qty: 1,
      base_qty: 1,
      unit_price_usd_cents: 2597,
      unit_price_minor: 100000,
      line_total_minor: 100000,
      net_line_total_minor: 100000,
      unit_cost_usd_cents: 400,
      gross_line_total_usd_cents: 2597,
      allocated_discount_usd_cents: 0,
      net_line_total_usd_cents: 2597,
      profit_usd_cents: 2197,
      tax_rate_bp: 0,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      net_ex_tax_usd_cents: 2597,
    });
    const legacyTlDto = await readJson(
      await salesGet(ctx('GET', `/api/sales/${legacyTlId}`, db)),
    );
    expect(legacyTlDto.payments[0]).toMatchObject({
      currency: 'TL',
      rateId: tlRateId,
      rateUnitsPerUsd: '38.50',
      amountMinor: 100000,
      appliedInvoiceMinor: 100000,
      tenderedInvoiceMinor: 120000,
      changeInvoiceMinor: 20000,
    });
  });
});

describe('sales v3 — cross-currency split payments', () => {
  it('converts SYP card + TL cash into a USD invoice, stores row currency/rate/share columns and change', async () => {
    const { db, productId, today } = await setup();
    const tlRateId = await addRate(db, 'TL', '38.50', today);
    const sypRateId = await addRate(db, 'SYP', '14500', today);

    const res = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'cross-usd-1',
        paymentCurrency: 'USD',
        lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
        payments: [
          { method: 'card', currency: 'SYP', amountMinor: 145000 },
          { method: 'cash', currency: 'TL', amountMinor: 462000 },
        ],
      }),
    );
    expect(res.status).toBe(201);
    const sale = await readJson(res);
    expect(sale).toMatchObject({
      subtotalUsdCents: 10000,
      netUsdCents: 10000,
      convertedSubtotalMinor: 10000,
      totalDueMinor: 10000,
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      tenderedMinor: 10000,
      changeMinor: 0,
      rateId: null,
      rateUnitsPerUsd: null,
      shamcashReceiptNo: null,
    });
    expect(sale.payments).toHaveLength(2);
    expect(sale.payments[0]).toMatchObject({
      method: 'card',
      currency: 'SYP',
      amountMinor: 145000,
      tenderedMinor: null,
      changeMinor: null,
      usdCents: 1000,
      rateId: sypRateId,
      rateUnitsPerUsd: '14500',
      appliedInvoiceMinor: 1000,
      tenderedInvoiceMinor: null,
      changeInvoiceMinor: null,
      points: 0,
    });
    expect(sale.payments[1]).toMatchObject({
      method: 'cash',
      currency: 'TL',
      amountMinor: 346500,
      tenderedMinor: 462000,
      changeMinor: 115500,
      usdCents: 9000,
      rateId: tlRateId,
      rateUnitsPerUsd: '38.50',
      appliedInvoiceMinor: 9000,
      tenderedInvoiceMinor: 12000,
      changeInvoiceMinor: 3000,
      points: 0,
    });

    const { results: rows } = await db
      .prepare(
        `SELECT method, currency, rate_id, rate_units_per_usd, amount_payment_minor,
                tendered_payment_minor, change_payment_minor, usd_cents,
                applied_invoice_minor, tendered_invoice_minor, change_invoice_minor
           FROM sale_payments WHERE sale_id = ? ORDER BY id ASC`,
      )
      .bind(sale.id)
      .all<Record<string, unknown>>();
    expect(rows).toEqual([
      {
        method: 'card',
        currency: 'SYP',
        rate_id: sypRateId,
        rate_units_per_usd: '14500',
        amount_payment_minor: 145000,
        tendered_payment_minor: null,
        change_payment_minor: null,
        usd_cents: 1000,
        applied_invoice_minor: 1000,
        tendered_invoice_minor: null,
        change_invoice_minor: null,
      },
      {
        method: 'cash',
        currency: 'TL',
        rate_id: tlRateId,
        rate_units_per_usd: '38.50',
        amount_payment_minor: 346500,
        tendered_payment_minor: 462000,
        change_payment_minor: 115500,
        usd_cents: 9000,
        applied_invoice_minor: 9000,
        tendered_invoice_minor: 12000,
        change_invoice_minor: 3000,
      },
    ]);
    const saleRow = await db
      .prepare(
        `SELECT payment_method, tendered_minor, change_minor,
                shamcash_receipt_no, rate_id, rate_units_per_usd
           FROM sales WHERE id = ?`,
      )
      .bind(sale.id)
      .first<Record<string, unknown>>();
    expect(saleRow).toEqual({
      payment_method: 'cash',
      tendered_minor: 10000,
      change_minor: 0,
      shamcash_receipt_no: null,
      rate_id: null,
      rate_units_per_usd: null,
    });

    // Shift drawer buckets follow each row's currency and applied amount.
    const current = await readJson(
      await shiftsRequest(ctx('GET', '/api/shifts/current', db)),
    );
    expect(current.summary.expectedByCurrency).toEqual({
      USD: { cash: 0, shamcash: 0 },
      TL: { cash: 346500, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });
  });

  it('converts SYP cash + TL card into a TL invoice with change in SYP', async () => {
    const { db, productId, today } = await setup();
    const tlRateId = await addRate(db, 'TL', '38.50', today);
    const sypRateId = await addRate(db, 'SYP', '14500', today);

    const res = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'cross-tl-1',
        paymentCurrency: 'TL',
        lines: [{ productId, qty: 1, unitPriceMinor: 231000 }],
        payments: [
          { method: 'card', currency: 'TL', amountMinor: 115500 },
          { method: 'cash', currency: 'SYP', amountMinor: 1015000 },
        ],
      }),
    );
    expect(res.status).toBe(201);
    const sale = await readJson(res);
    expect(sale).toMatchObject({
      subtotalUsdCents: 6000,
      netUsdCents: 6000,
      convertedSubtotalMinor: 231000,
      totalDueMinor: 231000,
      paymentCurrency: 'TL',
      paymentMethod: 'cash',
      rateId: tlRateId,
      rateUnitsPerUsd: '38.50',
      tenderedMinor: 231000,
      changeMinor: 0,
    });
    expect(sale.payments[0]).toMatchObject({
      method: 'card',
      currency: 'TL',
      amountMinor: 115500,
      tenderedMinor: null,
      changeMinor: null,
      usdCents: 3000,
      rateId: tlRateId,
      rateUnitsPerUsd: '38.50',
      appliedInvoiceMinor: 115500,
      tenderedInvoiceMinor: null,
      changeInvoiceMinor: null,
    });
    expect(sale.payments[1]).toMatchObject({
      method: 'cash',
      currency: 'SYP',
      amountMinor: 435000,
      tenderedMinor: 1015000,
      changeMinor: 580000,
      usdCents: 3000,
      rateId: sypRateId,
      rateUnitsPerUsd: '14500',
      appliedInvoiceMinor: 115500,
      tenderedInvoiceMinor: 269500,
      changeInvoiceMinor: 154000,
    });
  });

  it('allows cash/shamcash/card/wallet rows, stores the first shamcash receipt and blocks duplicate receipts', async () => {
    const { db, productId, today } = await setup();
    const tlRateId = await addRate(db, 'TL', '38.50', today);
    const sypRateId = await addRate(db, 'SYP', '14500', today);

    const body = {
      clientRequestId: 'cross-methods-1',
      paymentCurrency: 'USD',
      lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
      payments: [
        { method: 'shamcash', currency: 'TL', amountMinor: 19250, shamcashReceiptNo: 'TC-1' },
        { method: 'wallet', currency: 'USD', amountMinor: 1000 },
        { method: 'card', currency: 'SYP', amountMinor: 145000 },
        { method: 'cash', currency: 'TL', amountMinor: 308000 },
      ],
    };
    const res = await salesPost(ctx('POST', '/api/sales', db, body));
    expect(res.status).toBe(201);
    const sale = await readJson(res);
    expect(sale.payments).toHaveLength(4);
    expect(sale.payments[0]).toMatchObject({
      method: 'shamcash',
      currency: 'TL',
      amountMinor: 19250,
      usdCents: 500,
      rateId: tlRateId,
      rateUnitsPerUsd: '38.50',
      appliedInvoiceMinor: 500,
      tenderedInvoiceMinor: null,
      changeInvoiceMinor: null,
      shamcashReceiptNo: 'TC-1',
    });
    expect(sale.payments[1]).toMatchObject({
      method: 'wallet',
      currency: 'USD',
      amountMinor: 1000,
      usdCents: 1000,
      rateId: null,
      rateUnitsPerUsd: null,
      appliedInvoiceMinor: 1000,
      tenderedInvoiceMinor: null,
      changeInvoiceMinor: null,
    });
    expect(sale.payments[2]).toMatchObject({
      method: 'card',
      currency: 'SYP',
      amountMinor: 145000,
      usdCents: 1000,
      rateId: sypRateId,
      appliedInvoiceMinor: 1000,
    });
    expect(sale.payments[3]).toMatchObject({
      method: 'cash',
      currency: 'TL',
      amountMinor: 288750,
      tenderedMinor: 308000,
      changeMinor: 19250,
      usdCents: 7500,
      appliedInvoiceMinor: 7500,
      tenderedInvoiceMinor: 8000,
      changeInvoiceMinor: 500,
    });
    const saleRow = await db
      .prepare('SELECT shamcash_receipt_no, payment_method, tendered_minor, change_minor FROM sales WHERE id = ?')
      .bind(sale.id)
      .first<Record<string, unknown>>();
    expect(saleRow).toEqual({
      shamcash_receipt_no: 'TC-1',
      payment_method: 'cash',
      tendered_minor: 10000,
      change_minor: 0,
    });

    const dupRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...body,
        clientRequestId: 'cross-methods-dup',
      }),
    );
    expect(dupRes.status).toBe(409);
    const dupBody = await readJson(dupRes);
    expect(dupBody.error.code).toBe('DUPLICATE_SHAMCASH');
    expect(dupBody.error.details.earlier.saleId).toBe(sale.id);
    expect(await countRows(db, 'sales')).toBe(1);
  });

  it('rejects invalid cross-currency methods, missing rates, over-tender and insufficient payment', async () => {
    const { db, productId, today } = await setup();
    await addRate(db, 'TL', '38.50', today);
    const base = {
      paymentCurrency: 'USD',
      lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
    };

    const pointsRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-points',
        payments: [{ method: 'points', points: 5, currency: 'TL' }],
      }),
    );
    expect(pointsRes.status).toBe(422);
    expect((await readJson(pointsRes)).error.code).toBe('INVALID_PAYMENT');

    const creditRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-credit',
        payments: [{ method: 'credit', amountMinor: 1000, currency: 'TL' }],
      }),
    );
    expect(creditRes.status).toBe(422);
    expect((await readJson(creditRes)).error.code).toBe('INVALID_PAYMENT');

    const missingCash = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-zero',
        payments: [{ method: 'cash', currency: 'TL', amountMinor: 0 }],
      }),
    );
    expect(missingCash.status).toBe(422);
    expect((await readJson(missingCash)).error.code).toBe('INVALID_PAYMENT');

    const missingRate = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-missing-rate',
        payments: [{ method: 'cash', currency: 'SYP', amountMinor: 145000 }],
      }),
    );
    expect(missingRate.status).toBe(422);
    const missingRateBody = await readJson(missingRate);
    expect(missingRateBody.error.code).toBe('RATE_NOT_SET');
    expect(missingRateBody.error.details).toEqual({
      currency: 'SYP',
      businessDate: today,
      staleEffectiveDate: null,
    });

    const earlierDate = businessDateInTz(
      new Date(Date.now() - 3 * 86_400_000),
      'Asia/Damascus',
    );
    await addRate(db, 'SYP', '14400', earlierDate);
    const staleRate = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-stale-rate',
        payments: [{ method: 'cash', currency: 'SYP', amountMinor: 145000 }],
      }),
    );
    expect(staleRate.status).toBe(422);
    const staleBody = await readJson(staleRate);
    expect(staleBody.error.code).toBe('RATE_NOT_SET');
    expect(staleBody.error.details).toEqual({
      currency: 'SYP',
      businessDate: today,
      staleEffectiveDate: earlierDate,
    });

    await addRate(db, 'SYP', '14500', today);

    const nonCashRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-noncash',
        payments: [{ method: 'card', currency: 'SYP', amountMinor: 1595000 }],
      }),
    );
    expect(nonCashRes.status).toBe(422);
    const nonCashBody = await readJson(nonCashRes);
    expect(nonCashBody.error.code).toBe('NON_CASH_EXCEEDS_TOTAL');
    expect(nonCashBody.error.details).toEqual({
      reason: 'INVALID_PAYMENT',
      nonChangeApplied: 11000,
      totalDueMinor: 10000,
    });

    const insufficientRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-insufficient',
        payments: [
          { method: 'card', currency: 'SYP', amountMinor: 145000 },
          { method: 'cash', currency: 'TL', amountMinor: 100000 },
        ],
      }),
    );
    expect(insufficientRes.status).toBe(422);
    const insufficientBody = await readJson(insufficientRes);
    expect(insufficientBody.error.code).toBe('INSUFFICIENT_PAYMENT');
    expect(insufficientBody.error.details).toEqual({ remainingMinor: 6403 });

    const shamNoReceipt = await salesPost(
      ctx('POST', '/api/sales', db, {
        ...base,
        clientRequestId: 'cross-err-shamcash',
        payments: [{ method: 'shamcash', currency: 'TL', amountMinor: 3850 }],
      }),
    );
    expect(shamNoReceipt.status).toBe(400);
    expect((await readJson(shamNoReceipt)).error.code).toBe('SHAMCASH_NO_REQUIRED');

    expect(await countRows(db, 'sales')).toBe(0);
    expect(await auditRows(db)).toEqual([]);
  });
});

describe('sales v3 — cashier discount limit and approvals', () => {
  it('requires manager approval above the cashier limit, ignores promo discounts, and audits the approver', async () => {
    const { db, productId } = await setup();
    await seedUser(db, 'boss', 'manager', 100, '4321');

    const overBody = {
      clientRequestId: 'cashier-over-1',
      paymentCurrency: 'USD',
      paymentMethod: 'cash',
      tenderedMinor: 9000,
      discountTotalMinor: 1000,
      lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
    };

    const required = await salesPost(
      ctx('POST', '/api/sales', db, overBody, { actor: cashierActor(5) }),
    );
    expect(required.status).toBe(403);
    const requiredBody = await readJson(required);
    expect(requiredBody.error.code).toBe('APPROVAL_REQUIRED');
    expect(requiredBody.error.details).toEqual({ limitPercent: 5, required: true });
    expect(await countRows(db, 'sales')).toBe(0);

    const invalid = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        { ...overBody, managerApproval: { username: 'boss', pin: '0000' } },
        { actor: cashierActor(5) },
      ),
    );
    expect(invalid.status).toBe(403);
    expect((await readJson(invalid)).error.code).toBe('APPROVAL_INVALID');
    expect(await countRows(db, 'sales')).toBe(0);

    // A non-manager user cannot approve even with a PIN.
    const nonManager = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        { ...overBody, managerApproval: { username: 'sara', pin: '4321' } },
        { actor: cashierActor(5) },
      ),
    );
    expect(nonManager.status).toBe(403);
    expect((await readJson(nonManager)).error.code).toBe('APPROVAL_INVALID');

    const approved = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        { ...overBody, managerApproval: { username: 'boss', pin: '4321' } },
        { actor: cashierActor(5) },
      ),
    );
    expect(approved.status).toBe(201);
    const approvedSale = await readJson(approved);
    expect(approvedSale).toMatchObject({
      discountPaymentMinor: 1000,
      discountUsdCents: 1000,
      totalDueMinor: 9000,
      promoDiscountPaymentMinor: 0,
    });
    const firstAudits = await auditRows(db);
    expect(firstAudits).toHaveLength(1);
    expect(firstAudits[0].action).toBe('sale.create');
    const metadata = JSON.parse(firstAudits[0].metadata_json);
    expect(metadata.approvedBy).toBe('boss');
    expect(metadata.discountPercent).toBe(10);
    expect(metadata.discountPaymentMinor).toBe(1000);
    const snapshotRow = await db
      .prepare('SELECT receipt_snapshot FROM sales WHERE id = ?')
      .bind(approvedSale.id)
      .first<{ receipt_snapshot: string }>();
    expect(JSON.parse(snapshotRow!.receipt_snapshot).approvedBy).toBe('boss');

    // Exactly at the limit (5% of gross) needs no approval.
    const atLimit = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        {
          clientRequestId: 'cashier-at-limit',
          paymentCurrency: 'USD',
          paymentMethod: 'cash',
          tenderedMinor: 9500,
          discountTotalMinor: 500,
          lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
        },
        { actor: cashierActor(5) },
      ),
    );
    expect(atLimit.status).toBe(201);
    expect((await readJson(atLimit)).discountPaymentMinor).toBe(500);

    // Promotion discounts do not count against the manual discount limit.
    await insertRow(db, 'promotions', {
      name: '20% off',
      type: 'percent_off',
      target_type: 'all',
      percent_bp: 2000,
      active: 1,
    });
    const promoHeavy = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        {
          clientRequestId: 'cashier-promo-heavy',
          paymentCurrency: 'USD',
          paymentMethod: 'cash',
          tenderedMinor: 7600,
          discountTotalMinor: 400,
          lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
        },
        { actor: cashierActor(5) },
      ),
    );
    expect(promoHeavy.status).toBe(201);
    const promoHeavySale = await readJson(promoHeavy);
    expect(promoHeavySale).toMatchObject({
      paymentCurrency: 'USD',
      discountPaymentMinor: 2400,
      promoDiscountPaymentMinor: 2000,
      promoDiscountUsdCents: 2000,
      discountUsdCents: 2400,
      totalDueMinor: 7600,
    });
    const promoAudit = (await auditRows(db)).find(
      (row) =>
        row.action === 'sale.create' &&
        JSON.parse(row.metadata_json).receiptNo === promoHeavySale.receiptNo,
    );
    const promoMetadata = JSON.parse(promoAudit!.metadata_json);
    expect(promoMetadata.approvedBy).toBeNull();
    expect(promoMetadata.discountPercent).toBe(4);
    expect(promoMetadata.promoDiscountPaymentMinor).toBe(2000);

    // Owner and legacy actors without approval never hit the limit.
    const ownerRes = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        {
          clientRequestId: 'owner-unlimited',
          paymentCurrency: 'USD',
          paymentMethod: 'cash',
          tenderedMinor: 9000,
          discountTotalMinor: 1000,
          lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
        },
        { actor: { ...OWNER_ACTOR, maxDiscountPercent: 0 } },
      ),
    );
    expect(ownerRes.status).toBe(201);
    const legacyRes = await salesPost(
      ctx(
        'POST',
        '/api/sales',
        db,
        {
          clientRequestId: 'legacy-unlimited',
          paymentCurrency: 'USD',
          paymentMethod: 'cash',
          tenderedMinor: 9000,
          discountTotalMinor: 1000,
          lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
        },
        { actor: { email: 'legacy@shop.local', source: 'local' } },
      ),
    );
    expect(legacyRes.status).toBe(201);
  });
});

describe('sales v3 — refund approvals and audit', () => {
  it('requires manager approval for cashiers lacking refunds_manage and audits sale/refund', async () => {
    const { db, productId } = await setup();
    await seedUser(db, 'boss', 'manager', 100, '4321');
    await seedUser(db, 'sara', 'cashier', 5);

    const saleRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'refund-sale-1',
        paymentCurrency: 'USD',
        paymentMethod: 'cash',
        tenderedMinor: 6000,
        lines: [{ productId, qty: 1, unitPriceMinor: 6000 }],
      }),
    );
    expect(saleRes.status).toBe(201);
    const sale = await readJson(saleRes);

    const refundUrl = `/api/sales/${sale.id}/refunds`;
    const params = { id: String(sale.id) };

    const required = await refundsPost(
      ctx('POST', refundUrl, db, { clientRequestId: 'ref-1' }, { params, actor: cashierActor(5) }),
    );
    expect(required.status).toBe(403);
    const requiredBody = await readJson(required);
    expect(requiredBody.error.code).toBe('APPROVAL_REQUIRED');
    expect(requiredBody.error.details).toEqual({ required: true });
    expect(await countRows(db, 'refunds')).toBe(0);

    const invalid = await refundsPost(
      ctx(
        'POST',
        refundUrl,
        db,
        {
          clientRequestId: 'ref-1',
          managerApproval: { username: 'boss', pin: '9999' },
        },
        { params, actor: cashierActor(5) },
      ),
    );
    expect(invalid.status).toBe(403);
    expect((await readJson(invalid)).error.code).toBe('APPROVAL_INVALID');
    expect(await countRows(db, 'refunds')).toBe(0);

    const approved = await refundsPost(
      ctx(
        'POST',
        refundUrl,
        db,
        {
          clientRequestId: 'ref-1',
          managerApproval: { username: 'boss', pin: '4321' },
        },
        { params, actor: cashierActor(5) },
      ),
    );
    expect(approved.status).toBe(201);
    const refund = await readJson(approved);
    expect(refund).toMatchObject({
      saleId: sale.id,
      paymentMethod: 'cash',
      refundMethod: 'cash',
      netUsdCents: 6000,
      totalDueMinor: 6000,
    });
    expect(refund.receiptSnapshot).toMatchObject({ approvedBy: 'boss' });

    const audits = await auditRows(db);
    const saleAudit = audits.find((row) => row.action === 'sale.create');
    expect(saleAudit).toBeDefined();
    expect(saleAudit!.summary.startsWith('فاتورة ')).toBe(true);
    const refundAudit = audits.find((row) => row.action === 'sale.refund');
    expect(refundAudit).toMatchObject({
      entity_type: 'refund',
      entity_id: String(refund.id),
    });
    expect(refundAudit!.summary.startsWith('مرتجع ')).toBe(true);
    expect(refundAudit!.summary).toContain(sale.receiptNo);
    const refundMetadata = JSON.parse(refundAudit!.metadata_json);
    expect(refundMetadata).toMatchObject({
      saleId: sale.id,
      refundId: refund.id,
      refundMethod: 'cash',
      paymentCurrency: 'USD',
      approvedBy: 'boss',
    });

    // Idempotent replay returns the original refund before the approval gate.
    const replay = await refundsPost(
      ctx(
        'POST',
        refundUrl,
        db,
        { clientRequestId: 'ref-1' },
        { params, actor: cashierActor(5) },
      ),
    );
    expect(replay.status).toBe(200);
    expect((await readJson(replay)).id).toBe(refund.id);

    // Manager role (role matrix includes refunds_manage) needs no PIN.
    const sale2Res = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'refund-sale-2',
        paymentCurrency: 'USD',
        paymentMethod: 'cash',
        tenderedMinor: 6000,
        lines: [{ productId, qty: 1, unitPriceMinor: 6000 }],
      }),
    );
    const sale2 = await readJson(sale2Res);
    const managerRefund = await refundsPost(
      ctx(
        'POST',
        `/api/sales/${sale2.id}/refunds`,
        db,
        { clientRequestId: 'ref-manager' },
        {
          params: { id: String(sale2.id) },
          actor: {
            email: 'boss',
            source: 'password',
            role: 'manager',
            maxDiscountPercent: 100,
          },
        },
      ),
    );
    expect(managerRefund.status).toBe(201);
    expect((await readJson(managerRefund)).paymentMethod).toBe('cash');
  });
});

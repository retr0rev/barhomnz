// @vitest-environment node
/**
 * Barhomnz 4.1 — Turkish Lira removal coverage.
 *
 * Active UI/selectors only expose USD and SYP; every new-write endpoint
 * rejects TL; legacy TL rows and formatters remain readable/defensive.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENCIES } from '../../src/lib/constants';
import { formatMoney, formatMoneyMinor } from '../../src/lib/format';
import { summarizeDrawerCash } from '../../src/lib/drawer';
import type { CurrentShiftResponse } from '../../src/lib/api';
import type { ShiftDto } from '../../shared/types';
import * as ratesApi from '../../server/api/rates';
import * as settingsApi from '../../server/api/settings';
import * as productsApi from '../../server/api/products';
import * as chequesApi from '../../server/api/accountingCheques';
import { onRequestPost as salesPost } from '../../server/api/sales';
import { onRequestPost as refundsPost } from '../../server/api/refunds';
import { onRequestPost as expensesPost } from '../../server/api/expenses';
import { onRequestPost as cashMovementsPost } from '../../server/api/cashMovements';
import { onRequest as shiftsRequest } from '../../server/api/shifts';
import accountingStrings from '../../src/i18n/v2/accounting';
import customersStrings from '../../src/i18n/v2/customers';
import dashboardStrings from '../../src/i18n/v2/dashboard';
import expensesStrings from '../../src/i18n/v2/expenses';
import labelStrings from '../../src/i18n/v2/labels';
import posStrings from '../../src/i18n/v2/pos';
import productStrings from '../../src/i18n/v2/products';
import reportsStrings from '../../src/i18n/v2/reports';
import settingsStrings from '../../src/i18n/v2/settings';
import shellStrings from '../../src/i18n/v2/shell';
import shiftsStrings from '../../src/i18n/v2/shifts';
import {
  createMigratedDb,
  insertRow,
  jsonRequest,
  type TestDatabase,
} from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

async function freshDb(): Promise<DatabaseHandle> {
  const handle = await createMigratedDb();
  open.push(handle);
  return handle.db;
}

const ACTOR = {
  email: 'owner@example.com',
  username: 'owner',
  source: 'password' as const,
  role: 'owner',
  permissions: ['*'],
  maxDiscountPercent: 100,
};

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor: ACTOR } };
}

async function readJson<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function errorOf(response: Response): Promise<{ code: string; details?: any }> {
  const body = await readJson(response);
  return body.error;
}

async function countRows(db: DatabaseHandle, table: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
    .bind()
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe('Turkish Lira removal — active constants and formatting', () => {
  it('CURRENCIES exposes USD and SYP only', () => {
    expect(CURRENCIES).toEqual(['USD', 'SYP']);
    expect(CURRENCIES).not.toContain('TL');
  });

  it('legacy formatMoney / formatMoneyMinor still format TL historical amounts', () => {
    expect(formatMoney(4313, 'TL', 'en')).toContain('₺43.13');
    expect(formatMoney(-4313, 'TL', 'en')).toContain('-₺43.13');
    expect(formatMoneyMinor(211750, 'TL', 'en')).toContain('2,117.50 TL');
  });

  it('drawer helper ignores the TL bucket and lists USD/SYP only', () => {
    const shift: ShiftDto = {
      id: 1,
      businessDate: '2026-12-20',
      status: 'open',
      openedAt: '2026-12-20T08:00:00Z',
      closedAt: null,
      openedBy: 'owner',
      closedBy: null,
      notes: null,
      currencyTotals: [],
    };
    const response: CurrentShiftResponse = {
      open: shift,
      summary: {
        shift,
        salesCount: 0,
        salesTotalUsdCents: 0,
        refundsCount: 0,
        refundsTotalUsdCents: 0,
        expensesTotalUsdCents: 0,
        expectedByCurrency: {
          USD: { cash: 500, shamcash: 0 },
          TL: { cash: 999999, shamcash: 888888 },
          SYP: { cash: 145000, shamcash: 0 },
        },
      },
    };
    const drawer = summarizeDrawerCash(response, { SYP: { unitsPerUsd: '14500' } });
    expect(drawer.rows).toEqual([
      { currency: 'USD', expectedCashMinor: 500 },
      { currency: 'SYP', expectedCashMinor: 145000 },
    ]);
    expect(drawer.totalUsdCents).toBe(500 + 1000);
    expect(drawer.rows.some((row) => (row.currency as string) === 'TL')).toBe(false);
  });
});

describe('Turkish Lira removal — rates and settings', () => {
  it('GET /api/rates never serves TL values; POST TL returns 422 UNSUPPORTED_CURRENCY', async () => {
    const db = await freshDb();
    await insertRow(db, 'exchange_rates', {
      currency: 'TL',
      effective_date: '2026-12-20',
      units_per_usd: '38.50',
    });
    await insertRow(db, 'exchange_rates', {
      currency: 'SYP',
      effective_date: '2026-12-20',
      units_per_usd: '14500',
    });

    const getRes = await ratesApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/rates?date=2026-12-20')),
    );
    expect(getRes.status).toBe(200);
    const body = await readJson(getRes);
    expect(body.date).toBe('2026-12-20');
    expect(body.rates.TL).toBeNull();
    expect(body.rates.SYP).toMatchObject({ currency: 'SYP', unitsPerUsd: '14500' });

    const tlPost = await ratesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/rates', 'POST', {
          currency: 'TL',
          effectiveDate: '2026-12-20',
          unitsPerUsd: '38.50',
        }),
      ),
    );
    expect(tlPost.status).toBe(422);
    expect((await errorOf(tlPost)).code).toBe('UNSUPPORTED_CURRENCY');

    const sypPost = await ratesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/rates', 'POST', {
          currency: 'SYP',
          effectiveDate: '2026-12-20',
          unitsPerUsd: '14600',
        }),
      ),
    );
    expect(sypPost.status).toBe(201);
    expect(await countRows(db, 'exchange_rates')).toBe(3);
  });

  it('settings reject TL default/rounding/denom keys with 422 UNSUPPORTED_CURRENCY and save nothing', async () => {
    const db = await freshDb();
    const put = (values: Record<string, string>) =>
      settingsApi.onRequestPut(
        ctx(db, jsonRequest('http://127.0.0.1/api/settings', 'PUT', { values })),
      );

    const rejectedValues: Array<Record<string, string>> = [
      { default_currency: 'TL' },
      { rounding_step_tl: '250' },
      { cash_denom_tl: '200,100' },
      { rounding_step_tl: '0' },
      { cash_denom_tl: '500' },
    ];
    for (const values of rejectedValues) {
      const res = await put(values);
      expect(res.status, JSON.stringify(values)).toBe(422);
      expect((await errorOf(res)).code, JSON.stringify(values)).toBe('UNSUPPORTED_CURRENCY');
    }

    const getRes = await settingsApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/settings')),
    );
    const settings = await readJson<Record<string, string>>(getRes);
    expect(settings.default_currency).toBe('USD');
    expect(settings.rounding_step_tl).toBe('0');
    expect(settings.cash_denom_tl).toBe('20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1');

    const sypDefault = await put({ default_currency: 'SYP' });
    expect(sypDefault.status).toBe(200);
  });
});

describe('Turkish Lira removal — new write endpoints reject TL', () => {
  it('sales, expenses, cash movements and cheques reject TL without writing', async () => {
    const db = await freshDb();
    const productId = await insertRow(db, 'products', {
      sku: 'TL-P1',
      name_en: 'Widget',
      cost_usd_cents: 1000,
      on_hand: 10,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });
    const opened = await shiftsRequest(
      ctx(db, jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', { floats: { USD: 0, TL: 0, SYP: 0 } })),
    );
    expect(opened.status).toBe(201);

    const saleRes = await salesPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/sales', 'POST', {
          clientRequestId: 'tl-sale-1',
          lines: [{ productId, qty: 1, unitPriceMinor: 10000 }],
          paymentMethod: 'cash',
          paymentCurrency: 'TL',
          tenderedMinor: 10000,
        }),
      ),
    );
    expect(saleRes.status).toBe(400);
    expect((await errorOf(saleRes)).code).toBe('VALIDATION_ERROR');

    const expenseRes = await expensesPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/expenses', 'POST', {
          clientRequestId: 'tl-expense-1',
          category: 'other',
          amountMinor: 1000,
          currency: 'TL',
          paymentMethod: 'cash',
        }),
      ),
    );
    expect(expenseRes.status).toBe(400);
    expect((await errorOf(expenseRes)).code).toBe('VALIDATION_ERROR');

    const cashRes = await cashMovementsPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/cash-movements', 'POST', {
          kind: 'pay_in',
          currency: 'TL',
          amountMinor: 1000,
          reason: 'TL float',
        }),
      ),
    );
    expect(cashRes.status).toBe(400);
    expect((await errorOf(cashRes)).code).toBe('VALIDATION_ERROR');

    const today = new Date().toISOString().slice(0, 10);
    const chequeRes = await chequesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/accounting/cheques', 'POST', {
          chequeNo: 'TL-CHQ-1',
          direction: 'incoming',
          partyName: 'Legacy Customer',
          currency: 'TL',
          amountMinor: 10000,
          amountUsdCents: 2500,
          dueDate: today,
        }),
      ),
    );
    expect(chequeRes.status).toBe(422);
    expect((await errorOf(chequeRes)).code).toBe('UNSUPPORTED_CURRENCY');

    expect(await countRows(db, 'sales')).toBe(0);
    expect(await countRows(db, 'expenses')).toBe(0);
    expect(await countRows(db, 'cash_movements')).toBe(0);
    expect(await countRows(db, 'cheques')).toBe(0);
  });

  it('refunding a legacy TL sale is rejected (no new TL operation), while the row stays readable', async () => {
    const db = await freshDb();
    const opened = await shiftsRequest(
      ctx(db, jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', { floats: { USD: 0, TL: 0, SYP: 0 } })),
    );
    const shift = await readJson<{ id: number }>(opened);
    const today = new Date().toISOString().slice(0, 10);
    const productId = await insertRow(db, 'products', {
      sku: 'TL-REFUND-P1',
      name_en: 'Refund Legacy',
      cost_usd_cents: 400,
      on_hand: 5,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });
    const rateId = await insertRow(db, 'exchange_rates', {
      currency: 'TL',
      effective_date: today,
      units_per_usd: '38.50',
    });
    const saleId = await insertRow(db, 'sales', {
      receipt_no: 'BH-LEGACY-TL-R',
      shift_id: shift.id,
      business_date: today,
      status: 'completed',
      subtotal_usd_cents: 2597,
      discount_usd_cents: 0,
      net_usd_cents: 2597,
      payment_method: 'cash',
      payment_currency: 'TL',
      rate_id: rateId,
      rate_units_per_usd: '38.50',
      converted_subtotal_minor: 100000,
      discount_payment_minor: 0,
      discount_currency: 'TL',
      total_due_minor: 100000,
      tendered_minor: 120000,
      change_minor: 20000,
      duplicate_acknowledged: 0,
      receipt_snapshot: '{"receiptNo":"BH-LEGACY-TL-R"}',
      client_request_id: 'legacy-tl-refund-test',
    });
    await insertRow(db, 'sale_items', {
      sale_id: saleId,
      product_id: productId,
      sku: 'TL-REFUND-P1',
      name_en: 'Refund Legacy',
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

    const refundRes = await refundsPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/sales/${saleId}/refunds`, 'POST', {
          clientRequestId: 'refund-legacy-tl-1',
        }),
        { id: String(saleId) },
      ),
    );
    expect(refundRes.status).toBe(422);
    expect((await errorOf(refundRes)).code).toBe('UNSUPPORTED_CURRENCY');
    expect(await countRows(db, 'refunds')).toBe(0);

    // The legacy sale still serializes with its TL currency.
    const { onRequestGet: salesGet } = await import('../../server/api/sales');
    const getRes = await salesGet(ctx(db, new Request(`http://127.0.0.1/api/sales/${saleId}`)));
    expect(getRes.status).toBe(200);
    expect((await readJson(getRes)).paymentCurrency).toBe('TL');
  });
});

describe('Turkish Lira removal — product fixed price', () => {
  it('rejects numeric salePriceTlMinor on create/patch while keeping SYP and legacy reads', async () => {
    const db = await freshDb();
    const create = (body: Record<string, unknown>) =>
      productsApi.onRequestPost(
        ctx(db, jsonRequest('http://127.0.0.1/api/products', 'POST', body)),
      );

    const tlCreate = await create({
      sku: 'TL-PRODUCT-1',
      nameEn: 'TL Price',
      costUsdCents: 500,
      salePriceTlMinor: 25000,
    });
    expect(tlCreate.status).toBe(400);
    expect((await errorOf(tlCreate)).code).toBe('VALIDATION_ERROR');
    expect(await countRows(db, 'products')).toBe(0);

    const okRes = await create({
      sku: 'SYP-PRODUCT-1',
      nameEn: 'SYP Price',
      costUsdCents: 500,
      salePriceSypMinor: 150000,
    });
    expect(okRes.status).toBe(201);
    const product = await readJson<any>(okRes);
    expect(product.salePriceTlMinor).toBeNull();
    expect(product.salePriceSypMinor).toBe(150000);

    const patch = (body: Record<string, unknown>) =>
      productsApi.onRequestPatch(
        ctx(
          db,
          jsonRequest(`http://127.0.0.1/api/products/${product.id}`, 'PATCH', body),
          { id: String(product.id) },
        ),
      );
    const tlPatch = await patch({ salePriceTlMinor: 12345 });
    expect(tlPatch.status).toBe(400);
    expect((await errorOf(tlPatch)).code).toBe('VALIDATION_ERROR');

    // Null clear is still accepted (defensive legacy cleanup).
    const clearPatch = await patch({ salePriceTlMinor: null });
    expect(clearPatch.status).toBe(200);
    expect((await readJson<any>(clearPatch)).salePriceTlMinor).toBeNull();

    // Direct legacy DB value remains readable through the DTO.
    await db
      .prepare('UPDATE products SET sale_price_tl_minor = 5000 WHERE id = ?')
      .bind(product.id)
      .run();
    const listRes = await productsApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/products')),
    );
    const list = await readJson<any[]>(listRes);
    expect(list.find((row) => row.id === product.id).salePriceTlMinor).toBe(5000);
  });
});

describe('Turkish Lira removal — active i18n catalogs', () => {
  function flattenStrings(value: unknown, out: string[] = []): string[] {
    if (typeof value === 'string') {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) flattenStrings(item, out);
    } else if (value && typeof value === 'object') {
      for (const nested of Object.values(value as Record<string, unknown>)) {
        flattenStrings(nested, out);
      }
    }
    return out;
  }

  it('active v2 catalogs do not mention Turkish Lira for new UI', () => {
    const catalogs: Array<[string, unknown]> = [
      ['accounting', accountingStrings],
      ['customers', customersStrings],
      ['dashboard', dashboardStrings],
      ['expenses', expensesStrings],
      ['labels', labelStrings],
      ['pos', posStrings],
      ['products', productStrings],
      ['reports', reportsStrings],
      ['settings', settingsStrings],
      ['shell', shellStrings],
      ['shifts', shiftsStrings],
    ];
    for (const [name, catalog] of catalogs) {
      const strings = flattenStrings(catalog);
      for (const text of strings) {
        expect(text, `${name}: ${text}`).not.toMatch(/ليرة تركية|Turkish [Ll]ira|\bTL\b/);
      }
    }
  });
});

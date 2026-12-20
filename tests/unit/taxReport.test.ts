// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { onRequestGet, type TaxReportDto } from '../../server/api/accountingTax';
import { createMigratedDb, insertRow, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, url: string) {
  return {
    request: new Request(`http://127.0.0.1${url}`),
    env: { DB: db },
    data: { actor },
  };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function insertShift(db: DatabaseHandle, businessDate: string): Promise<number> {
  return insertRow(db, 'shifts', {
    business_date: businessDate,
    status: 'closed',
    opened_at: `${businessDate}T08:00:00Z`,
  });
}

async function insertSale(
  db: DatabaseHandle,
  opts: { shiftId: number; date: string; net: number; tax: number; key: string },
): Promise<number> {
  return insertRow(db, 'sales', {
    receipt_no: `R-${opts.key}`,
    shift_id: opts.shiftId,
    business_date: opts.date,
    subtotal_usd_cents: opts.net,
    discount_usd_cents: 0,
    net_usd_cents: opts.net,
    tax_usd_cents: opts.tax,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: opts.net,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: opts.net,
    receipt_snapshot: '{}',
    client_request_id: `sale-${opts.key}`,
  });
}

async function insertRefund(
  db: DatabaseHandle,
  opts: { saleId: number; shiftId: number; date: string; net: number; tax: number; key: string },
): Promise<number> {
  return insertRow(db, 'refunds', {
    sale_id: opts.saleId,
    shift_id: opts.shiftId,
    business_date: opts.date,
    subtotal_usd_cents: opts.net,
    discount_usd_cents: 0,
    net_usd_cents: opts.net,
    tax_usd_cents: opts.tax,
    payment_method: 'cash',
    payment_currency: 'USD',
    converted_subtotal_minor: opts.net,
    discount_payment_minor: 0,
    total_due_minor: opts.net,
    receipt_snapshot: '{}',
    client_request_id: `refund-${opts.key}`,
  });
}

async function insertPurchase(
  db: DatabaseHandle,
  opts: {
    supplierId: number
    receivedAt: string
    total: number
    rateBp: number
    tax: number
    key: string
  },
): Promise<number> {
  return insertRow(db, 'purchases', {
    supplier_id: opts.supplierId,
    invoice_ref: null,
    received_at: opts.receivedAt,
    total_cost_usd_cents: opts.total,
    tax_rate_bp: opts.rateBp,
    tax_usd_cents: opts.tax,
    client_request_id: `purchase-${opts.key}`,
  });
}

describe('GET /api/accounting/tax-report', () => {
  it('aggregates sales/refund output tax, purchase input tax, bases and monthly breakdown', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Report Supplier' });
    const shiftJan = await insertShift(db, '2026-01-05');
    const shiftFeb = await insertShift(db, '2026-02-10');

    // January sales: net 11500 (tax 1500) + net 5750 (tax 750).
    const sale1 = await insertSale(db, {
      shiftId: shiftJan,
      date: '2026-01-05',
      net: 11500,
      tax: 1500,
      key: 'jan-1',
    });
    await insertSale(db, {
      shiftId: shiftJan,
      date: '2026-01-20',
      net: 5750,
      tax: 750,
      key: 'jan-2',
    });
    // February: full refund of sale1 (tax 1500) and a new sale (net 2300, tax 300).
    await insertRefund(db, {
      saleId: sale1,
      shiftId: shiftFeb,
      date: '2026-02-10',
      net: 11500,
      tax: 1500,
      key: 'feb-refund',
    });
    await insertSale(db, {
      shiftId: shiftFeb,
      date: '2026-02-12',
      net: 2300,
      tax: 300,
      key: 'feb-1',
    });

    // Purchases: Jan taxed, Feb taxed, Mar zero-rated, Apr outside the range.
    await insertPurchase(db, {
      supplierId,
      receivedAt: '2026-01-15T10:00:00Z',
      total: 10000,
      rateBp: 1500,
      tax: 1500,
      key: 'jan',
    });
    await insertPurchase(db, {
      supplierId,
      receivedAt: '2026-02-28T23:59:59Z',
      total: 4000,
      rateBp: 1500,
      tax: 600,
      key: 'feb',
    });
    await insertPurchase(db, {
      supplierId,
      receivedAt: '2026-03-01T00:00:00Z',
      total: 5000,
      rateBp: 0,
      tax: 0,
      key: 'mar',
    });
    await insertPurchase(db, {
      supplierId,
      receivedAt: '2026-04-01T09:00:00Z',
      total: 9000,
      rateBp: 1500,
      tax: 1350,
      key: 'apr-outside',
    });

    const response = await onRequestGet(
      ctx(db, '/api/accounting/tax-report?from=2026-01-01&to=2026-03-31'),
    );
    expect(response.status).toBe(200);
    const report = await readJson<TaxReportDto>(response);

    // Sales tax: 1500 + 750 - 1500 + 300 = 1050
    expect(report.from).toBe('2026-01-01');
    expect(report.to).toBe('2026-03-31');
    expect(report.salesTaxUsdCents).toBe(1050);
    // Purchase tax: 1500 + 600 (zero-rated and out-of-range excluded) = 2100
    expect(report.purchaseTaxUsdCents).toBe(2100);
    expect(report.netTaxUsdCents).toBe(1050 - 2100);
    // Taxable sales: (11500-1500) + (5750-750) - (11500-1500) + (2300-300) = 7000
    expect(report.salesTaxableUsdCents).toBe(7000);
    // Taxable purchases: 10000 + 4000 (zero-rated excluded) = 14000
    expect(report.purchaseTaxableUsdCents).toBe(14000);
    expect(report.invoiceCount).toBe(3);
    expect(typeof report.note).toBe('string');
    expect(report.note.length).toBeGreaterThan(0);

    expect(report.monthly).toEqual([
      {
        month: '2026-01',
        salesTaxUsdCents: 2250,
        purchaseTaxUsdCents: 1500,
        netUsdCents: 750,
      },
      {
        month: '2026-02',
        salesTaxUsdCents: -1200,
        purchaseTaxUsdCents: 600,
        netUsdCents: -1800,
      },
      {
        month: '2026-03',
        salesTaxUsdCents: 0,
        purchaseTaxUsdCents: 0,
        netUsdCents: 0,
      },
    ]);
  });

  it('reports positive net tax (payable) and includes zero months for wide ranges', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Payable Supplier' });
    const shift = await insertShift(db, '2026-05-02');

    await insertSale(db, {
      shiftId: shift,
      date: '2026-05-02',
      net: 10500,
      tax: 500,
      key: 'may-1',
    });
    await insertPurchase(db, {
      supplierId,
      receivedAt: '2026-05-03T12:00:00Z',
      total: 1000,
      rateBp: 1000,
      tax: 100,
      key: 'may',
    });

    const response = await onRequestGet(
      ctx(db, '/api/accounting/tax-report?from=2026-04-01&to=2026-06-30'),
    );
    expect(response.status).toBe(200);
    const report = await readJson<TaxReportDto>(response);
    expect(report.salesTaxUsdCents).toBe(500);
    expect(report.purchaseTaxUsdCents).toBe(100);
    expect(report.netTaxUsdCents).toBe(400);
    expect(report.salesTaxableUsdCents).toBe(10000);
    expect(report.purchaseTaxableUsdCents).toBe(1000);
    expect(report.invoiceCount).toBe(1);
    expect(report.monthly.map((row) => row.month)).toEqual([
      '2026-04',
      '2026-05',
      '2026-06',
    ]);
    expect(report.monthly[0]).toMatchObject({ netUsdCents: 0 });
    expect(report.monthly[1]).toMatchObject({
      salesTaxUsdCents: 500,
      purchaseTaxUsdCents: 100,
      netUsdCents: 400,
    });
    expect(report.monthly[2]).toMatchObject({ netUsdCents: 0 });
  });

  it('defaults to the current store month and returns a well-formed empty report', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const response = await onRequestGet(ctx(db, '/api/accounting/tax-report'));
    expect(response.status).toBe(200);
    const report = await readJson<TaxReportDto>(response);
    expect(report.from).toMatch(/^\d{4}-\d{2}-01$/);
    expect(report.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(report.from <= report.to).toBe(true);
    expect(report.monthly[0].month).toBe(report.from.slice(0, 7));
    expect(report.monthly[report.monthly.length - 1].month).toBe(report.to.slice(0, 7));
    expect(report.salesTaxUsdCents).toBe(0);
    expect(report.purchaseTaxUsdCents).toBe(0);
    expect(report.netTaxUsdCents).toBe(0);
    expect(report.invoiceCount).toBe(0);
  });

  it('validates real calendar dates and from <= to', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    for (const url of [
      '/api/accounting/tax-report?from=2026-02-30&to=2026-03-01',
      '/api/accounting/tax-report?from=2026-01-01&to=2026-13-01',
      '/api/accounting/tax-report?from=2026-1-1&to=2026-03-01',
      '/api/accounting/tax-report?from=2026-03-01&to=2026-01-01',
    ]) {
      const response = await onRequestGet(ctx(db, url));
      expect(response.status).toBe(422);
      const error = await readJson<{ error: { code: string } }>(response);
      expect(error.error.code).toBe('VALIDATION_ERROR');
    }
  });
});

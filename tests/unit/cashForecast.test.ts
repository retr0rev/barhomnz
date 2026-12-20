// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { createJournalEntry, type PostingLineInput } from '../../server/accounting/posting';
import { addDaysUtc } from '../../server/accounting/aging';
import * as forecastHandler from '../../server/api/accountingCashForecast';
import * as customersApi from '../../server/api/customers';
import * as suppliersApi from '../../server/api/suppliers';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const ACTOR = { email: 'owner@shop.local', source: 'password' as const, role: 'owner' };

function ctx(db: DatabaseHandle, request: Request) {
  return {
    request,
    env: { DB: db },
    params: {},
    data: { actor: ACTOR },
  };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function accountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return Number(row.id);
}

async function postEntry(
  db: DatabaseHandle,
  spec: { date: string; description: string; sourceRef?: string; lines: PostingLineInput[] },
): Promise<void> {
  const lines: PostingLineInput[] = [];
  for (const line of spec.lines) {
    lines.push({
      ...line,
      accountId: line.accountId,
    });
  }
  await createJournalEntry(db, {
    entryDate: spec.date,
    description: spec.description,
    sourceType: 'manual',
    sourceRef: spec.sourceRef ?? null,
    createdBy: 'tester',
    lines,
  });
}

async function arSale(
  db: DatabaseHandle,
  spec: { date: string; amountUsdCents: number; partyId: number; partyName: string; ref: string },
): Promise<void> {
  const ar = await accountId(db, 'ar');
  const revenue = await accountId(db, 'sales_revenue');
  await postEntry(db, {
    date: spec.date,
    description: `Sale ${spec.ref}`,
    sourceRef: spec.ref,
    lines: [
      {
        accountId: ar,
        debitUsdCents: spec.amountUsdCents,
        partyType: 'customer',
        partyId: spec.partyId,
        partyName: spec.partyName,
      },
      { accountId: revenue, creditUsdCents: spec.amountUsdCents },
    ],
  });
}

async function apPurchase(
  db: DatabaseHandle,
  spec: { date: string; amountUsdCents: number; partyId: number; partyName: string; ref: string },
): Promise<void> {
  const ap = await accountId(db, 'ap');
  const inventory = await accountId(db, 'inventory');
  await postEntry(db, {
    date: spec.date,
    description: `Purchase ${spec.ref}`,
    sourceRef: spec.ref,
    lines: [
      { accountId: inventory, debitUsdCents: spec.amountUsdCents },
      {
        accountId: ap,
        creditUsdCents: spec.amountUsdCents,
        partyType: 'supplier',
        partyId: spec.partyId,
        partyName: spec.partyName,
      },
    ],
  });
}

async function createCustomer(
  db: DatabaseHandle,
  input: Record<string, unknown>,
): Promise<number> {
  const res = await customersApi.onRequestPost(
    ctx(db, jsonRequest('http://localhost/api/customers', 'POST', input)),
  );
  expect(res.status).toBe(201);
  return Number((await readJson<{ id: number }>(res)).id);
}

async function createSupplier(
  db: DatabaseHandle,
  input: Record<string, unknown>,
): Promise<number> {
  const res = await suppliersApi.onRequestPost(
    ctx(db, jsonRequest('http://localhost/api/suppliers', 'POST', input)),
  );
  expect(res.status).toBe(201);
  return Number((await readJson<{ id: number }>(res)).id);
}

interface ForecastReport {
  asOf: string;
  days: number;
  openingCashUsdCents: number;
  expectedInflowsUsdCents: number;
  expectedOutflowsUsdCents: number;
  netUsdCents: number;
  projectedClosingUsdCents: number;
  buckets: Array<{
    index: number;
    from: string;
    to: string;
    inflowsUsdCents: number;
    outflowsUsdCents: number;
    netUsdCents: number;
    closingUsdCents: number;
  }>;
  inflows: Array<{
    date: string;
    partyName: string | null;
    ref: string | null;
    description: string | null;
    amountUsdCents: number;
    kind: 'invoice' | 'cheque';
  }>;
  outflows: Array<{
    date: string;
    partyName: string | null;
    ref: string | null;
    description: string | null;
    amountUsdCents: number;
    kind: 'invoice' | 'cheque';
  }>;
}

async function runForecast(db: DatabaseHandle, days?: number): Promise<Response> {
  const query = days === undefined ? '' : `?days=${days}`;
  return forecastHandler.onRequestGet(
    ctx(db, new Request(`http://localhost/api/accounting/cash-forecast${query}`)),
  );
}

async function seedForecastScenario(): Promise<{
  db: DatabaseHandle;
  asOf: string;
  due: (days: number) => string;
  prior: (days: number) => string;
}> {
  const testDb = await createMigratedDb();
  open.push(testDb);
  const { db } = testDb;
  const asOf = businessDateInTz(new Date(), await storeTimezone(db));
  const due = (days: number) => addDaysUtc(asOf, days);
  const prior = (days: number) => addDaysUtc(asOf, -days);

  // Opening cash: cash 500 + bank 200 + shamcash 50 + wallet 30 + safe 20 = 800.
  const cash = await accountId(db, 'cash');
  const bank = await accountId(db, 'bank');
  const shamcash = await accountId(db, 'shamcash');
  const wallet = await accountId(db, 'wallet');
  const safe = await accountId(db, 'safe');
  const equity = await accountId(db, 'opening_equity');
  await postEntry(db, {
    date: prior(5),
    description: 'Opening cash balances',
    lines: [
      { accountId: cash, debitUsdCents: 50000 },
      { accountId: bank, debitUsdCents: 20000 },
      { accountId: shamcash, debitUsdCents: 5000 },
      { accountId: wallet, debitUsdCents: 3000 },
      { accountId: safe, debitUsdCents: 2000 },
      { accountId: equity, creditUsdCents: 80000 },
    ],
  });
  // Future cash entry (after asOf) must not be part of opening cash.
  await postEntry(db, {
    date: due(1),
    description: 'Future cash',
    lines: [
      { accountId: cash, debitUsdCents: 99999 },
      { accountId: equity, creditUsdCents: 99999 },
    ],
  });

  // Customers.
  const customerA = await createCustomer(db, { name: 'Cust A', paymentTermDays: 30 });
  const customerB = await createCustomer(db, { name: 'Cust B', paymentTermDays: 0 });
  const customerC = await createCustomer(db, { name: 'Cust C', paymentTermDays: 60 });
  const customerD = await createCustomer(db, { name: 'Cust D', paymentTermDays: 30 });
  await arSale(db, { date: prior(10), amountUsdCents: 10000, partyId: customerA, partyName: 'Cust A', ref: 'INV-A' });
  await arSale(db, { date: prior(30), amountUsdCents: 4000, partyId: customerB, partyName: 'Cust B', ref: 'INV-B' });
  await arSale(db, { date: asOf, amountUsdCents: 7000, partyId: customerC, partyName: 'Cust C', ref: 'INV-C' });
  await arSale(db, { date: asOf, amountUsdCents: 6000, partyId: customerD, partyName: 'Cust D', ref: 'INV-D' });

  // Suppliers.
  const supplierS = await createSupplier(db, { name: 'Supp S', paymentTermDays: 15 });
  const supplierT = await createSupplier(db, { name: 'Supp T', paymentTermDays: 30 });
  const supplierU = await createSupplier(db, { name: 'Supp U', paymentTermDays: 60 });
  await apPurchase(db, { date: prior(20), amountUsdCents: 8000, partyId: supplierS, partyName: 'Supp S', ref: 'PUR-S' });
  await apPurchase(db, { date: asOf, amountUsdCents: 2000, partyId: supplierT, partyName: 'Supp T', ref: 'PUR-T' });
  await apPurchase(db, { date: asOf, amountUsdCents: 1000, partyId: supplierU, partyName: 'Supp U', ref: 'PUR-U' });

  // Cheques.
  const chequeBase = {
    party_type: 'customer',
    currency: 'USD',
    amount_minor: 0,
    amount_usd_cents: 0,
  };
  await insertRow(db, 'cheques', {
    ...chequeBase,
    cheque_no: 'CHQ-IN-1',
    direction: 'incoming',
    party_name: 'Cheque Customer',
    amount_minor: 7000,
    amount_usd_cents: 7000,
    due_date: due(5),
    status: 'pending',
    reference: 'REF-IN-1',
  });
  await insertRow(db, 'cheques', {
    ...chequeBase,
    cheque_no: 'CHQ-IN-2',
    direction: 'incoming',
    party_name: 'Cheque Overdue',
    amount_minor: 2000,
    amount_usd_cents: 2000,
    due_date: prior(3),
    status: 'deposited',
  });
  await insertRow(db, 'cheques', {
    ...chequeBase,
    cheque_no: 'CHQ-IN-CLEARED',
    direction: 'incoming',
    party_name: 'Cleared Customer',
    amount_minor: 50000,
    amount_usd_cents: 50000,
    due_date: due(5),
    status: 'cleared',
  });
  await insertRow(db, 'cheques', {
    ...chequeBase,
    cheque_no: 'CHQ-IN-LATE',
    direction: 'incoming',
    party_name: 'Late Customer',
    amount_minor: 9000,
    amount_usd_cents: 9000,
    due_date: due(40),
    status: 'pending',
  });
  await insertRow(db, 'cheques', {
    ...chequeBase,
    party_type: 'supplier',
    cheque_no: 'CHQ-OUT-1',
    direction: 'outgoing',
    party_name: 'Cheque Supplier',
    amount_minor: 3000,
    amount_usd_cents: 3000,
    due_date: due(10),
    status: 'pending',
  });
  await insertRow(db, 'cheques', {
    ...chequeBase,
    party_type: 'supplier',
    cheque_no: 'CHQ-OUT-2',
    direction: 'outgoing',
    party_name: 'Cheque Supplier Overdue',
    amount_minor: 1000,
    amount_usd_cents: 1000,
    due_date: prior(1),
    status: 'deposited',
  });
  await insertRow(db, 'cheques', {
    ...chequeBase,
    party_type: 'supplier',
    cheque_no: 'CHQ-OUT-CANCELLED',
    direction: 'outgoing',
    party_name: 'Cancelled Supplier',
    amount_minor: 4000,
    amount_usd_cents: 4000,
    due_date: due(5),
    status: 'cancelled',
  });

  return { db, asOf, due, prior };
}

describe('cash-flow forecast endpoint', () => {
  it('projects 30-day opening cash, aging documents and pending cheques', async () => {
    const { db, asOf, due } = await seedForecastScenario();
    const res = await runForecast(db);
    expect(res.status).toBe(200);
    const report = await readJson<ForecastReport>(res);

    expect(report.asOf).toBe(asOf);
    expect(report.days).toBe(30);
    expect(report.openingCashUsdCents).toBe(80000);
    expect(report.expectedInflowsUsdCents).toBe(29000);
    expect(report.expectedOutflowsUsdCents).toBe(14000);
    expect(report.netUsdCents).toBe(15000);
    expect(report.projectedClosingUsdCents).toBe(95000);
    expect(report.buckets).toEqual([
      {
        index: 0,
        from: asOf,
        to: due(29),
        inflowsUsdCents: 29000,
        outflowsUsdCents: 14000,
        netUsdCents: 15000,
        closingUsdCents: 95000,
      },
    ]);

    // Inflows: overdue/current items mapped to asOf, pending/deposited cheques only.
    expect(report.inflows.map((item) => [item.kind, item.ref, item.date, item.amountUsdCents])).toEqual([
      ['cheque', 'CHQ-IN-2', asOf, 2000],
      ['invoice', 'INV-B', asOf, 4000],
      ['cheque', 'CHQ-IN-1', due(5), 7000],
      ['invoice', 'INV-A', due(20), 10000],
      ['invoice', 'INV-D', due(30), 6000],
    ]);
    expect(report.inflows.find((item) => item.ref === 'INV-B')).toMatchObject({
      partyName: 'Cust B',
      description: 'Sale INV-B',
    });
    expect(report.inflows.find((item) => item.ref === 'CHQ-IN-1')).toMatchObject({
      partyName: 'Cheque Customer',
      description: 'REF-IN-1',
    });

    expect(report.outflows.map((item) => [item.kind, item.ref, item.date, item.amountUsdCents])).toEqual([
      ['cheque', 'CHQ-OUT-2', asOf, 1000],
      ['invoice', 'PUR-S', asOf, 8000],
      ['cheque', 'CHQ-OUT-1', due(10), 3000],
      ['invoice', 'PUR-T', due(30), 2000],
    ]);
    expect(report.outflows.find((item) => item.ref === 'PUR-S')).toMatchObject({
      partyName: 'Supp S',
      description: 'Purchase PUR-S',
    });
    // Sorted by date ascending.
    const dates = report.inflows.map((item) => item.date);
    expect([...dates].sort()).toEqual(dates);
  });

  it('handles 60 and 90-day horizons, bucket clamping and validation', async () => {
    const { db, asOf, due } = await seedForecastScenario();

    const res60 = await runForecast(db, 60);
    expect(res60.status).toBe(200);
    const report60 = await readJson<ForecastReport>(res60);
    expect(report60.days).toBe(60);
    expect(report60.openingCashUsdCents).toBe(80000);
    expect(report60.expectedInflowsUsdCents).toBe(45000);
    expect(report60.expectedOutflowsUsdCents).toBe(15000);
    expect(report60.netUsdCents).toBe(30000);
    expect(report60.projectedClosingUsdCents).toBe(110000);
    expect(report60.buckets).toEqual([
      {
        index: 0,
        from: asOf,
        to: due(29),
        inflowsUsdCents: 23000,
        outflowsUsdCents: 12000,
        netUsdCents: 11000,
        closingUsdCents: 91000,
      },
      {
        index: 1,
        from: due(30),
        to: due(59),
        inflowsUsdCents: 22000,
        outflowsUsdCents: 3000,
        netUsdCents: 19000,
        closingUsdCents: 110000,
      },
    ]);
    // Items beyond the 30-day horizon are now included.
    expect(report60.inflows.some((item) => item.ref === 'INV-C')).toBe(true);
    expect(report60.inflows.some((item) => item.ref === 'CHQ-IN-LATE')).toBe(true);
    expect(report60.outflows.some((item) => item.ref === 'PUR-U')).toBe(true);

    const res90 = await runForecast(db, 90);
    expect(res90.status).toBe(200);
    const report90 = await readJson<ForecastReport>(res90);
    expect(report90.days).toBe(90);
    expect(report90.expectedInflowsUsdCents).toBe(45000);
    expect(report90.expectedOutflowsUsdCents).toBe(15000);
    expect(report90.projectedClosingUsdCents).toBe(110000);
    expect(report90.buckets).toEqual([
      {
        index: 0,
        from: asOf,
        to: due(29),
        inflowsUsdCents: 23000,
        outflowsUsdCents: 12000,
        netUsdCents: 11000,
        closingUsdCents: 91000,
      },
      {
        index: 1,
        from: due(30),
        to: due(59),
        inflowsUsdCents: 15000,
        outflowsUsdCents: 2000,
        netUsdCents: 13000,
        closingUsdCents: 104000,
      },
      {
        index: 2,
        from: due(60),
        to: due(89),
        inflowsUsdCents: 7000,
        outflowsUsdCents: 1000,
        netUsdCents: 6000,
        closingUsdCents: 110000,
      },
    ]);

    for (const invalid of ['45', 'abc', '0', '30.5']) {
      const bad = await runForecast(db, Number(invalid));
      expect(bad.status, `days=${invalid}`).toBe(422);
      const body = await readJson<{ error: { code: string; details: { field: string } } }>(bad);
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.details.field).toBe('days');
    }
    const nonNumeric = await forecastHandler.onRequestGet(
      ctx(
        db,
        new Request('http://localhost/api/accounting/cash-forecast?days=30.5'),
      ),
    );
    expect(nonNumeric.status).toBe(422);
    const badText = await forecastHandler.onRequestGet(
      ctx(db, new Request('http://localhost/api/accounting/cash-forecast?days=abc')),
    );
    expect(badText.status).toBe(422);
  });
});

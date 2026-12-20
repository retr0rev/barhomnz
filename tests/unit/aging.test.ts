// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { createJournalEntry, reverseEntry, type PostingLineInput } from '../../server/accounting/posting';
import { addDaysUtc, computeAging } from '../../server/accounting/aging';
import * as agingHandler from '../../server/api/accountingAging';
import * as customersApi from '../../server/api/customers';
import * as suppliersApi from '../../server/api/suppliers';
import * as salesApi from '../../server/api/sales';
import { onRequest as shiftsRequest } from '../../server/api/shifts';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const ACTOR = { email: 'owner@shop.local', source: 'password' as const, role: 'owner' };

function ctx(db: DatabaseHandle, request: Request, params?: Record<string, string>) {
  return {
    request,
    env: { DB: db },
    params: params ?? {},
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

interface EntryLineSpec {
  systemKey: string;
  debitUsdCents?: number;
  creditUsdCents?: number;
  partyType?: 'customer' | 'supplier' | 'other' | null;
  partyId?: number | null;
  partyName?: string | null;
}

async function postEntry(
  db: DatabaseHandle,
  spec: {
    date: string;
    description: string;
    sourceRef?: string;
    lines: EntryLineSpec[];
  },
): Promise<number> {
  const lines: PostingLineInput[] = [];
  for (const line of spec.lines) {
    lines.push({
      accountId: await accountId(db, line.systemKey),
      debitUsdCents: line.debitUsdCents,
      creditUsdCents: line.creditUsdCents,
      partyType: line.partyType ?? null,
      partyId: line.partyId ?? null,
      partyName: line.partyName ?? null,
    });
  }
  const created = await createJournalEntry(db, {
    entryDate: spec.date,
    description: spec.description,
    sourceType: 'manual',
    sourceRef: spec.sourceRef ?? null,
    createdBy: 'tester',
    lines,
  });
  return created.id;
}

async function createCustomer(
  db: DatabaseHandle,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await customersApi.onRequestPost(
    ctx(db, jsonRequest('http://localhost/api/customers', 'POST', input)),
  );
  expect(res.status).toBe(201);
  return readJson<Record<string, unknown>>(res);
}

async function createSupplier(
  db: DatabaseHandle,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await suppliersApi.onRequestPost(
    ctx(db, jsonRequest('http://localhost/api/suppliers', 'POST', input)),
  );
  expect(res.status).toBe(201);
  return readJson<Record<string, unknown>>(res);
}

async function arSale(
  db: DatabaseHandle,
  spec: {
    date: string;
    amountUsdCents: number;
    partyId?: number | null;
    partyName?: string | null;
    ref?: string;
  },
): Promise<number> {
  return postEntry(db, {
    date: spec.date,
    description: `Sale ${spec.ref ?? spec.date}`,
    sourceRef: spec.ref,
    lines: [
      {
        systemKey: 'ar',
        debitUsdCents: spec.amountUsdCents,
        partyType: 'customer',
        partyId: spec.partyId ?? null,
        partyName: spec.partyName ?? null,
      },
      { systemKey: 'sales_revenue', creditUsdCents: spec.amountUsdCents },
    ],
  });
}

async function arSettlement(
  db: DatabaseHandle,
  spec: {
    date: string;
    amountUsdCents: number;
    partyId?: number | null;
    partyName?: string | null;
    ref?: string;
  },
): Promise<number> {
  return postEntry(db, {
    date: spec.date,
    description: `Payment ${spec.ref ?? spec.date}`,
    sourceRef: spec.ref,
    lines: [
      { systemKey: 'cash', debitUsdCents: spec.amountUsdCents },
      {
        systemKey: 'ar',
        creditUsdCents: spec.amountUsdCents,
        partyType: 'customer',
        partyId: spec.partyId ?? null,
        partyName: spec.partyName ?? null,
      },
    ],
  });
}

async function apPurchase(
  db: DatabaseHandle,
  spec: {
    date: string;
    amountUsdCents: number;
    partyId?: number | null;
    partyName?: string | null;
    ref?: string;
  },
): Promise<number> {
  return postEntry(db, {
    date: spec.date,
    description: `Purchase ${spec.ref ?? spec.date}`,
    sourceRef: spec.ref,
    lines: [
      { systemKey: 'inventory', debitUsdCents: spec.amountUsdCents },
      {
        systemKey: 'ap',
        creditUsdCents: spec.amountUsdCents,
        partyType: 'supplier',
        partyId: spec.partyId ?? null,
        partyName: spec.partyName ?? null,
      },
    ],
  });
}

async function apSettlement(
  db: DatabaseHandle,
  spec: {
    date: string;
    amountUsdCents: number;
    partyId?: number | null;
    partyName?: string | null;
    ref?: string;
  },
): Promise<number> {
  return postEntry(db, {
    date: spec.date,
    description: `Supplier payment ${spec.ref ?? spec.date}`,
    sourceRef: spec.ref,
    lines: [
      {
        systemKey: 'ap',
        debitUsdCents: spec.amountUsdCents,
        partyType: 'supplier',
        partyId: spec.partyId ?? null,
        partyName: spec.partyName ?? null,
      },
      { systemKey: 'cash', creditUsdCents: spec.amountUsdCents },
    ],
  });
}

describe('AR/AP aging engine', () => {
  it('allocates FIFO, ages by payment terms and reconciles advances', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const customerA = await createCustomer(db, {
      name: 'Customer A',
      phone: '0999000001',
      creditLimitUsdCents: 100000,
      paymentTermDays: 30,
    });
    expect(customerA).toMatchObject({
      creditLimitUsdCents: 100000,
      paymentTermDays: 30,
    });
    const customerB = await createCustomer(db, {
      name: 'Customer B',
      creditLimitUsdCents: 5000,
      paymentTermDays: 0,
    });
    const customerC = await createCustomer(db, { name: 'Customer C' });
    expect(customerC).toMatchObject({
      creditLimitUsdCents: null,
      paymentTermDays: 0,
    });

    const idA = Number(customerA.id);
    const idB = Number(customerB.id);
    const idC = Number(customerC.id);
    const asOf = '2026-04-10';

    // Customer A: four charges, one settlement FIFO-allocated, one name-only
    // charge matching the directory name, one future charge ignored.
    await arSale(db, { date: '2026-01-01', amountUsdCents: 10000, partyId: idA, partyName: 'Customer A', ref: 'INV-A1' });
    await arSale(db, { date: '2026-02-01', amountUsdCents: 20000, partyId: idA, partyName: 'Customer A', ref: 'INV-A2' });
    await arSale(db, { date: '2026-03-15', amountUsdCents: 30000, partyId: idA, partyName: 'Customer A', ref: 'INV-A3' });
    await arSale(db, { date: '2026-04-05', amountUsdCents: 40000, partyId: idA, partyName: 'Customer A', ref: 'INV-A4' });
    await arSettlement(db, { date: '2026-03-20', amountUsdCents: 25000, partyId: idA, partyName: 'Customer A', ref: 'PAY-A1' });
    await arSale(db, { date: '2026-04-02', amountUsdCents: 1000, partyId: null, partyName: '  customer a  ', ref: 'INV-UNTAGGED' });
    await arSale(db, { date: '2026-04-11', amountUsdCents: 99999, partyId: idA, partyName: 'Customer A', ref: 'INV-FUTURE' });

    // Customer B: open invoice + a voided invoice (excluded).
    await arSale(db, { date: '2026-04-01', amountUsdCents: 8000, partyId: idB, partyName: 'Customer B', ref: 'INV-B1' });
    const voidedEntry = await arSale(db, { date: '2026-04-02', amountUsdCents: 9999, partyId: idB, partyName: 'Customer B', ref: 'INV-B-VOID' });
    await reverseEntry(db, voidedEntry, { date: '2026-04-03', reason: 'void test' });

    // Customer C: invoice fully covered with an extra advance (party omitted).
    await arSale(db, { date: '2026-04-01', amountUsdCents: 5000, partyId: idC, partyName: 'Customer C', ref: 'INV-C1' });
    await arSettlement(db, { date: '2026-04-05', amountUsdCents: 12000, partyId: idC, partyName: 'Customer C', ref: 'PAY-C1' });

    // Unnamed AR line: grouped under the null party row so totals reconcile.
    await postEntry(db, {
      date: '2026-04-01',
      description: 'Walk-in charge',
      sourceRef: 'WALK-1',
      lines: [
        { systemKey: 'ar', debitUsdCents: 3000 },
        { systemKey: 'sales_revenue', creditUsdCents: 3000 },
      ],
    });

    const result = await computeAging(db, { partyType: 'customer', asOf });

    expect(result.partyType).toBe('customer');
    expect(result.asOf).toBe(asOf);
    expect(result.parties.map((party) => party.partyName)).toEqual([
      'Customer A',
      'Customer B',
      null,
    ]);

    const partyA = result.parties[0];
    expect(partyA).toMatchObject({
      partyId: idA,
      partyName: 'Customer A',
      phone: '0999000001',
      paymentTermDays: 30,
      creditLimitUsdCents: 100000,
      totalUsdCents: 76000,
      buckets: { current: 71000, d1_30: 0, d31_60: 5000, d61_90: 0, d90plus: 0 },
    });
    expect(partyA.documents.map((doc) => doc.ref)).toEqual([
      'INV-A2',
      'INV-A3',
      'INV-UNTAGGED',
      'INV-A4',
    ]);
    expect(partyA.documents[0]).toMatchObject({
      date: '2026-02-01',
      dueDate: '2026-03-03',
      originalUsdCents: 20000,
      outstandingUsdCents: 5000,
      daysOverdue: 38,
      bucket: 'd31_60',
      sourceType: 'manual',
    });
    expect(partyA.documents[0].entryNo).toMatch(/^JE-/);
    expect(partyA.documents[1]).toMatchObject({
      date: '2026-03-15',
      dueDate: '2026-04-14',
      originalUsdCents: 30000,
      outstandingUsdCents: 30000,
      daysOverdue: -4,
      bucket: 'current',
    });
    expect(partyA.documents[2]).toMatchObject({
      date: '2026-04-02',
      dueDate: '2026-05-02',
      originalUsdCents: 1000,
      outstandingUsdCents: 1000,
      daysOverdue: -22,
      bucket: 'current',
    });
    expect(partyA.documents[3]).toMatchObject({
      date: '2026-04-05',
      dueDate: '2026-05-05',
      originalUsdCents: 40000,
      outstandingUsdCents: 40000,
      daysOverdue: -25,
      bucket: 'current',
    });

    const partyB = result.parties[1];
    expect(partyB).toMatchObject({
      partyId: idB,
      partyName: 'Customer B',
      paymentTermDays: 0,
      creditLimitUsdCents: 5000,
      totalUsdCents: 8000,
      buckets: { current: 0, d1_30: 8000, d31_60: 0, d61_90: 0, d90plus: 0 },
    });
    expect(partyB.documents).toHaveLength(1);
    expect(partyB.documents[0]).toMatchObject({
      ref: 'INV-B1',
      date: '2026-04-01',
      dueDate: '2026-04-01',
      daysOverdue: 9,
      bucket: 'd1_30',
    });

    const unnamed = result.parties[2];
    expect(unnamed).toMatchObject({
      partyId: null,
      partyName: null,
      phone: null,
      paymentTermDays: 0,
      creditLimitUsdCents: null,
      totalUsdCents: 3000,
      buckets: { current: 0, d1_30: 3000, d31_60: 0, d61_90: 0, d90plus: 0 },
    });

    expect(result.totals).toEqual({
      current: 71000,
      d1_30: 11000,
      d31_60: 5000,
      d61_90: 0,
      d90plus: 0,
      totalUsdCents: 87000,
    });
    // AR ledger: A 76000 + B 8000 + C -7000 + unnamed 3000 = 80000.
    expect(result.ledgerTotalUsdCents).toBe(80000);
    expect(result.differenceUsdCents).toBe(-7000);
    expect(result.creditBalanceUsdCents).toBe(7000);

    // Handler: same result and strict query validation.
    const okRes = await agingHandler.onRequestGet(
      ctx(db, new Request(`http://localhost/api/accounting/aging?partyType=customer&asOf=${asOf}`)),
    );
    expect(okRes.status).toBe(200);
    expect(await readJson(okRes)).toEqual(result);

    const missingType = await agingHandler.onRequestGet(
      ctx(db, new Request('http://localhost/api/accounting/aging')),
    );
    expect(missingType.status).toBe(422);
    expect((await readJson<{ error: { code: string } }>(missingType)).error.code).toBe('VALIDATION_ERROR');

    const badType = await agingHandler.onRequestGet(
      ctx(db, new Request('http://localhost/api/accounting/aging?partyType=other')),
    );
    expect(badType.status).toBe(422);

    const badDate = await agingHandler.onRequestGet(
      ctx(db, new Request('http://localhost/api/accounting/aging?partyType=customer&asOf=2026-02-30')),
    );
    expect(badDate.status).toBe(422);
    expect((await readJson<{ error: { code: string; details: { field: string } } }>(badDate)).error.details.field).toBe('asOf');

    const defaultDateRes = await agingHandler.onRequestGet(
      ctx(db, new Request('http://localhost/api/accounting/aging?partyType=supplier')),
    );
    expect(defaultDateRes.status).toBe(200);
    const defaultDateBody = await readJson<{ asOf: string }>(defaultDateRes);
    const today = businessDateInTz(new Date(), await storeTimezone(db));
    expect(defaultDateBody.asOf).toBe(today);
  });

  it('handles supplier payables, terms and supplier advances', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const supplierS = await createSupplier(db, {
      name: 'Supplier S',
      phone: '0995111222',
      paymentTermDays: 15,
    });
    expect(supplierS).toMatchObject({ paymentTermDays: 15 });
    const supplierT = await createSupplier(db, { name: 'Supplier T' });
    expect(supplierT).toMatchObject({ paymentTermDays: 0 });

    const idS = Number(supplierS.id);
    const idT = Number(supplierT.id);

    await apPurchase(db, { date: '2026-03-01', amountUsdCents: 15000, partyId: idS, partyName: 'Supplier S', ref: 'PUR-S1' });
    await apPurchase(db, { date: '2026-04-01', amountUsdCents: 7000, partyId: idS, partyName: 'Supplier S', ref: 'PUR-S2' });
    await apSettlement(db, { date: '2026-03-20', amountUsdCents: 5000, partyId: idS, partyName: 'Supplier S', ref: 'SPAY-S1' });

    await apPurchase(db, { date: '2026-04-01', amountUsdCents: 4000, partyId: idT, partyName: 'Supplier T', ref: 'PUR-T1' });
    await apSettlement(db, { date: '2026-04-02', amountUsdCents: 6000, partyId: idT, partyName: 'Supplier T', ref: 'SPAY-T1' });

    const asOf = '2026-04-10';
    const result = await computeAging(db, { partyType: 'supplier', asOf });
    expect(result.partyType).toBe('supplier');
    expect(result.parties.map((party) => party.partyName)).toEqual(['Supplier S']);

    const partyS = result.parties[0];
    expect(partyS).toMatchObject({
      partyId: idS,
      phone: '0995111222',
      paymentTermDays: 15,
      creditLimitUsdCents: null,
      totalUsdCents: 17000,
      buckets: { current: 7000, d1_30: 10000, d31_60: 0, d61_90: 0, d90plus: 0 },
    });
    expect(partyS.documents.map((doc) => doc.ref)).toEqual(['PUR-S1', 'PUR-S2']);
    expect(partyS.documents[0]).toMatchObject({
      date: '2026-03-01',
      dueDate: '2026-03-16',
      originalUsdCents: 15000,
      outstandingUsdCents: 10000,
      daysOverdue: 25,
      bucket: 'd1_30',
    });
    expect(partyS.documents[1]).toMatchObject({
      date: '2026-04-01',
      dueDate: '2026-04-16',
      originalUsdCents: 7000,
      outstandingUsdCents: 7000,
      daysOverdue: -6,
      bucket: 'current',
    });

    // AP ledger (credit − debit): S 17000 + T -2000 = 15000.
    expect(result.totals).toEqual({
      current: 7000,
      d1_30: 10000,
      d31_60: 0,
      d61_90: 0,
      d90plus: 0,
      totalUsdCents: 17000,
    });
    expect(result.ledgerTotalUsdCents).toBe(15000);
    expect(result.differenceUsdCents).toBe(-2000);
    expect(result.creditBalanceUsdCents).toBe(2000);

    const handlerRes = await agingHandler.onRequestGet(
      ctx(db, new Request(`http://localhost/api/accounting/aging?partyType=supplier&asOf=${asOf}`)),
    );
    expect(handlerRes.status).toBe(200);
    expect(await readJson(handlerRes)).toEqual(result);
  });

  it('classifies exact bucket boundaries (0, 1, 30, 31, 60, 61, 90, 91) and future due dates', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const customer = await createCustomer(db, { name: 'Boundary Co', paymentTermDays: 0 });
    const customerTerm = await createCustomer(db, { name: 'Term Co', paymentTermDays: 30 });
    const id = Number(customer.id);
    const idTerm = Number(customerTerm.id);
    const asOf = '2026-06-01';

    const cases: Array<{ overdueDays: number; amount: number; bucket: string }> = [
      { overdueDays: 0, amount: 100, bucket: 'current' },
      { overdueDays: 1, amount: 200, bucket: 'd1_30' },
      { overdueDays: 30, amount: 300, bucket: 'd1_30' },
      { overdueDays: 31, amount: 400, bucket: 'd31_60' },
      { overdueDays: 60, amount: 500, bucket: 'd31_60' },
      { overdueDays: 61, amount: 600, bucket: 'd61_90' },
      { overdueDays: 90, amount: 700, bucket: 'd61_90' },
      { overdueDays: 91, amount: 800, bucket: 'd90plus' },
    ];
    for (const item of cases) {
      await arSale(db, {
        date: addDaysUtc(asOf, -item.overdueDays),
        amountUsdCents: item.amount,
        partyId: id,
        partyName: 'Boundary Co',
        ref: `B-${item.overdueDays}`,
      });
    }
    // Issued on asOf with 30-day terms: due in the future → not due.
    await arSale(db, {
      date: asOf,
      amountUsdCents: 900,
      partyId: idTerm,
      partyName: 'Term Co',
      ref: 'FUTURE-DUE',
    });

    const result = await computeAging(db, { partyType: 'customer', asOf });
    const boundary = result.parties.find((party) => party.partyId === id);
    expect(boundary).toBeTruthy();
    for (const item of cases) {
      const doc = boundary?.documents.find((entry) => entry.originalUsdCents === item.amount);
      expect(doc, `amount ${item.amount}`).toBeTruthy();
      expect(doc?.bucket).toBe(item.bucket);
      expect(doc?.daysOverdue).toBe(item.overdueDays);
      expect(doc?.dueDate).toBe(addDaysUtc(asOf, -item.overdueDays));
    }
    const future = result.parties.find((party) => party.partyId === idTerm);
    expect(future?.documents[0]).toMatchObject({
      dueDate: '2026-07-01',
      daysOverdue: -30,
      bucket: 'current',
    });
    expect(result.differenceUsdCents).toBe(0);
  });
});

describe('credit terms & credit limit enforcement', () => {
  it('validates term/limit inputs and enforces the customer credit limit atomically', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    // Validation: terms outside 0..365 and negative limits are rejected.
    const badCustomer = await customersApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/customers', 'POST', {
        name: 'Bad Terms',
        paymentTermDays: 400,
      })),
    );
    expect(badCustomer.status).toBeGreaterThanOrEqual(400);
    expect(badCustomer.status).toBeLessThan(500);

    const badLimit = await customersApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/customers', 'POST', {
        name: 'Bad Limit',
        creditLimitUsdCents: -1,
      })),
    );
    expect(badLimit.status).toBeGreaterThanOrEqual(400);
    expect(badLimit.status).toBeLessThan(500);

    const badSupplier = await suppliersApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/suppliers', 'POST', {
        name: 'Bad Supplier Term',
        paymentTermDays: 366,
      })),
    );
    expect(badSupplier.status).toBeGreaterThanOrEqual(400);
    expect(badSupplier.status).toBeLessThan(500);

    // Seed product + open shift.
    const productResult = await db
      .prepare(
        `INSERT INTO products (sku, name_en, name_ar, cost_usd_cents, on_hand,
                               unit, base_unit, active)
         VALUES ('LIMIT-1', 'Widget', 'أداة', 1000, 100, 'piece', 'piece', 1)`,
      )
      .run();
    const productId = Number(productResult.meta.last_row_id);

    const opened = await shiftsRequest(
      ctx(db, jsonRequest('http://localhost/api/shifts/open', 'POST', {
        floats: { USD: 0, TL: 0, SYP: 0 },
      })),
    );
    expect(opened.status).toBe(201);

    const customer = await createCustomer(db, {
      name: 'Credit Customer',
      creditLimitUsdCents: 5000,
      paymentTermDays: 30,
    });
    const customerId = Number(customer.id);

    const creditSale = (clientRequestId: string, amountMinor: number) => ({
      clientRequestId,
      lines: [{ productId, qty: 1, unitPriceMinor: amountMinor }],
      paymentCurrency: 'USD',
      customerId,
      payments: [{ method: 'credit', amountMinor }],
    });

    // 6000 > 5000 limit → rejected with details and zero writes.
    const exceeded = await salesApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/sales', 'POST', creditSale('limit-1', 6000))),
    );
    expect(exceeded.status).toBe(422);
    const exceededBody = await readJson<{
      error: {
        code: string;
        details: {
          creditLimitUsdCents: number;
          currentBalanceUsdCents: number;
          newBalanceUsdCents: number;
          customerId: number;
        };
      };
    }>(exceeded);
    expect(exceededBody.error.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(exceededBody.error.details).toEqual({
      creditLimitUsdCents: 5000,
      currentBalanceUsdCents: 0,
      newBalanceUsdCents: 6000,
      customerId,
    });
    const salesCountAfterReject = await db
      .prepare('SELECT COUNT(*) AS n FROM sales')
      .bind()
      .first<{ n: number }>();
    expect(Number(salesCountAfterReject?.n ?? 0)).toBe(0);
    const stockAfterReject = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number }>();
    expect(Number(stockAfterReject?.on_hand)).toBe(100);
    const entriesAfterReject = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(entriesAfterReject?.n ?? 0)).toBe(0);

    // Within the limit succeeds and posts the AR balance.
    const firstRes = await salesApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/sales', 'POST', creditSale('limit-2', 4000))),
    );
    expect(firstRes.status).toBe(201);
    const firstSale = await readJson<{ id: number }>(firstRes);
    const arRow = await db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS balance
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE a.system_key = 'ar' AND e.voided_by_entry_id IS NULL
            AND e.reverses_entry_id IS NULL`,
      )
      .bind()
      .first<{ balance: number }>();
    expect(Number(arRow?.balance ?? 0)).toBe(4000);

    // Replay of the successful request returns the original even at the limit.
    const replayRes = await salesApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/sales', 'POST', creditSale('limit-2', 4000))),
    );
    expect(replayRes.status).toBe(200);
    expect((await readJson<{ id: number }>(replayRes)).id).toBe(firstSale.id);

    // 4000 current ledger + 2000 new = 6000 > 5000 → rejected.
    const secondExceeded = await salesApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/sales', 'POST', creditSale('limit-3', 2000))),
    );
    expect(secondExceeded.status).toBe(422);
    const secondBody = await readJson<{
      error: { code: string; details: Record<string, unknown> };
    }>(secondExceeded);
    expect(secondBody.error.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(secondBody.error.details).toEqual({
      creditLimitUsdCents: 5000,
      currentBalanceUsdCents: 4000,
      newBalanceUsdCents: 6000,
      customerId,
    });
    const salesCount = await db
      .prepare('SELECT COUNT(*) AS n FROM sales')
      .bind()
      .first<{ n: number }>();
    expect(Number(salesCount?.n ?? 0)).toBe(1);

    // Limit 0 means unlimited; null also means unlimited.
    const clearedToZero = await customersApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/customers/${customerId}`, 'PATCH', {
          creditLimitUsdCents: 0,
          paymentTermDays: 10,
        }),
        { id: String(customerId) },
      ),
    );
    expect(clearedToZero.status).toBe(200);
    expect(await readJson(clearedToZero)).toMatchObject({
      creditLimitUsdCents: 0,
      paymentTermDays: 10,
    });

    const unlimitedZero = await salesApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/sales', 'POST', creditSale('limit-4', 8000))),
    );
    expect(unlimitedZero.status).toBe(201);

    const clearedToNull = await customersApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/customers/${customerId}`, 'PATCH', {
          creditLimitUsdCents: null,
        }),
        { id: String(customerId) },
      ),
    );
    expect(clearedToNull.status).toBe(200);
    expect(await readJson(clearedToNull)).toMatchObject({
      creditLimitUsdCents: null,
      paymentTermDays: 10,
    });

    const unlimitedNull = await salesApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/sales', 'POST', creditSale('limit-5', 9000))),
    );
    expect(unlimitedNull.status).toBe(201);

    // Supplier payment term patch preserves/updates the column.
    const supplier = await createSupplier(db, { name: 'Terms Supplier', paymentTermDays: 20 });
    const supplierId = Number(supplier.id);
    const patched = await suppliersApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/suppliers/${supplierId}`, 'PATCH', {
          paymentTermDays: 45,
        }),
        { id: String(supplierId) },
      ),
    );
    expect(patched.status).toBe(200);
    expect(await readJson(patched)).toMatchObject({ paymentTermDays: 45 });
  });
});

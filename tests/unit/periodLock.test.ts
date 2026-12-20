// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccountingError,
  assertPeriodOpen,
  createJournalEntry,
  reverseEntry,
  systemAccountId,
} from '../../server/accounting/posting';
import { getActivePeriodLock, isDateLocked } from '../../server/accounting/periodLock';
import * as closingApi from '../../server/api/accountingClosing';
import * as journalApi from '../../server/api/accountingJournal';
import * as periodLockApi from '../../server/api/accountingPeriodLock';
import * as vouchersApi from '../../server/api/accountingVouchers';
import { onRequestPost as salesPost } from '../../server/api/sales';
import { onRequestPost as expensePost } from '../../server/api/expenses';
import { onRequestPost as cashMovementPost } from '../../server/api/cashMovements';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const BASE = 'http://localhost';

interface TestActor {
  email: string;
  username: string;
  source: 'password';
  role: 'manager';
  permissions: string[];
  userId: number;
}

const MANAGER: TestActor = {
  email: 'manager1',
  username: 'manager1',
  source: 'password',
  role: 'manager',
  permissions: ['accounting_view', 'accounting_manage'],
  userId: 2,
};

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor: MANAGER } };
}

function saleCtx(db: DatabaseHandle, request: Request) {
  return { request, env: { DB: db }, params: {}, data: { actor: MANAGER } };
}

async function freshDb(): Promise<DatabaseHandle> {
  const handle = await createMigratedDb();
  open.push(handle);
  return handle.db;
}

async function today(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function count(db: DatabaseHandle, table: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
    .bind()
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

async function errorOf(response: Response): Promise<ErrorBody['error']> {
  return (await readJson<ErrorBody>(response)).error;
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

async function expectPeriodLocked(
  promise: Promise<unknown>,
  expected: Record<string, unknown>,
): Promise<AccountingError> {
  const caught = await captureError(promise);
  expect(caught).toBeInstanceOf(AccountingError);
  const error = caught as AccountingError;
  expect(error.code).toBe('PERIOD_LOCKED');
  expect(error.status).toBe(423);
  expect(error.message).toBe('Accounting period is locked');
  expect(error.details).toMatchObject(expected);
  return error;
}

function manualBody(entryDate: string, description: string, cashId: number, capitalId: number) {
  return {
    entryDate,
    description,
    lines: [
      { accountId: cashId, debitUsdCents: 100 },
      { accountId: capitalId, creditUsdCents: 100 },
    ],
  };
}

describe('period lock core', () => {
  it('derives the active lock from fiscal_closings and guards posting/reversal', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const year = Number(todayDate.slice(0, 4));
    const lockDate = todayDate > `${year}-06-30` ? `${year}-06-30` : todayDate;
    const openDate = addDays(lockDate, 1);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');

    expect(await getActivePeriodLock(db)).toBeNull();
    expect(isDateLocked(null, lockDate)).toBe(false);
    await expect(assertPeriodOpen(db, lockDate)).resolves.toBeUndefined();

    // Entries used as closing references / reversal targets.
    const closingEntry = await createJournalEntry(db, {
      entryDate: lockDate,
      description: 'closing reference entry',
      lines: [
        { accountId: cashId, debitUsdCents: 1000 },
        { accountId: capitalId, creditUsdCents: 1000 },
      ],
    });
    const lockedManual = await createJournalEntry(db, {
      entryDate: lockDate,
      description: 'locked manual entry',
      lines: [
        { accountId: cashId, debitUsdCents: 200 },
        { accountId: capitalId, creditUsdCents: 200 },
      ],
    });
    const openEntry = await createJournalEntry(db, {
      entryDate: openDate,
      description: 'open entry',
      lines: [
        { accountId: cashId, debitUsdCents: 300 },
        { accountId: capitalId, creditUsdCents: 300 },
      ],
    });

    const closingId = await insertRow(db, 'fiscal_closings', {
      fiscal_year: year,
      from_date: `${year}-01-01`,
      to_date: lockDate,
      entry_id: closingEntry.id,
      net_income_usd_cents: 0,
      revenue_total_usd_cents: 0,
      expense_total_usd_cents: 0,
      status: 'active',
    });

    const lock = await getActivePeriodLock(db);
    expect(lock).toEqual({
      closingId,
      fiscalYear: year,
      fromDate: `${year}-01-01`,
      toDate: lockDate,
    });
    expect(isDateLocked(lock, lockDate)).toBe(true);
    expect(isDateLocked(lock, `${year}-01-01`)).toBe(true);
    expect(isDateLocked(lock, openDate)).toBe(false);

    const expected = {
      date: lockDate,
      lockedThrough: lockDate,
      closingId,
      fiscalYear: year,
    };
    await expectPeriodLocked(assertPeriodOpen(db, lockDate), expected);
    await expect(assertPeriodOpen(db, lockDate, { ignorePeriodLock: true })).resolves.toBeUndefined();

    await expectPeriodLocked(
      createJournalEntry(db, {
        entryDate: lockDate,
        description: 'backdated journal',
        lines: [
          { accountId: cashId, debitUsdCents: 100 },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      }),
      expected,
    );

    // A date after lockedThrough still posts.
    const allowed = await createJournalEntry(db, {
      entryDate: openDate,
      description: 'open period journal',
      lines: [
        { accountId: cashId, debitUsdCents: 150 },
        { accountId: capitalId, creditUsdCents: 150 },
      ],
    });
    expect(allowed.id).toBeGreaterThan(0);

    // Reversing an entry whose original date is locked is blocked.
    await expectPeriodLocked(reverseEntry(db, lockedManual.id), { date: lockDate });
    const reversedLocked = await reverseEntry(db, lockedManual.id, { ignorePeriodLock: true });
    expect(reversedLocked).not.toBeNull();

    // Reversal date in the locked range is blocked even when the original is open.
    await expectPeriodLocked(reverseEntry(db, openEntry.id, { date: lockDate }), {
      date: lockDate,
    });
    await expect(reverseEntry(db, openEntry.id, { date: openDate })).resolves.toBeTypeOf('number');
  });

  it('picks the active closing with the maximum to_date (ties: latest id)', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const year = Number(todayDate.slice(0, 4));
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');

    const entryA = await createJournalEntry(db, {
      entryDate: `${year - 1}-12-31`,
      description: 'closing A reference',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: capitalId, creditUsdCents: 100 },
      ],
    });
    const entryB = await createJournalEntry(db, {
      entryDate: `${year}-01-31`,
      description: 'closing B reference',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: capitalId, creditUsdCents: 100 },
      ],
    });

    await insertRow(db, 'fiscal_closings', {
      fiscal_year: year - 1,
      from_date: `${year - 1}-01-01`,
      to_date: `${year - 1}-12-31`,
      entry_id: entryA.id,
      net_income_usd_cents: 0,
      revenue_total_usd_cents: 0,
      expense_total_usd_cents: 0,
      status: 'active',
    });
    const laterId = await insertRow(db, 'fiscal_closings', {
      fiscal_year: year,
      from_date: `${year}-01-01`,
      to_date: `${year}-01-31`,
      entry_id: entryB.id,
      net_income_usd_cents: 0,
      revenue_total_usd_cents: 0,
      expense_total_usd_cents: 0,
      status: 'active',
    });

    const lock = await getActivePeriodLock(db);
    expect(lock).toMatchObject({
      closingId: laterId,
      fiscalYear: year,
      toDate: `${year}-01-31`,
    });
  });
});

describe('period lock handler guards', () => {
  it('blocks locked writes and allows closing reversal to reopen the period', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const year = Number(todayDate.slice(0, 4));
    const from = `${year}-01-01`;
    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');
    const capitalId = await systemAccountId(db, 'capital');

    // Revenue entry today, then close the current year through today.
    await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'sale for closing',
      lines: [
        { accountId: cashId, debitUsdCents: 10000 },
        { accountId: revenueId, creditUsdCents: 10000 },
      ],
    });

    const createClosing = await closingApi.onRequestCreate(
      ctx(
        db,
        jsonRequest(`${BASE}/api/accounting/closing`, 'POST', {
          year,
          to: todayDate,
          clientRequestId: 'lock-close-1',
        }),
      ),
    );
    expect(createClosing.status).toBe(201);
    const closing = await readJson<{ id: number; entryId: number; status: string }>(createClosing);
    expect(closing.status).toBe('active');

    // GET period-lock reports the active closing.
    const lockResponse = await periodLockApi.onRequestGet(
      ctx(db, new Request(`${BASE}/api/accounting/period-lock`, { method: 'GET' })),
    );
    expect(lockResponse.status).toBe(200);
    expect(await readJson(lockResponse)).toEqual({
      locked: true,
      lockedThrough: todayDate,
      closingId: closing.id,
      fiscalYear: year,
    });

    const expectedDetails = {
      date: todayDate,
      lockedThrough: todayDate,
      closingId: closing.id,
      fiscalYear: year,
    };

    // Manual journal POST blocked, no row inserted.
    const journalRes = await journalApi.onRequestPost(
      ctx(
        db,
        jsonRequest(
          `${BASE}/api/accounting/journal`,
          'POST',
          manualBody(todayDate, 'locked manual', cashId, capitalId),
        ),
      ),
    );
    expect(journalRes.status).toBe(423);
    const journalError = await errorOf(journalRes);
    expect(journalError.code).toBe('PERIOD_LOCKED');
    expect(journalError.details).toMatchObject(expectedDetails);
    const manualCount = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries WHERE description = ?')
      .bind('locked manual')
      .first<{ n: number }>();
    expect(Number(manualCount?.n ?? 0)).toBe(0);

    // Sales POST with store-today business date is blocked and writes nothing.
    const salesBefore = await count(db, 'sales');
    const saleRes = await salesPost(
      saleCtx(
        db,
        jsonRequest(`${BASE}/api/sales`, 'POST', {
          clientRequestId: 'locked-sale-1',
          lines: [{ productId: 1, qty: 1, unitPriceMinor: 6000 }],
          paymentMethod: 'cash',
          paymentCurrency: 'USD',
          tenderedMinor: 7000,
        }),
      ),
    );
    expect(saleRes.status).toBe(423);
    expect((await errorOf(saleRes)).code).toBe('PERIOD_LOCKED');
    expect(await count(db, 'sales')).toBe(salesBefore);

    // Voucher POST blocked and no voucher row inserted.
    const vouchersBefore = await count(db, 'vouchers');
    const voucherRes = await vouchersApi.onRequestCreate(
      ctx(
        db,
        jsonRequest(`${BASE}/api/accounting/vouchers`, 'POST', {
          kind: 'receipt',
          voucherDate: todayDate,
          partyType: 'other',
          partyName: 'Walk-in',
          contraAccountId: capitalId,
          method: 'card',
          currency: 'USD',
          amountMinor: 5000,
          description: 'locked voucher',
          clientRequestId: 'locked-voucher-1',
        }),
      ),
    );
    expect(voucherRes.status).toBe(423);
    expect((await errorOf(voucherRes)).code).toBe('PERIOD_LOCKED');
    expect(await count(db, 'vouchers')).toBe(vouchersBefore);

    // Expense POST blocked before any expense row is written.
    const expensesBefore = await count(db, 'expenses');
    const expenseRes = await expensePost({
      request: jsonRequest(`${BASE}/api/expenses`, 'POST', {
        clientRequestId: 'locked-expense-1',
        category: 'rent',
        amountMinor: 500,
        currency: 'USD',
        paymentMethod: 'cash',
      }),
      env: { DB: db },
      params: {},
      data: { actor: MANAGER },
    });
    expect(expenseRes.status).toBe(423);
    expect((await errorOf(expenseRes)).code).toBe('PERIOD_LOCKED');
    expect(await count(db, 'expenses')).toBe(expensesBefore);

    // Cash movement POST blocked before any movement row is written.
    const movementsBefore = await count(db, 'cash_movements');
    const movementRes = await cashMovementPost({
      request: jsonRequest(`${BASE}/api/cash-movements`, 'POST', {
        clientRequestId: 'locked-movement-1',
        kind: 'pay_in',
        currency: 'USD',
        amountMinor: 1000,
        reason: 'top up',
      }),
      env: { DB: db },
      data: { actor: MANAGER },
    });
    expect(movementRes.status).toBe(423);
    expect((await errorOf(movementRes)).code).toBe('PERIOD_LOCKED');
    expect(await count(db, 'cash_movements')).toBe(movementsBefore);

    // Closing reversal is allowed despite today being locked (reopens period).
    const reverseRes = await closingApi.onRequestReverse(
      ctx(
        db,
        jsonRequest(`${BASE}/api/accounting/closing/${closing.id}/reverse`, 'POST', {}),
        { id: String(closing.id) },
      ),
    );
    expect(reverseRes.status).toBe(200);
    expect((await readJson<{ status: string }>(reverseRes)).status).toBe('reversed');

    const lockAfter = await periodLockApi.onRequestGet(
      ctx(db, new Request(`${BASE}/api/accounting/period-lock`, { method: 'GET' })),
    );
    expect(await readJson(lockAfter)).toEqual({
      locked: false,
      lockedThrough: null,
      closingId: null,
      fiscalYear: null,
    });

    // With the lock gone, posting on today works again.
    const journalAfter = await journalApi.onRequestPost(
      ctx(
        db,
        jsonRequest(
          `${BASE}/api/accounting/journal`,
          'POST',
          manualBody(todayDate, 'after reopen', cashId, capitalId),
        ),
      ),
    );
    expect(journalAfter.status).toBe(201);

    // A closing for a later open period can be created again after reopening.
    const reclose = await closingApi.onRequestCreate(
      ctx(
        db,
        jsonRequest(`${BASE}/api/accounting/closing`, 'POST', {
          year,
          to: todayDate,
          clientRequestId: 'lock-close-2',
        }),
      ),
    );
    expect(reclose.status).toBe(201);
    expect(from).toBe(`${year}-01-01`);
  });
});

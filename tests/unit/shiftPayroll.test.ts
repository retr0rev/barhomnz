// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeExpectedFromRows,
  computeShiftTotals,
  type ShiftMathDb,
  type ShiftMathPaymentRow,
  type ShiftMathPayrollRow,
} from '../../server/api/_lib/shiftMath';
import * as shiftsApi from '../../server/api/shifts';
import { todayStoreDate } from '../../server/accounting/posting';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const row = (
  method: ShiftMathPaymentRow['method'],
  currency: ShiftMathPaymentRow['currency'],
  totalDueMinor: number,
): ShiftMathPaymentRow => ({ method, currency, totalDueMinor });

const payrollRow = (method: string, amountMinor: number): ShiftMathPayrollRow => ({
  method,
  amountMinor,
});

describe('computeExpectedFromRows — payroll rows (v5.0)', () => {
  it('subtracts USD cash / ShamCash payroll and ignores card / wallet', () => {
    const buckets = computeExpectedFromRows({
      floats: { USD: 10000, TL: 0, SYP: 0 },
      sales: [row('cash', 'USD', 2500), row('shamcash', 'USD', 5000)],
      refunds: [],
      payroll: [
        payrollRow('cash', 1000),
        payrollRow('shamcash', 400),
        payrollRow('card', 999),
        payrollRow('wallet', 888),
      ],
    });
    expect(buckets).toEqual({
      USD: { expectedCash: 10000 + 2500 - 1000, expectedShamCash: 5000 - 400 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('keeps legacy results identical when payroll is omitted or empty', () => {
    const base = {
      floats: { USD: 10000, TL: 100000, SYP: 50000 },
      sales: [
        row('cash', 'USD', 2500),
        row('shamcash', 'USD', 1200),
        row('cash', 'TL', 100000),
        row('shamcash', 'SYP', 20000),
      ],
      refunds: [row('cash', 'USD', 500), row('shamcash', 'SYP', 3000)],
    };
    const legacy = computeExpectedFromRows(base);
    expect(computeExpectedFromRows({ ...base, payroll: [] })).toEqual(legacy);
    expect(legacy).toEqual({
      USD: { expectedCash: 12000, expectedShamCash: 1200 },
      TL: { expectedCash: 200000, expectedShamCash: 0 },
      SYP: { expectedCash: 50000, expectedShamCash: 17000 },
    });
  });

  it('never clamps payroll deductions at zero', () => {
    expect(
      computeExpectedFromRows({
        floats: { USD: 100, TL: 0, SYP: 0 },
        sales: [],
        refunds: [],
        payroll: [payrollRow('cash', 500), payrollRow('shamcash', 700)],
      }),
    ).toEqual({
      USD: { expectedCash: -400, expectedShamCash: -700 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('rejects negative amounts and unknown payroll methods', () => {
    const base = { floats: { USD: 0, TL: 0, SYP: 0 }, sales: [], refunds: [] };
    expect(() =>
      computeExpectedFromRows({ ...base, payroll: [payrollRow('cash', -1)] }),
    ).toThrow(/non-negative/);
    expect(() =>
      computeExpectedFromRows({ ...base, payroll: [payrollRow('cheque', 10)] }),
    ).toThrow(/Unknown payroll method/);
  });
});

interface FakeStatement {
  bind(...values: unknown[]): FakeStatement;
  all(): Promise<{ results: unknown[] }>;
  first(): Promise<unknown>;
}

function fakeDb(rowsFor: (query: string) => unknown[]): {
  db: ShiftMathDb;
  queries: string[];
} {
  const queries: string[] = [];
  const db: ShiftMathDb = {
    prepare(query: string): FakeStatement {
      const statement: FakeStatement = {
        bind(..._values: unknown[]) {
          return statement;
        },
        async all() {
          queries.push(query);
          return { results: rowsFor(query) };
        },
        async first() {
          queries.push(query);
          return rowsFor(query)[0] ?? null;
        },
      };
      return statement;
    },
  };
  return { db, queries };
}

describe('computeShiftTotals — posted payroll runs (v5.0)', () => {
  it('loads posted USD payroll rows for the shift and ignores card/wallet', async () => {
    const { db, queries } = fakeDb((query) => {
      if (query.includes('shift_currency_totals')) {
        return [{ currency: 'USD', opening_float_minor: 10000 }];
      }
      if (query.includes('FROM sale_payments sp')) return [];
      if (query.includes('FROM refunds')) return [];
      if (query.includes('FROM expenses')) return [];
      if (query.includes('FROM cash_movements')) return [];
      if (query.includes('FROM vouchers')) return [];
      if (query.includes('FROM supplier_payments')) return [];
      if (query.includes('FROM payroll_runs')) {
        return [
          { payment_method: 'cash', net_usd_cents: 1200 },
          { payment_method: 'shamcash', net_usd_cents: 300 },
          { payment_method: 'card', net_usd_cents: 999 },
          { payment_method: 'wallet', net_usd_cents: 888 },
        ];
      }
      throw new Error(`unexpected query: ${query}`);
    });

    const buckets = await computeShiftTotals(db, 11);
    expect(buckets).toEqual({
      USD: { expectedCash: 10000 - 1200, expectedShamCash: -300 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });

    const payrollQuery = queries.find((query) => query.includes('FROM payroll_runs'));
    expect(payrollQuery).toBeDefined();
    expect(payrollQuery).toContain('shift_id = ?');
    expect(payrollQuery).toContain("status = 'posted'");
  });

  it('degrades to no payroll rows on pre-0021 fixtures (no such table)', async () => {
    const { db } = fakeDb((query) => {
      if (query.includes('shift_currency_totals')) {
        return [{ currency: 'USD', opening_float_minor: 500 }];
      }
      if (query.includes('FROM sale_payments sp')) return [];
      if (query.includes('FROM refunds')) return [];
      if (query.includes('FROM expenses')) return [];
      if (query.includes('FROM cash_movements')) return [];
      if (query.includes('FROM vouchers')) return [];
      if (query.includes('FROM supplier_payments')) return [];
      if (query.includes('FROM payroll_runs')) {
        throw new Error('no such table: payroll_runs');
      }
      throw new Error(`unexpected query: ${query}`);
    });

    const buckets = await computeShiftTotals(db, 4);
    expect(buckets.USD).toEqual({ expectedCash: 500, expectedShamCash: 0 });
  });

  it('includes only posted payroll runs attached to the requested shift', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const today = await todayStoreDate(db);

    const shiftCtx = (request: Request, params: Record<string, string> = {}) => ({
      request,
      env: { DB: db },
      params,
      data: { actor: { email: 'tester', source: 'password' as const } },
    });

    // Shift 1 (will be closed but its payroll history must still reconcile).
    const open1 = await shiftsApi.onRequest(
      shiftCtx(
        jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', {
          floats: { USD: 10000, TL: 0, SYP: 0 },
        }),
      ),
    );
    expect(open1.status).toBe(201);
    const shift1 = (await open1.json()) as { id: number };

    const close1 = await shiftsApi.onRequest(
      shiftCtx(
        jsonRequest(`http://127.0.0.1/api/shifts/${shift1.id}/close`, 'POST', {
          countedCash: { USD: 0, TL: 0, SYP: 0 },
          countedShamCash: { USD: 0, TL: 0, SYP: 0 },
        }),
        { id: String(shift1.id) },
      ),
    );
    expect(close1.status).toBe(200);

    // Shift 2 stays open.
    const open2 = await shiftsApi.onRequest(
      shiftCtx(
        jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', {
          floats: { USD: 5000, TL: 0, SYP: 0 },
        }),
      ),
    );
    expect(open2.status).toBe(201);
    const shift2 = (await open2.json()) as { id: number };

    const insertRun = (
      runNo: string,
      period: string,
      status: 'draft' | 'posted' | 'reversed',
      method: 'cash' | 'shamcash' | 'card' | 'wallet',
      net: number,
      shiftId: number | null,
    ) =>
      insertRow(db, 'payroll_runs', {
        run_no: runNo,
        period,
        pay_date: today,
        status,
        gross_usd_cents: net,
        deductions_usd_cents: 0,
        net_usd_cents: net,
        payment_method: method,
        shift_id: shiftId,
      });

    // Counted on shift 1: posted cash 1500, posted shamcash 400.
    await insertRun('PR-202601-000001', '2026-01', 'posted', 'cash', 1500, shift1.id);
    await insertRun('PR-202602-000001', '2026-02', 'posted', 'shamcash', 400, shift1.id);
    // Excluded from shift 1: draft, reversed, posted card, posted with no shift.
    await insertRun('PR-202603-000001', '2026-03', 'draft', 'cash', 700, shift1.id);
    await insertRun('PR-202604-000001', '2026-04', 'reversed', 'cash', 600, shift1.id);
    await insertRun('PR-202605-000001', '2026-05', 'posted', 'card', 250, shift1.id);
    await insertRun('PR-202606-000001', '2026-06', 'posted', 'cash', 800, null);
    // Counted on shift 2 only.
    await insertRun('PR-202607-000001', '2026-07', 'posted', 'cash', 900, shift2.id);

    const totals1 = await computeShiftTotals(db, shift1.id);
    expect(totals1).toEqual({
      USD: { expectedCash: 10000 - 1500, expectedShamCash: -400 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });

    const totals2 = await computeShiftTotals(db, shift2.id);
    expect(totals2).toEqual({
      USD: { expectedCash: 5000 - 900, expectedShamCash: 0 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });
});

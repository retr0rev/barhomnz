import { describe, expect, it } from 'vitest';
import {
  computeExpectedFromRows,
  computeShiftTotals,
  type ShiftMathDb,
  type ShiftMathPaymentRow,
} from '../../server/api/_lib/shiftMath';

const row = (
  method: ShiftMathPaymentRow['method'],
  currency: ShiftMathPaymentRow['currency'],
  totalDueMinor: number,
): ShiftMathPaymentRow => ({ method, currency, totalDueMinor });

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

describe('computeExpectedFromRows V2 — effective payment methods', () => {
  it('counts only cash and shamcash and ignores card/wallet/credit/points', () => {
    const buckets = computeExpectedFromRows({
      floats: { USD: 1000, TL: 0, SYP: 0 },
      sales: [
        row('cash', 'USD', 500),
        row('shamcash', 'USD', 300),
        row('card', 'USD', 400),
        row('wallet', 'USD', 200),
        row('credit', 'USD', 50),
        row('points', 'USD', 25),
      ],
      refunds: [
        row('cash', 'USD', 100),
        row('shamcash', 'USD', 50),
        row('card', 'USD', 200),
        row('wallet', 'USD', 30),
        row('credit', 'USD', 20),
      ],
      expenses: [row('cash', 'USD', 70), row('shamcash', 'USD', 10)],
    });
    expect(buckets).toEqual({
      USD: { expectedCash: 1330, expectedShamCash: 240 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('keeps the legacy cash/shamcash fixture identical', () => {
    expect(
      computeExpectedFromRows({
        floats: { USD: 10000, TL: 100000, SYP: 50000 },
        sales: [
          row('cash', 'USD', 2500),
          row('shamcash', 'USD', 1200),
          row('cash', 'TL', 231000),
          row('shamcash', 'TL', 38500),
          row('cash', 'SYP', 145000),
          row('shamcash', 'SYP', 29000),
        ],
        refunds: [
          row('cash', 'USD', 500),
          row('shamcash', 'USD', 200),
          row('cash', 'TL', 31000),
          row('shamcash', 'TL', 5000),
          row('cash', 'SYP', 15000),
          row('shamcash', 'SYP', 3000),
        ],
      }),
    ).toEqual({
      USD: { expectedCash: 12000, expectedShamCash: 1000 },
      TL: { expectedCash: 300000, expectedShamCash: 33500 },
      SYP: { expectedCash: 180000, expectedShamCash: 26000 },
    });
  });

  it('still rejects an unknown method instead of silently dropping it', () => {
    expect(() =>
      computeExpectedFromRows({
        floats: { USD: 0, TL: 0, SYP: 0 },
        sales: [row('bitcoin' as never, 'USD', 100)],
        refunds: [],
      }),
    ).toThrow(/Unknown payment method/);
  });
});

describe('computeShiftTotals V2 — sale_payments and effective refund method', () => {
  const salePaymentRows = [
    { payment_method: 'cash', payment_currency: 'USD', total_due_minor: 500 },
    { payment_method: 'shamcash', payment_currency: 'USD', total_due_minor: 300 },
    { payment_method: 'card', payment_currency: 'USD', total_due_minor: 200 },
    { payment_method: 'credit', payment_currency: 'TL', total_due_minor: 4000 },
  ];
  const legacySaleRows = [
    { payment_method: 'cash', payment_currency: 'TL', total_due_minor: 10000 },
    { payment_method: 'shamcash', payment_currency: 'SYP', total_due_minor: 5000 },
  ];
  const refundRows = [
    { payment_method: 'cash', payment_currency: 'USD', total_due_minor: 100 },
    { payment_method: 'shamcash', payment_currency: 'USD', total_due_minor: 50 },
    { payment_method: 'card', payment_currency: 'USD', total_due_minor: 200 },
    { payment_method: 'wallet', payment_currency: 'TL', total_due_minor: 500 },
    { payment_method: 'credit', payment_currency: 'USD', total_due_minor: 20 },
  ];
  const expenseRows = [
    { payment_method: 'cash', payment_currency: 'USD', total_due_minor: 50 },
    { payment_method: 'shamcash', payment_currency: 'USD', total_due_minor: 25 },
  ];
  const floatRows = [{ currency: 'USD', opening_float_minor: 10000 }];

  function rowsFor(query: string): unknown[] {
    if (query.includes('shift_currency_totals')) return floatRows;
    if (query.includes('FROM sale_payments sp')) {
      return [...salePaymentRows, ...legacySaleRows];
    }
    if (query.includes('FROM refunds')) return refundRows;
    if (query.includes('FROM expenses')) return expenseRows;
    throw new Error(`unexpected query: ${query}`);
  }

  it('uses sale_payments rows when present with legacy fallback, and effective refund methods', async () => {
    const { db, queries } = fakeDb(rowsFor);
    const buckets = await computeShiftTotals(db, 7);
    expect(buckets).toEqual({
      USD: { expectedCash: 10350, expectedShamCash: 225 },
      TL: { expectedCash: 10000, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 5000 },
    });

    const salesQuery = queries.find((query) => query.includes('FROM sale_payments sp'));
    expect(salesQuery).toBeDefined();
    expect(salesQuery).toContain('sp.amount_payment_minor');
    expect(salesQuery).toContain('NOT EXISTS');
    expect(salesQuery).toContain('sp.sale_id = s.id');

    const refundsQuery = queries.find((query) => query.includes('FROM refunds'));
    expect(refundsQuery).toContain('COALESCE(refund_method, payment_method)');
  });
});

// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeExpectedFromRows,
  computeShiftTotals,
  type ShiftMathDb,
  type ShiftMathPaymentRow,
} from '../../server/api/_lib/shiftMath';
import * as shiftsApi from '../../server/api/shifts';
import * as supplierPaymentsApi from '../../server/api/supplierPayments';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request, params?: Record<string, string>) {
  return {
    request,
    env: { DB: db },
    params: params ?? {},
    data: { actor: { email: 'tester', source: 'password' as const } },
  };
}

async function jsonOf(response: Response): Promise<any> {
  return response.json();
}

const row = (
  method: ShiftMathPaymentRow['method'],
  currency: ShiftMathPaymentRow['currency'],
  totalDueMinor: number,
): ShiftMathPaymentRow => ({ method, currency, totalDueMinor });

describe('computeExpectedFromRows V4.1 — vouchers and supplier payments', () => {
  it('applies receipt/payment vouchers and supplier payments per bucket', () => {
    const buckets = computeExpectedFromRows({
      floats: { USD: 10000, TL: 0, SYP: 0 },
      sales: [row('cash', 'USD', 2500), row('shamcash', 'SYP', 1000)],
      refunds: [],
      vouchers: [
        { kind: 'receipt', method: 'cash', currency: 'USD', amountMinor: 400 },
        { kind: 'payment', method: 'cash', currency: 'USD', amountMinor: 150 },
        { kind: 'receipt', method: 'shamcash', currency: 'SYP', amountMinor: 600 },
        { kind: 'payment', method: 'shamcash', currency: 'SYP', amountMinor: 200 },
        // Card / wallet vouchers never move the drawer buckets.
        { kind: 'receipt', method: 'card', currency: 'USD', amountMinor: 999 },
        { kind: 'payment', method: 'wallet', currency: 'TL', amountMinor: 999 },
      ],
      supplierPayments: [
        { method: 'cash', currency: 'USD', totalDueMinor: 300 },
        { method: 'shamcash', currency: 'SYP', totalDueMinor: 50 },
      ],
    });
    expect(buckets).toEqual({
      USD: { expectedCash: 10000 + 2500 + 400 - 150 - 300, expectedShamCash: 0 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 1000 + 600 - 200 - 50 },
    });
  });

  it('keeps legacy results identical when the new arrays are omitted or empty', () => {
    const base = {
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
    };
    const legacy = computeExpectedFromRows(base);
    expect(
      computeExpectedFromRows({ ...base, vouchers: [], supplierPayments: [] }),
    ).toEqual(legacy);
    expect(legacy).toEqual({
      USD: { expectedCash: 12000, expectedShamCash: 1000 },
      TL: { expectedCash: 300000, expectedShamCash: 33500 },
      SYP: { expectedCash: 180000, expectedShamCash: 26000 },
    });
  });

  it('never clamps voucher/supplier-payment drawer buckets at zero', () => {
    expect(
      computeExpectedFromRows({
        floats: { USD: 100, TL: 0, SYP: 0 },
        sales: [],
        refunds: [],
        vouchers: [
          { kind: 'payment', method: 'shamcash', currency: 'USD', amountMinor: 500 },
        ],
        supplierPayments: [{ method: 'cash', currency: 'USD', totalDueMinor: 400 }],
      }),
    ).toEqual({
      USD: { expectedCash: -300, expectedShamCash: -500 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('rejects invalid voucher/supplier-payment rows', () => {
    const base = { floats: { USD: 0, TL: 0, SYP: 0 }, sales: [], refunds: [] };
    expect(() =>
      computeExpectedFromRows({
        ...base,
        vouchers: [{ kind: 'refund' as never, method: 'cash', currency: 'USD', amountMinor: 10 }],
      }),
    ).toThrow(/Unknown voucher kind/);
    expect(() =>
      computeExpectedFromRows({
        ...base,
        vouchers: [{ kind: 'receipt', method: 'cheque', currency: 'USD', amountMinor: 10 }],
      }),
    ).toThrow(/Unknown voucher method/);
    expect(() =>
      computeExpectedFromRows({
        ...base,
        vouchers: [{ kind: 'receipt', method: 'cash', currency: 'USD', amountMinor: -5 }],
      }),
    ).toThrow(/non-negative/);
    expect(() =>
      computeExpectedFromRows({
        ...base,
        supplierPayments: [{ method: 'cheque', currency: 'USD', totalDueMinor: 10 }],
      }),
    ).toThrow(/Unknown payment method/);
    expect(() =>
      computeExpectedFromRows({
        ...base,
        supplierPayments: [{ method: 'cash', currency: 'USD', totalDueMinor: -1 }],
      }),
    ).toThrow(/non-negative/);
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

describe('computeShiftTotals V4.1 — vouchers and supplier payments', () => {
  it('loads active vouchers and non-voided supplier payments', async () => {
    const { db, queries } = fakeDb((query) => {
      if (query.includes('shift_currency_totals')) {
        return [{ currency: 'USD', opening_float_minor: 10000 }];
      }
      if (query.includes('FROM sale_payments sp')) return [];
      if (query.includes('FROM refunds')) return [];
      if (query.includes('FROM expenses')) return [];
      if (query.includes('FROM cash_movements')) return [];
      if (query.includes('FROM vouchers')) {
        return [
          { kind: 'receipt', method: 'cash', currency: 'USD', amount_minor: 500 },
          { kind: 'payment', method: 'shamcash', currency: 'USD', amount_minor: 200 },
          { kind: 'receipt', method: 'card', currency: 'USD', amount_minor: 999 },
        ];
      }
      if (query.includes('FROM supplier_payments')) {
        return [{ method: 'cash', amount_usd_cents: 300 }];
      }
      throw new Error(`unexpected query: ${query}`);
    });

    const buckets = await computeShiftTotals(db, 12);
    expect(buckets).toEqual({
      USD: {
        expectedCash: 10000 + 500 - 300,
        expectedShamCash: -200,
      },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });

    const voucherQuery = queries.find((query) => query.includes('FROM vouchers'));
    expect(voucherQuery).toBeDefined();
    expect(voucherQuery).toContain("status = 'active'");
    const supplierPaymentQuery = queries.find((query) =>
      query.includes('FROM supplier_payments'),
    );
    expect(supplierPaymentQuery).toBeDefined();
    expect(supplierPaymentQuery).toContain('voided_at IS NULL');
  });

  it('degrades to no vouchers/supplier payments on legacy fixtures', async () => {
    const { db } = fakeDb((query) => {
      if (query.includes('shift_currency_totals')) {
        return [{ currency: 'USD', opening_float_minor: 500 }];
      }
      if (query.includes('FROM sale_payments sp')) return [];
      if (query.includes('FROM refunds')) return [];
      if (query.includes('FROM expenses')) return [];
      throw new Error(`unexpected query: ${query}`);
    });
    const buckets = await computeShiftTotals(db, 4);
    expect(buckets.USD).toEqual({ expectedCash: 500, expectedShamCash: 0 });
  });
});

describe('shift drawer integration — vouchers, supplier payments and shift linkage', () => {
  it('attaches supplier payments to the open shift, includes vouchers in summary/close and excludes voided rows', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const supplierId = await insertRow(db, 'suppliers', { name: 'Acme Supplies' });
    const purchaseId = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      invoice_ref: 'INV-SP-1',
      received_at: '2026-12-01T08:00:00Z',
      total_cost_usd_cents: 5000,
      client_request_id: 'sp-purchase-1',
    });

    const openedRes = await shiftsApi.onRequest(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', {
          floats: { USD: 10000, TL: 0, SYP: 0 },
        }),
      ),
    );
    expect(openedRes.status).toBe(201);
    const shift = await jsonOf(openedRes);

    const postPayment = (body: Record<string, unknown>) =>
      supplierPaymentsApi.onRequestPost(
        ctx(db, jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', body)),
      );

    // Payment 1: 300 cash → linked to open shift.
    const pay1Res = await postPayment({
      clientRequestId: 'sp-pay-1',
      purchaseId,
      amountUsdCents: 300,
      method: 'cash',
    });
    expect(pay1Res.status).toBe(201);
    const pay1 = await jsonOf(pay1Res);
    expect(pay1.shiftId).toBe(shift.id);

    // Payment 2: 50 ShamCash → linked to open shift.
    const pay2Res = await postPayment({
      clientRequestId: 'sp-pay-2',
      purchaseId,
      amountUsdCents: 50,
      method: 'shamcash',
    });
    expect(pay2Res.status).toBe(201);
    const pay2 = await jsonOf(pay2Res);
    expect(pay2.shiftId).toBe(shift.id);

    // Payment 3: 100 cash, then voided → excluded from expected drawer.
    const pay3Res = await postPayment({
      clientRequestId: 'sp-pay-3',
      purchaseId,
      amountUsdCents: 100,
      method: 'cash',
    });
    expect(pay3Res.status).toBe(201);
    const pay3 = await jsonOf(pay3Res);
    expect(pay3.shiftId).toBe(shift.id);
    const voidRes = await supplierPaymentsApi.onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/supplier-payments/${pay3.id}`, 'DELETE', {}),
        { id: String(pay3.id) },
      ),
    );
    expect(voidRes.status).toBe(200);
    expect(await jsonOf(voidRes)).toEqual({ id: pay3.id, voided: true });

    // Seeded vouchers: active receipt cash +700, active payment shamcash
    // −250, reversed receipt cash (ignored), and an unlinked voucher (ignored).
    const ar = await db
      .prepare("SELECT id FROM accounts WHERE system_key = 'ar'")
      .bind()
      .first<{ id: number }>();
    if (!ar) throw new Error('missing AR account');
    const insertVoucher = (
      voucherNo: string,
      kind: 'receipt' | 'payment',
      method: 'cash' | 'shamcash' | 'card' | 'wallet',
      amount: number,
      opts: { shiftId?: number | null; status?: 'active' | 'reversed' } = {},
    ) =>
      insertRow(db, 'vouchers', {
        voucher_no: voucherNo,
        kind,
        voucher_date: '2026-12-20',
        party_type: 'other',
        party_id: null,
        party_name: 'Walk-in',
        contra_account_id: ar.id,
        method,
        currency: 'USD',
        amount_minor: amount,
        amount_usd_cents: amount,
        shift_id: opts.shiftId === undefined ? shift.id : opts.shiftId,
        description: `Voucher ${voucherNo}`,
        status: opts.status ?? 'active',
      });

    await insertVoucher('RV-20261220-000001', 'receipt', 'cash', 700);
    await insertVoucher('PV-20261220-000001', 'payment', 'shamcash', 250);
    await insertVoucher('RV-20261220-000002', 'receipt', 'cash', 999, { status: 'reversed' });
    await insertVoucher('RV-20261220-000003', 'receipt', 'cash', 123, { shiftId: null });

    const currentRes = await shiftsApi.onRequest(
      ctx(db, new Request('http://127.0.0.1/api/shifts/current')),
    );
    expect(currentRes.status).toBe(200);
    const current = await jsonOf(currentRes);
    expect(current.summary.expectedByCurrency).toEqual({
      USD: { cash: 10000 + 700 - 300, shamcash: -250 - 50 },
      TL: { cash: 0, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });

    // Close the shift: stored expected buckets must match the live summary.
    const closedRes = await shiftsApi.onRequest(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/shifts/${shift.id}/close`, 'POST', {
          countedCash: { USD: 10400, TL: 0, SYP: 0 },
          countedShamCash: { USD: 0, TL: 0, SYP: 0 },
        }),
        { id: String(shift.id) },
      ),
    );
    expect(closedRes.status).toBe(200);

    const history = await jsonOf(
      await shiftsApi.onRequest(
        ctx(db, new Request('http://127.0.0.1/api/shifts/history')),
      ),
    );
    expect(history).toHaveLength(1);
    expect(history[0].shift.status).toBe('closed');
    expect(history[0].expectedByCurrency).toEqual({
      USD: { cash: 10400, shamcash: -300 },
      TL: { cash: 0, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });
    expect(history[0].countedByCurrency.USD).toEqual({ cash: 10400, shamcash: 0 });

    // With no open shift, a new supplier payment keeps shiftId null.
    const pay4Res = await postPayment({
      clientRequestId: 'sp-pay-4',
      purchaseId,
      amountUsdCents: 200,
      method: 'cash',
    });
    expect(pay4Res.status).toBe(201);
    const pay4 = await jsonOf(pay4Res);
    expect(pay4.shiftId).toBeNull();
    const storedPay4 = await db
      .prepare('SELECT shift_id FROM supplier_payments WHERE id = ?')
      .bind(pay4.id)
      .first<{ shift_id: number | null }>();
    expect(storedPay4).toEqual({ shift_id: null });
  });
});

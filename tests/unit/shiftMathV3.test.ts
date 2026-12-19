// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeExpectedFromRows,
  computeShiftTotals,
  type ShiftMathDb,
  type ShiftMathPaymentRow,
} from '../../server/api/_lib/shiftMath';
import * as cashMovementsApi from '../../server/api/cashMovements';
import * as printApi from '../../server/api/print';
import * as shiftsApi from '../../server/api/shifts';
import { onRequestPost as refundsPost } from '../../server/api/refunds';
import { onRequestPost as salesPost } from '../../server/api/sales';
import {
  setPrinterTransportHooks,
  type ChildProcessLike,
  type SocketLike,
} from '../../server/print/transport';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const row = (
  method: ShiftMathPaymentRow['method'],
  currency: ShiftMathPaymentRow['currency'],
  totalDueMinor: number,
): ShiftMathPaymentRow => ({ method, currency, totalDueMinor });

const openDbs: TestDatabase[] = [];

afterEach(() => {
  setPrinterTransportHooks(null);
  for (const handle of openDbs.splice(0)) handle.cleanup();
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

describe('computeExpectedFromRows V3 — cash movements', () => {
  it('adds pay_in, subtracts pay_out/drop, and ignores no_sale per currency', () => {
    const buckets = computeExpectedFromRows({
      floats: { USD: 1000, TL: 5000, SYP: 0 },
      sales: [row('cash', 'USD', 500)],
      refunds: [row('cash', 'USD', 100)],
      expenses: [row('cash', 'USD', 50)],
      cashMovements: [
        { kind: 'pay_in', currency: 'USD', amountMinor: 300 },
        { kind: 'pay_out', currency: 'USD', amountMinor: 120 },
        { kind: 'drop', currency: 'USD', amountMinor: 200 },
        { kind: 'no_sale', currency: 'USD', amountMinor: 0 },
        { kind: 'pay_in', currency: 'TL', amountMinor: 2500 },
        { kind: 'drop', currency: 'TL', amountMinor: 1000 },
        { kind: 'pay_out', currency: 'TL', amountMinor: 500 },
        { kind: 'no_sale', currency: 'SYP', amountMinor: 0 },
      ],
    });
    expect(buckets).toEqual({
      USD: { expectedCash: 1000 + 500 - 100 - 50 + 300 - 120 - 200, expectedShamCash: 0 },
      TL: { expectedCash: 5000 + 2500 - 1000 - 500, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('is identical to the V2 result when no cash movements are supplied', () => {
    const input = {
      floats: { USD: 10000, TL: 100000, SYP: 50000 },
      sales: [
        row('cash' as const, 'USD' as const, 2500),
        row('shamcash' as const, 'USD' as const, 1200),
        row('cash' as const, 'TL' as const, 231000),
        row('shamcash' as const, 'TL' as const, 38500),
        row('cash' as const, 'SYP' as const, 145000),
        row('shamcash' as const, 'SYP' as const, 29000),
      ],
      refunds: [
        row('cash' as const, 'USD' as const, 500),
        row('shamcash' as const, 'USD' as const, 200),
        row('cash' as const, 'TL' as const, 31000),
        row('shamcash' as const, 'TL' as const, 5000),
        row('cash' as const, 'SYP' as const, 15000),
        row('shamcash' as const, 'SYP' as const, 3000),
      ],
    };
    const withoutMovements = computeExpectedFromRows(input);
    const withEmpty = computeExpectedFromRows({ ...input, cashMovements: [] });
    expect(withEmpty).toEqual(withoutMovements);
    expect(withoutMovements).toEqual({
      USD: { expectedCash: 12000, expectedShamCash: 1000 },
      TL: { expectedCash: 300000, expectedShamCash: 33500 },
      SYP: { expectedCash: 180000, expectedShamCash: 26000 },
    });
  });

  it('lets drops push expected cash negative (never clamped)', () => {
    expect(
      computeExpectedFromRows({
        floats: { USD: 100, TL: 0, SYP: 0 },
        sales: [],
        refunds: [],
        cashMovements: [{ kind: 'drop', currency: 'USD', amountMinor: 500 }],
      }),
    ).toEqual({
      USD: { expectedCash: -400, expectedShamCash: 0 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('rejects unknown movement kinds and negative amounts', () => {
    expect(() =>
      computeExpectedFromRows({
        floats: { USD: 0, TL: 0, SYP: 0 },
        sales: [],
        refunds: [],
        cashMovements: [
          { kind: 'borrow' as never, currency: 'USD', amountMinor: 100 },
        ],
      }),
    ).toThrow(/Unknown cash movement kind/);

    expect(() =>
      computeExpectedFromRows({
        floats: { USD: 0, TL: 0, SYP: 0 },
        sales: [],
        refunds: [],
        cashMovements: [{ kind: 'pay_in', currency: 'USD', amountMinor: -5 }],
      }),
    ).toThrow(/non-negative/);
  });
});

describe('computeShiftTotals V3 — cash_movements + per-row payment currency', () => {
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

  it('loads cash movements and uses the sale_payments row currency', async () => {
    const { db, queries } = fakeDb((query) => {
      if (query.includes('shift_currency_totals')) {
        return [{ currency: 'USD', opening_float_minor: 1000 }];
      }
      if (query.includes('FROM sale_payments sp')) {
        return [
          { payment_method: 'cash', payment_currency: 'TL', total_due_minor: 5000 },
          { payment_method: 'cash', payment_currency: 'USD', total_due_minor: 200 },
          { payment_method: 'shamcash', payment_currency: 'TL', total_due_minor: 700 },
        ];
      }
      if (query.includes('FROM refunds')) return [];
      if (query.includes('FROM expenses')) return [];
      if (query.includes('FROM cash_movements')) {
        return [
          { kind: 'pay_in', currency: 'USD', amount_minor: 300 },
          { kind: 'pay_out', currency: 'TL', amount_minor: 1000 },
          { kind: 'drop', currency: 'USD', amount_minor: 100 },
          { kind: 'no_sale', currency: 'USD', amount_minor: 0 },
        ];
      }
      throw new Error(`unexpected query: ${query}`);
    });

    const buckets = await computeShiftTotals(db, 9);
    expect(buckets).toEqual({
      USD: { expectedCash: 1000 + 200 + 300 - 100, expectedShamCash: 0 },
      TL: { expectedCash: 5000 - 1000, expectedShamCash: 700 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });

    const salesQuery = queries.find((query) => query.includes('FROM sale_payments sp'));
    expect(salesQuery).toBeDefined();
    expect(salesQuery).toContain('COALESCE(sp.currency, s.payment_currency)');
    expect(salesQuery).toContain('sp.amount_payment_minor');
    expect(salesQuery).toContain('NOT EXISTS');
    expect(queries.some((query) => query.includes('FROM cash_movements'))).toBe(true);
  });

  it('degrades to no cash movements when the query is unavailable (legacy fake)', async () => {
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

describe('cash movements API + X/Z shift reports end-to-end', () => {
  it('records movements, computes expected cash, and builds X and Z reports', async () => {
    const testDb = await createMigratedDb();
    openDbs.push(testDb);
    const db = testDb.db;

    const productResult = await db
      .prepare(
        `INSERT INTO products (sku, name_en, name_ar, cost_usd_cents, on_hand, unit, base_unit, active)
         VALUES ('CM-P1', 'Widget', 'أداة', 1000, 100, 'piece', 'piece', 1)`,
      )
      .run();
    const productId = Number(productResult.meta.last_row_id);

    const openedRes = await shiftsApi.onRequest(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', {
          floats: { USD: 10000, TL: 50000, SYP: 0 },
        }),
      ),
    );
    expect(openedRes.status).toBe(201);
    const shift = await jsonOf(openedRes);

    // Sale 1: legacy single cash USD 5000 (tendered 6000 → change 1000).
    const sale1Res = await salesPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/sales', 'POST', {
          clientRequestId: 'cm-sale-1',
          lines: [{ productId, qty: 1, unitPriceMinor: 5000 }],
          paymentMethod: 'cash',
          paymentCurrency: 'USD',
          tenderedMinor: 6000,
        }),
      ),
    );
    expect(sale1Res.status).toBe(201);
    const sale1 = await jsonOf(sale1Res);

    // Sale 2: split ShamCash 2000 + cash 3000 = USD 5000.
    const sale2Res = await salesPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/sales', 'POST', {
          clientRequestId: 'cm-sale-2',
          lines: [{ productId, qty: 1, unitPriceMinor: 5000 }],
          paymentCurrency: 'USD',
          payments: [
            { method: 'shamcash', amountMinor: 2000, shamcashReceiptNo: 'SC-CM-1' },
            { method: 'cash', amountMinor: 3000 },
          ],
        }),
      ),
    );
    expect(sale2Res.status).toBe(201);

    // Full cash refund of sale 1 (issued in the current shift).
    const refundRes = await refundsPost(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/sales/${sale1.id}/refunds`, 'POST', {
          clientRequestId: 'cm-refund-1',
          refundMethod: 'cash',
        }),
        { id: String(sale1.id) },
      ),
    );
    expect(refundRes.status).toBe(201);

    const postMovement = (body: unknown) =>
      cashMovementsApi.onRequestPost(
        ctx(db, jsonRequest('http://127.0.0.1/api/cash-movements', 'POST', body)),
      );
    const listMovements = (query = '') =>
      cashMovementsApi.onRequestGet(
        ctx(db, new Request(`http://127.0.0.1/api/cash-movements${query}`)),
      );

    // pay_in 1000 (with idempotency key + trimmed reason).
    const payInRes = await postMovement({
      clientRequestId: 'cm-1',
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 1000,
      reason: '  إضافة رأس مال  ',
    });
    expect(payInRes.status).toBe(201);
    const payIn = await jsonOf(payInRes);
    expect(payIn).toMatchObject({
      shiftId: shift.id,
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 1000,
      reason: 'إضافة رأس مال',
      note: null,
      actor: 'tester',
      clientRequestId: 'cm-1',
    });
    expect(payIn.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof payIn.createdAt).toBe('string');

    // Idempotent replay → 200 with the same row, no duplicate.
    const replayRes = await postMovement({
      clientRequestId: 'cm-1',
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 1000,
      reason: 'إضافة رأس مال',
    });
    expect(replayRes.status).toBe(200);
    expect((await jsonOf(replayRes)).id).toBe(payIn.id);

    const payOutRes = await postMovement({
      clientRequestId: 'cm-2',
      kind: 'pay_out',
      currency: 'USD',
      amountMinor: 500,
      reason: 'مشتريات',
      note: '  ملاحظة  ',
    });
    expect(payOutRes.status).toBe(201);
    expect((await jsonOf(payOutRes)).note).toBe('ملاحظة');

    const dropRes = await postMovement({
      clientRequestId: 'cm-3',
      kind: 'drop',
      currency: 'USD',
      amountMinor: 600,
      reason: 'توريد للخزنة',
    });
    expect(dropRes.status).toBe(201);

    const noSaleRes = await postMovement({
      clientRequestId: 'cm-4',
      kind: 'no_sale',
      currency: 'USD',
      amountMinor: 0,
      reason: 'فتح درج',
    });
    expect(noSaleRes.status).toBe(201);

    // Validation failures.
    const badNoSale = await postMovement({
      kind: 'no_sale',
      currency: 'USD',
      amountMinor: 5,
      reason: 'فتح درج',
    });
    expect(badNoSale.status).toBe(422);
    expect((await jsonOf(badNoSale)).error.code).toBe('VALIDATION_ERROR');

    const zeroPayIn = await postMovement({
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 0,
      reason: 'صفر',
    });
    expect(zeroPayIn.status).toBe(422);
    expect((await jsonOf(zeroPayIn)).error.code).toBe('VALIDATION_ERROR');

    const tooMuch = await postMovement({
      kind: 'pay_out',
      currency: 'USD',
      amountMinor: 999999,
      reason: 'كثير',
    });
    expect(tooMuch.status).toBe(422);
    const tooMuchBody = await jsonOf(tooMuch);
    expect(tooMuchBody.error.code).toBe('INSUFFICIENT_DRAWER_CASH');
    expect(tooMuchBody.error.details).toMatchObject({
      currency: 'USD',
      expectedCashMinor: 12900,
    });

    const missingReason = await postMovement({
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 100,
      reason: '   ',
    });
    expect(missingReason.status).toBe(400);
    expect((await jsonOf(missingReason)).error.code).toBe('VALIDATION_ERROR');

    // Listing: newest first, filtered by shift, bounded limit.
    const listedRes = await listMovements();
    expect(listedRes.status).toBe(200);
    const listed = await jsonOf(listedRes);
    expect(listed).toHaveLength(4);
    expect(listed.map((entry: any) => entry.kind)).toEqual([
      'no_sale',
      'drop',
      'pay_out',
      'pay_in',
    ]);
    const limited = await jsonOf(await listMovements('?limit=2'));
    expect(limited).toHaveLength(2);
    const filtered = await jsonOf(await listMovements(`?shiftId=${shift.id}`));
    expect(filtered).toHaveLength(4);
    const otherShift = await jsonOf(await listMovements('?shiftId=9999'));
    expect(otherShift).toEqual([]);
    expect((await listMovements('?limit=abc')).status).toBe(400);
    expect((await listMovements('?shiftId=xyz')).status).toBe(400);

    // X report on the open shift: live expected buckets.
    const xRes = await shiftsApi.onRequest(
      ctx(db, new Request(`http://127.0.0.1/api/shifts/${shift.id}/report?kind=x`)),
    );
    expect(xRes.status).toBe(200);
    const xReport = await jsonOf(xRes);
    expect(xReport.kind).toBe('x');
    expect(xReport.shift.id).toBe(shift.id);
    expect(xReport.store).toMatchObject({
      nameAr: 'برهومنز',
      nameEn: 'Barhomnz',
      taxNumber: null,
    });
    expect(typeof xReport.generatedAt).toBe('string');
    expect(xReport.totals).toEqual({
      salesCount: 2,
      grossSalesUsdCents: 10000,
      discountsUsdCents: 0,
      refundsUsdCents: 5000,
      expensesUsdCents: 0,
      netSalesUsdCents: 5000,
      promoDiscountsUsdCents: 0,
    });
    expect(xReport.paymentTotals).toEqual([
      { method: 'cash', currency: 'USD', amountMinor: 3000, count: 1 },
      { method: 'shamcash', currency: 'USD', amountMinor: 2000, count: 1 },
    ]);
    expect(xReport.cashMovements).toEqual({
      payIn: { USD: 1000, TL: 0, SYP: 0 },
      payOut: { USD: 500, TL: 0, SYP: 0 },
      drop: { USD: 600, TL: 0, SYP: 0 },
      noSaleCount: 1,
    });
    expect(xReport.opening).toEqual({ USD: 10000, TL: 50000, SYP: 0 });
    expect(xReport.expected).toEqual({
      USD: { cash: 12900, shamcash: 2000 },
      TL: { cash: 50000, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });
    expect(xReport.counted).toBeNull();
    expect(xReport.variance).toBeNull();
    expect(xReport.notes).toBeNull();
    expect(xReport.text).toContain('تقرير وردية (X)');
    expect(xReport.text).toContain('$129.00');
    expect(xReport.text).toContain('$20.00');

    // Z on an open shift → 409 SHIFT_NOT_CLOSED.
    const zOpenRes = await shiftsApi.onRequest(
      ctx(db, new Request(`http://127.0.0.1/api/shifts/${shift.id}/report?kind=z`)),
    );
    expect(zOpenRes.status).toBe(409);
    expect((await jsonOf(zOpenRes)).error.code).toBe('SHIFT_NOT_CLOSED');

    // Unknown shift / invalid kind.
    const missingShift = await shiftsApi.onRequest(
      ctx(db, new Request('http://127.0.0.1/api/shifts/99999/report?kind=x')),
    );
    expect(missingShift.status).toBe(404);
    expect((await jsonOf(missingShift)).error.code).toBe('SHIFT_NOT_FOUND');

    const badKind = await shiftsApi.onRequest(
      ctx(db, new Request(`http://127.0.0.1/api/shifts/${shift.id}/report?kind=q`)),
    );
    expect(badKind.status).toBe(422);
    expect((await jsonOf(badKind)).error.code).toBe('VALIDATION_ERROR');

    // Close the shift with matching counts.
    const closedRes = await shiftsApi.onRequest(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/shifts/${shift.id}/close`, 'POST', {
          countedCash: { USD: 12900, TL: 50000, SYP: 0 },
          countedShamCash: { USD: 2000, TL: 0, SYP: 0 },
          notes: 'وردية متوازنة',
        }),
      ),
    );
    expect(closedRes.status).toBe(200);

    // Z report on the closed shift: stored buckets + closed counts.
    const zRes = await shiftsApi.onRequest(
      ctx(db, new Request(`http://127.0.0.1/api/shifts/${shift.id}/report?kind=z`)),
    );
    expect(zRes.status).toBe(200);
    const zReport = await jsonOf(zRes);
    expect(zReport.kind).toBe('z');
    expect(zReport.expected).toEqual({
      USD: { cash: 12900, shamcash: 2000 },
      TL: { cash: 50000, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });
    expect(zReport.counted).toEqual(zReport.expected);
    expect(zReport.variance).toEqual({
      USD: { cash: 0, shamcash: 0 },
      TL: { cash: 0, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });
    expect(zReport.notes).toBe('وردية متوازنة');
    expect(zReport.totals.netSalesUsdCents).toBe(5000);
    expect(zReport.cashMovements.noSaleCount).toBe(1);
    expect(zReport.text).toContain('تقرير إغلاق الصندوق (Z)');
    expect(zReport.text).toContain('وردية متوازنة');

    // Default kind when absent = z (closed shift) and X still works on closed.
    const defaultRes = await shiftsApi.onRequest(
      ctx(db, new Request(`http://127.0.0.1/api/shifts/${shift.id}/report`)),
    );
    expect(defaultRes.status).toBe(200);
    expect((await jsonOf(defaultRes)).kind).toBe('z');

    const xClosedRes = await shiftsApi.onRequest(
      ctx(db, new Request(`http://127.0.0.1/api/shifts/${shift.id}/report?kind=x`)),
    );
    expect(xClosedRes.status).toBe(200);
    expect((await jsonOf(xClosedRes)).kind).toBe('x');

    // export buildShiftReport is used by print.ts; verify it throws the same errors.
    await expect(shiftsApi.buildShiftReport(db, 99999, 'z')).rejects.toMatchObject({
      code: 'SHIFT_NOT_FOUND',
      status: 404,
    });

    // New movements after close → NO_OPEN_SHIFT; replay of old key still 200.
    const afterClose = await postMovement({
      clientRequestId: 'cm-5',
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 100,
      reason: 'بعد الإغلاق',
    });
    expect(afterClose.status).toBe(422);
    expect((await jsonOf(afterClose)).error.code).toBe('NO_OPEN_SHIFT');

    const replayAfterClose = await postMovement({
      clientRequestId: 'cm-1',
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 1000,
      reason: 'إعادة',
    });
    expect(replayAfterClose.status).toBe(200);
    expect((await jsonOf(replayAfterClose)).id).toBe(payIn.id);
  });
});

class CaptureSocket extends EventEmitter {
  written: Buffer[] = [];
  ended = false;
  destroyed = false;
  write(data: Buffer | string): boolean {
    this.written.push(Buffer.from(data));
    return true;
  }
  end(): this {
    this.ended = true;
    queueMicrotask(() => this.emit('close'));
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeChild extends EventEmitter {
  stdin = { write: () => true, end: () => undefined };
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill(): boolean {
    return true;
  }
}

function containsSeq(buf: Buffer, seq: number[]): boolean {
  outer: for (let index = 0; index <= buf.length - seq.length; index += 1) {
    for (let offset = 0; offset < seq.length; offset += 1) {
      if (buf[index + offset] !== seq[offset]) continue outer;
    }
    return true;
  }
  return false;
}

describe('print API handlers with injected transport', () => {
  it('enforces configuration, prints copies, kicks the drawer and reports errors', async () => {
    const testDb = await createMigratedDb();
    openDbs.push(testDb);
    const db = testDb.db;

    const productResult = await db
      .prepare(
        `INSERT INTO products (sku, name_en, name_ar, cost_usd_cents, on_hand, unit, base_unit, active)
         VALUES ('PR-P1', 'Printed Widget', NULL, 1000, 100, 'piece', 'piece', 1)`,
      )
      .run();
    const productId = Number(productResult.meta.last_row_id);

    const opened = await jsonOf(
      await shiftsApi.onRequest(
        ctx(
          db,
          jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', {
            floats: { USD: 5000, TL: 0, SYP: 0 },
          }),
        ),
      ),
    );
    const sale = await jsonOf(
      await salesPost(
        ctx(
          db,
          jsonRequest('http://127.0.0.1/api/sales', 'POST', {
            clientRequestId: 'print-sale-1',
            lines: [{ productId, qty: 1, unitPriceMinor: 5000 }],
            paymentMethod: 'cash',
            paymentCurrency: 'USD',
            tenderedMinor: 6000,
          }),
        ),
      ),
    );

    const sockets: CaptureSocket[] = [];
    const connections: Array<{ host: string; port: number }> = [];
    const spawns: Array<{ command: string; args: string[] }> = [];
    setPrinterTransportHooks({
      connect: (options) => {
        connections.push(options);
        const socket = new CaptureSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.emit('connect'));
        return socket as unknown as SocketLike;
      },
      spawn: (command, args) => {
        spawns.push({ command, args });
        const child = new FakeChild();
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('EPSON TM-T88VI\r\n'));
          child.emit('close', 0);
        });
        return child as unknown as ChildProcessLike;
      },
    });

    const call = (handler: (context: any) => Promise<Response>, path: string, method = 'POST', body?: unknown) =>
      handler(ctx(db, jsonRequest(`http://127.0.0.1${path}`, method, body ?? {})));

    // Disabled by default → 422 PRINTER_NOT_CONFIGURED.
    const disabled = await call(printApi.onRequestTest, '/api/print/test');
    expect(disabled.status).toBe(422);
    expect((await jsonOf(disabled)).error.code).toBe('PRINTER_NOT_CONFIGURED');

    const setSetting = (key: string, value: string) =>
      db
        .prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .bind(key, value)
        .run();

    await setSetting('printer_enabled', '1');
    await setSetting('printer_connection', 'usb');
    await setSetting('printer_name', '');
    const usbMissing = await call(printApi.onRequestTest, '/api/print/test');
    expect(usbMissing.status).toBe(422);
    expect((await jsonOf(usbMissing)).error.code).toBe('PRINTER_NOT_CONFIGURED');

    await setSetting('printer_connection', 'network');
    await setSetting('printer_host', '192.168.9.9');
    await setSetting('printer_port', '9100');
    await setSetting('print_copies', '2');
    await setSetting('receipt_show_qr', '1');

    // Test receipt → one socket, complete buffer.
    const testRes = await call(printApi.onRequestTest, '/api/print/test');
    expect(testRes.status).toBe(200);
    expect(await jsonOf(testRes)).toEqual({ ok: true });
    expect(connections).toEqual([{ host: '192.168.9.9', port: 9100 }]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].written).toHaveLength(1);
    expect(sockets[0].written[0].subarray(0, 2)).toEqual(Buffer.from([0x1b, 0x40]));
    expect(containsSeq(sockets[0].written[0], [0x1d, 0x56, 0x66, 0x00])).toBe(true);

    // Open drawer → kick bytes only.
    const kickRes = await call(printApi.onRequestOpenDrawer, '/api/print/open-drawer');
    expect(kickRes.status).toBe(200);
    expect(await jsonOf(kickRes)).toEqual({ ok: true });
    expect(sockets).toHaveLength(2);
    expect([...sockets[1].written[0]]).toEqual([0x1b, 0x70, 0x00, 0x19, 0xfa]);

    // Receipt → print_copies copies, kick only on the final copy.
    const receiptRes = await call(printApi.onRequestReceipt, '/api/print/receipt', 'POST', {
      saleId: sale.id,
      openDrawer: true,
    });
    expect(receiptRes.status).toBe(200);
    expect(await jsonOf(receiptRes)).toEqual({ ok: true });
    expect(sockets).toHaveLength(4);
    const copy1 = sockets[2].written[0];
    const copy2 = sockets[3].written[0];
    expect(containsSeq(copy1, [0x1b, 0x70, 0x00, 0x19, 0xfa])).toBe(false);
    expect(containsSeq(copy2, [0x1b, 0x70, 0x00, 0x19, 0xfa])).toBe(true);
    expect(copy2.toString('latin1')).toContain(sale.receiptNo);
    expect(copy2.toString('latin1')).toContain('Printed Widget');

    const missingSale = await call(printApi.onRequestReceipt, '/api/print/receipt', 'POST', {
      saleId: 999999,
    });
    expect(missingSale.status).toBe(404);
    expect((await jsonOf(missingSale)).error.code).toBe('SALE_NOT_FOUND');

    // Shift report print: X allowed while open; Z rejected.
    const xPrint = await call(printApi.onRequestShiftReport, '/api/print/shift-report', 'POST', {
      shiftId: opened.id,
      kind: 'x',
    });
    expect(xPrint.status).toBe(200);
    const printedReport = sockets[sockets.length - 1].written[0].toString('latin1');
    expect(printedReport).toContain('(X)');
    expect(printedReport).toContain('$50.00');

    const zPrint = await call(printApi.onRequestShiftReport, '/api/print/shift-report', 'POST', {
      shiftId: opened.id,
      kind: 'z',
    });
    expect(zPrint.status).toBe(409);
    expect((await jsonOf(zPrint)).error.code).toBe('SHIFT_NOT_CLOSED');

    // Printer listing delegates to the injected spawn.
    const printersRes = await printApi.onRequestPrinters(ctx(db, new Request('http://127.0.0.1/api/print/printers')));
    expect(printersRes.status).toBe(200);
    expect(await jsonOf(printersRes)).toEqual({ printers: ['EPSON TM-T88VI'] });
    expect(spawns).toHaveLength(1);
    expect(spawns[0].args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-Printer | Select -ExpandProperty Name',
    ]);

    // Transport failures surface as 502 PRINTER_ERROR with details.message.
    setPrinterTransportHooks({
      connect: () => {
        const socket = new EventEmitter() as EventEmitter & {
          write: () => boolean;
          end: () => void;
          destroy: () => void;
        };
        socket.write = () => true;
        socket.end = () => undefined;
        socket.destroy = () => undefined;
        queueMicrotask(() => socket.emit('error', new Error('connection refused (test)')));
        return socket as unknown as SocketLike;
      },
    });
    const failed = await call(printApi.onRequestOpenDrawer, '/api/print/open-drawer');
    expect(failed.status).toBe(502);
    const failedBody = await jsonOf(failed);
    expect(failedBody.error.code).toBe('PRINTER_ERROR');
    expect(failedBody.error.details).toEqual({ message: 'connection refused (test)' });
  });
});

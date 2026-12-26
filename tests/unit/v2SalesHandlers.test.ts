// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore -- test-only import of the local SQLite shim
import { openDatabase } from '../../server/sqlite.mjs';
import { onRequestGet as salesGet, onRequestPost as salesPost } from '../../server/api/sales';
import {
  onRequestGetList as refundsList,
  onRequestPost as refundsPost,
} from '../../server/api/refunds';
import { onRequest as shiftsRequest } from '../../server/api/shifts';
import * as customers from '../../server/api/customers';

const tempDirs: string[] = [];
const handles: Array<{ close(): void }> = [];

afterEach(() => {
  for (const handle of handles.splice(0).reverse()) {
    try {
      handle.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildDb(): Promise<any> {
  const dir = mkdtempSync(join(tmpdir(), 'barhomnz-v2-handlers-'));
  tempDirs.push(dir);
  const db = openDatabase(join(dir, 'test.db'));
  handles.push(db);
  const migrations = readdirSync(join(process.cwd(), 'migrations'))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  for (const file of migrations) {
    await db.exec(readFileSync(join(process.cwd(), 'migrations', file), 'utf8'));
  }
  return db;
}

function requestContext(
  method: string,
  path: string,
  db: any,
  body?: unknown,
  params?: Record<string, string>,
): any {
  const request = new Request(`http://127.0.0.1${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    request,
    env: { DB: db },
    params: params ?? {},
    data: { actor: { email: 'owner@shop.local', source: 'local' } },
  };
}

async function jsonOf(response: Response): Promise<any> {
  return response.json();
}

describe('v2 backend handlers end-to-end on a migrated temp DB', () => {
  it('handles legacy checkout, v2 split checkout, refunds, customers and shifts', async () => {
    const db = await buildDb();
    const product = await db
      .prepare(
        `INSERT INTO products (sku, name_en, name_ar, cost_usd_cents, on_hand,
                               unit, base_unit, active)
         VALUES ('P-1', 'Widget', 'أداة', 1000, 50, 'piece', 'piece', 1)`,
      )
      .run();
    const productId = Number(product.meta.last_row_id);

    // Open a shift.
    const opened = await shiftsRequest(
      requestContext('POST', '/api/shifts/open', db, {
        floats: { USD: 0, TL: 0, SYP: 0 },
      }),
    );
    expect(opened.status).toBe(201);
    const shift = await jsonOf(opened);
    expect(shift.currencyTotals).toHaveLength(3);

    // Legacy checkout (no payments, no discount, default 0% tax).
    const legacyRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'legacy-sale-1',
        lines: [{ productId, qty: 1, unitPriceMinor: 6000 }],
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        tenderedMinor: 7000,
      }),
    );
    expect(legacyRes.status).toBe(201);
    const legacySale = await jsonOf(legacyRes);
    expect(legacySale.tenderedMinor).toBe(7000);
    expect(legacySale.changeMinor).toBe(1000);
    expect(legacySale.payments).toHaveLength(1);
    expect(legacySale.payments[0]).toMatchObject({
      method: 'cash',
      amountMinor: 6000,
      tenderedMinor: 7000,
      changeMinor: 1000,
      usdCents: 6000,
      points: 0,
    });
    expect(legacySale.refundState).toBe('completed');
    expect(legacySale.taxUsdCents).toBe(0);
    expect(legacySale.lines[0]).toMatchObject({
      netLineTotalMinor: 6000,
      allocatedDiscountPaymentMinor: 0,
      taxRateBp: 0,
    });
    // Idempotent replay returns the original with 200.
    const replayRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'legacy-sale-1',
        lines: [{ productId, qty: 1, unitPriceMinor: 6000 }],
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        tenderedMinor: 7000,
      }),
    );
    expect(replayRes.status).toBe(200);
    expect((await jsonOf(replayRes)).id).toBe(legacySale.id);

    // Customer + v2 tax/loyalty settings.
    const createdCustomer = await customers.onRequestPost(
      requestContext('POST', '/api/customers', db, {
        name: 'Zaid',
        phone: '0999',
        email: 'zaid@example.com',
      }),
    );
    expect(createdCustomer.status).toBe(201);
    const customer = await jsonOf(createdCustomer);
    await db
      .prepare('UPDATE customers SET loyalty_points = 100 WHERE id = ?')
      .bind(customer.id)
      .run();
    for (const [key, value] of [
      ['tax_rate_bp', '1000'],
      ['tax_inclusive', '0'],
      ['loyalty_earn_rate', '2'],
      ['loyalty_point_value_usd_cents', '5'],
    ] as const) {
      await db
        .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(key, value)
        .run();
    }

    // Validation failures on split payments.
    const insufficientRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'sale-v2-insufficient',
        lines: [{ productId, qty: 1, unitPriceMinor: 5000 }],
        paymentCurrency: 'USD',
        payments: [{ method: 'card', amountMinor: 1000 }],
      }),
    );
    expect(insufficientRes.status).toBe(422);
    expect((await jsonOf(insufficientRes)).error.code).toBe('INSUFFICIENT_PAYMENT');

    const nonCashRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'sale-v2-noncash',
        lines: [{ productId, qty: 1, unitPriceMinor: 5000 }],
        paymentCurrency: 'USD',
        payments: [
          { method: 'card', amountMinor: 9000 },
          { method: 'cash', amountMinor: 1000 },
        ],
      }),
    );
    expect(nonCashRes.status).toBe(422);
    expect((await jsonOf(nonCashRes)).error.code).toBe('NON_CASH_EXCEEDS_TOTAL');

    // v2 split checkout: discount 1000, 10% exclusive tax, points + credit
    // + card + cash (tendered 10000).
    const v2Res = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'sale-v2-1',
        lines: [{ productId, qty: 2, unitPriceMinor: 5000 }],
        paymentCurrency: 'USD',
        discountTotalMinor: 1000,
        customerId: customer.id,
        note: 'hello',
        cashier: 'Ali',
        payments: [
          { method: 'points', points: 50 },
          { method: 'credit', amountMinor: 500 },
          { method: 'card', amountMinor: 1000, reference: 'CARD-1' },
          { method: 'cash', amountMinor: 10000 },
        ],
      }),
    );
    expect(v2Res.status).toBe(201);
    const sale = await jsonOf(v2Res);
    expect(sale).toMatchObject({
      subtotalUsdCents: 10900,
      discountUsdCents: 1000,
      netUsdCents: 9900,
      convertedSubtotalMinor: 10900,
      discountPaymentMinor: 1000,
      totalDueMinor: 9900,
      tenderedMinor: 9900,
      changeMinor: 0,
      paymentMethod: 'cash',
      taxUsdCents: 900,
      taxPaymentMinor: 900,
      taxInclusive: false,
      customerId: customer.id,
      customerName: 'Zaid',
      note: 'hello',
      cashier: 'Ali',
      pointsEarned: 193,
      pointsRedeemed: 50,
      pointsPaidUsdCents: 250,
      refundState: 'completed',
    });
    expect(sale.lines[0]).toMatchObject({
      lineTotalMinor: 10000,
      netLineTotalMinor: 9900,
      allocatedDiscountPaymentMinor: 1000,
      grossLineTotalUsdCents: 10000,
      allocatedDiscountUsdCents: 1000,
      netLineTotalUsdCents: 9000,
      netExTaxUsdCents: 9000,
      profitUsdCents: 7000,
      taxRateBp: 1000,
      taxUsdCents: 900,
      taxPaymentMinor: 900,
    });
    expect(sale.payments).toHaveLength(4);
    expect(sale.payments.map((p: any) => [p.method, p.amountMinor, p.usdCents])).toEqual([
      ['points', 250, 250],
      ['credit', 500, 500],
      ['card', 1000, 1000],
      ['cash', 8150, 8150],
    ]);
    expect(sale.payments[3]).toMatchObject({
      tenderedMinor: 10000,
      changeMinor: 1850,
    });
    expect(sale.payments[0].points).toBe(50);
    expect(sale.payments[2].reference).toBe('CARD-1');

    const customerAfterSale = await db
      .prepare(
        'SELECT loyalty_points, total_spent_usd_cents, visits, credit_balance_usd_cents FROM customers WHERE id = ?',
      )
      .bind(customer.id)
      .first();
    expect(customerAfterSale).toEqual({
      loyalty_points: 243,
      total_spent_usd_cents: 9900,
      visits: 1,
      credit_balance_usd_cents: 500,
    });

    // Reads + new filters.
    const listRes = await salesGet(
      requestContext(
        'GET',
        `/api/sales?customerId=${customer.id}&query=zaid&status=completed&days=1&limit=10`,
        db,
      ),
    );
    expect(listRes.status).toBe(200);
    const listed = await jsonOf(listRes);
    expect(listed.map((row: any) => row.id)).toContain(sale.id);
    const oneRes = await salesGet(
      requestContext('GET', `/api/sales/${sale.id}`, db, undefined, { id: String(sale.id) }),
    );
    expect((await jsonOf(oneRes)).payments).toHaveLength(4);

    // Store-credit refunds are unsupported: reject before writing anything.
    // The legacy path wrongly added a refund to customer debt.
    const rejectedCreditRes = await refundsPost(
      requestContext(
        'POST',
        `/api/sales/${sale.id}/refunds`,
        db,
        {
          clientRequestId: 'refund-credit-rejected',
          lines: [{ saleItemId: sale.lines[0].id, qty: 1, restock: true }],
          refundMethod: 'credit',
          reasonText: 'should not be accepted',
        },
        { id: String(sale.id) },
      ),
    );
    expect(rejectedCreditRes.status).toBe(422);
    expect((await jsonOf(rejectedCreditRes)).error.code).toBe('STORE_CREDIT_UNSUPPORTED');
    expect(
      await db
        .prepare('SELECT COUNT(*) AS n FROM refunds WHERE client_request_id = ?')
        .bind('refund-credit-rejected')
        .first(),
    ).toEqual({ n: 0 });

    // Partial refund in cash: tax + points reversal, no customer debt change.
    const refund1Res = await refundsPost(
      requestContext(
        'POST',
        `/api/sales/${sale.id}/refunds`,
        db,
        {
          clientRequestId: 'refund-1',
          lines: [{ saleItemId: sale.lines[0].id, qty: 1, restock: true }],
          refundMethod: 'cash',
          reasonText: '  keep it  ',
        },
        { id: String(sale.id) },
      ),
    );
    expect(refund1Res.status).toBe(201);
    const refund1 = await jsonOf(refund1Res);
    expect(refund1).toMatchObject({
      refundMethod: 'cash',
      paymentMethod: 'cash',
      reasonText: 'keep it',
      netUsdCents: 4950,
      taxUsdCents: 450,
      taxPaymentMinor: 450,
      totalDueMinor: 4950,
      pointsReversed: 97,
      creditUsdCents: 0,
    });
    expect(refund1.items[0]).toMatchObject({
      qty: 1,
      refundUsdCents: 4950,
      refundPaymentMinor: 4950,
      taxUsdCents: 450,
      taxPaymentMinor: 450,
    });
    expect(refund1.receiptSnapshot).toMatchObject({
      paymentMethod: 'cash',
      refundMethod: 'cash',
      taxUsdCents: 450,
    });
    let customerRow = await db
      .prepare(
        'SELECT loyalty_points, credit_balance_usd_cents FROM customers WHERE id = ?',
      )
      .bind(customer.id)
      .first();
    expect(customerRow).toEqual({ loyalty_points: 146, credit_balance_usd_cents: 500 });

    const partialList = await jsonOf(
      await salesGet(
        requestContext('GET', `/api/sales?status=partially_refunded&customerId=${customer.id}`, db),
      ),
    );
    expect(partialList.map((row: any) => row.id)).toEqual([sale.id]);
    expect(partialList[0]).toMatchObject({ status: 'completed', refundState: 'partially_refunded' });

    // Full remaining refund in cash: reverses remaining points, marks refunded.
    const refund2Res = await refundsPost(
      requestContext(
        'POST',
        `/api/sales/${sale.id}/refunds`,
        db,
        {
          clientRequestId: 'refund-2',
          lines: [{ saleItemId: sale.lines[0].id, qty: 1, restock: true }],
          refundMethod: 'cash',
          reason: 'changed_mind',
        },
        { id: String(sale.id) },
      ),
    );
    expect(refund2Res.status).toBe(201);
    const refund2 = await jsonOf(refund2Res);
    expect(refund2).toMatchObject({
      refundMethod: 'cash',
      paymentMethod: 'cash',
      netUsdCents: 4950,
      taxUsdCents: 450,
      pointsReversed: 96,
      creditUsdCents: 0,
    });
    customerRow = await db
      .prepare('SELECT loyalty_points, credit_balance_usd_cents FROM customers WHERE id = ?')
      .bind(customer.id)
      .first();
    expect(customerRow).toEqual({ loyalty_points: 50, credit_balance_usd_cents: 500 });

    const fullList = await jsonOf(
      await salesGet(
        requestContext('GET', `/api/sales?status=refunded&customerId=${customer.id}`, db),
      ),
    );
    expect(fullList[0]).toMatchObject({ status: 'refunded', refundState: 'refunded' });

    const returnsRes = await refundsList(
      requestContext('GET', `/api/returns?saleId=${sale.id}`, db),
    );
    const returns = await jsonOf(returnsRes);
    expect(returns).toHaveLength(2);
    expect(returns.every((r: any) => typeof r.refundMethod === 'string')).toBe(true);

    // Shift summary uses effective sale_payments (cash applied 8150, not
    // tendered 10000) and two cash refunds of 4950.
    const currentRes = await shiftsRequest(
      requestContext('GET', '/api/shifts/current', db),
    );
    const current = await jsonOf(currentRes);
    expect(current.open).not.toBeNull();
    expect(current.summary).toMatchObject({
      salesCount: 2,
      salesTotalUsdCents: 6000 + 9900,
      refundsCount: 2,
      refundsTotalUsdCents: 9900,
      expensesTotalUsdCents: 0,
    });
    expect(current.summary.expectedByCurrency).toEqual({
      USD: { cash: 6000 + 8150 - 9900, shamcash: 0 },
      TL: { cash: 0, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });
    expect(current.summary.countedByCurrency).toBeUndefined();

    const historyOpen = await jsonOf(
      await shiftsRequest(requestContext('GET', '/api/shifts/history', db)),
    );
    expect(historyOpen).toHaveLength(1);
    expect(historyOpen[0].shift.status).toBe('open');

    // Store-credit refunds are unsupported even when a customer exists.
    const creditRes = await refundsPost(
      requestContext(
        'POST',
        `/api/sales/${legacySale.id}/refunds`,
        db,
        {
          clientRequestId: 'refund-credit-no-customer',
          lines: [{ saleItemId: legacySale.lines[0].id, qty: 1, restock: true }],
          refundMethod: 'credit',
        },
        { id: String(legacySale.id) },
      ),
    );
    expect(creditRes.status).toBe(422);
    expect((await jsonOf(creditRes)).error.code).toBe('STORE_CREDIT_UNSUPPORTED');

    // Close the shift: stored expected/counted buckets appear in history.
    const countedCash = { USD: 6000 + 8150 - 9900, TL: 0, SYP: 0 };
    const closedRes = await shiftsRequest(
      requestContext(
        'POST',
        `/api/shifts/${shift.id}/close`,
        db,
        { countedCash, countedShamCash: { USD: 0, TL: 0, SYP: 0 } },
        { rest: `${shift.id}/close` },
      ),
    );
    expect(closedRes.status).toBe(200);
    const afterClose = await jsonOf(
      await shiftsRequest(requestContext('GET', '/api/shifts/current', db)),
    );
    expect(afterClose).toEqual({ open: null, summary: null });
    const historyClosed = await jsonOf(
      await shiftsRequest(requestContext('GET', '/api/shifts/history', db)),
    );
    expect(historyClosed[0].shift.status).toBe('closed');
    expect(historyClosed[0].expectedByCurrency.USD.cash).toBe(6000 + 8150 - 9900);
    expect(historyClosed[0].countedByCurrency.USD).toEqual({
      cash: 6000 + 8150 - 9900,
      shamcash: 0,
    });

    // Customer debt collection + replay + errors + delete guard.
    const debtRes = await customers.onRequestCollectDebt(
      requestContext(
        'POST',
        `/api/customers/${customer.id}/collect-debt`,
        db,
        {
          clientRequestId: 'debt-1',
          amountUsdCents: 300,
          method: 'cash',
          note: 'partial payment',
        },
        { id: String(customer.id) },
      ),
    );
    expect(debtRes.status).toBe(200);
    expect((await jsonOf(debtRes)).creditBalanceUsdCents).toBe(200);
    const debtReplay = await customers.onRequestCollectDebt(
      requestContext(
        'POST',
        `/api/customers/${customer.id}/collect-debt`,
        db,
        { clientRequestId: 'debt-1', amountUsdCents: 300, method: 'cash' },
        { id: String(customer.id) },
      ),
    );
    expect(debtReplay.status).toBe(200);
    expect((await jsonOf(debtReplay)).creditBalanceUsdCents).toBe(200);

    const tooMuch = await customers.onRequestCollectDebt(
      requestContext(
        'POST',
        `/api/customers/${customer.id}/collect-debt`,
        db,
        { amountUsdCents: 999999, method: 'cash' },
        { id: String(customer.id) },
      ),
    );
    expect(tooMuch.status).toBe(422);
    expect((await jsonOf(tooMuch)).error.code).toBe('DEBT_EXCEEDS_BALANCE');

    const blockedDelete = await customers.onRequestDelete(
      requestContext('DELETE', `/api/customers/${customer.id}`, db, {}, { id: String(customer.id) }),
    );
    expect(blockedDelete.status).toBe(409);
    expect((await jsonOf(blockedDelete)).error.code).toBe('CUSTOMER_HAS_DEBT');

    const collectRest = await customers.onRequestCollectDebt(
      requestContext(
        'POST',
        `/api/customers/${customer.id}/collect-debt`,
        db,
        { amountUsdCents: 200, method: 'wallet' },
        { id: String(customer.id) },
      ),
    );
    expect((await jsonOf(collectRest)).creditBalanceUsdCents).toBe(0);
    const noDebt = await customers.onRequestCollectDebt(
      requestContext(
        'POST',
        `/api/customers/${customer.id}/collect-debt`,
        db,
        { amountUsdCents: 1, method: 'cash' },
        { id: String(customer.id) },
      ),
    );
    expect(noDebt.status).toBe(422);
    expect((await jsonOf(noDebt)).error.code).toBe('NO_DEBT');

    // Customer search + patch + delete.
    const searched = await jsonOf(
      await customers.onRequestGet(requestContext('GET', '/api/customers?query=zai', db)),
    );
    expect(searched.map((c: any) => c.id)).toEqual([customer.id]);
    const patchedRes = await customers.onRequestPatch(
      requestContext(
        'PATCH',
        `/api/customers/${customer.id}`,
        db,
        { address: '  Main St  ', notes: null },
        { id: String(customer.id) },
      ),
    );
    expect(patchedRes.status).toBe(200);
    expect(await jsonOf(patchedRes)).toMatchObject({ address: 'Main St', notes: null });

    const deletedRes = await customers.onRequestDelete(
      requestContext('DELETE', `/api/customers/${customer.id}`, db, {}, { id: String(customer.id) }),
    );
    expect(deletedRes.status).toBe(200);
    expect(await jsonOf(deletedRes)).toEqual({ deleted: customer.id });
    const saleAfterDelete = await db
      .prepare('SELECT customer_id, customer_name FROM sales WHERE id = ?')
      .bind(sale.id)
      .first();
    expect(saleAfterDelete).toEqual({ customer_id: null, customer_name: 'Zaid' });
  });

  it('handles inclusive tax, split ShamCash receipt checks and ShamCash refunds', async () => {
    const db = await buildDb();
    const product = await db
      .prepare(
        `INSERT INTO products (sku, name_en, cost_usd_cents, on_hand, unit, base_unit, active)
         VALUES ('P-TAX', 'Taxed', 1000, 20, 'piece', 'piece', 1)`,
      )
      .run();
    const productId = Number(product.meta.last_row_id);
    const opened = await shiftsRequest(
      requestContext('POST', '/api/shifts/open', db, {
        floats: { USD: 0, TL: 0, SYP: 0 },
      }),
    );
    expect(opened.status).toBe(201);
    const shift = await jsonOf(opened);

    for (const [key, value] of [
      ['tax_rate_bp', '1500'],
      ['tax_inclusive', '1'],
    ] as const) {
      await db
        .prepare('UPDATE settings SET value = ? WHERE key = ?')
        .bind(value, key)
        .run();
    }

    // Inclusive 15% tax embedded in 115.00 USD.
    const saleRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'sc-sale-1',
        lines: [{ productId, qty: 1, unitPriceMinor: 11500 }],
        paymentCurrency: 'USD',
        payments: [
          { method: 'shamcash', amountMinor: 11500, shamcashReceiptNo: ' SC-1 ' },
        ],
      }),
    );
    expect(saleRes.status).toBe(201);
    const sale = await jsonOf(saleRes);
    expect(sale).toMatchObject({
      paymentMethod: 'shamcash',
      shamcashReceiptNo: 'SC-1',
      tenderedMinor: null,
      changeMinor: null,
      taxInclusive: true,
      taxUsdCents: 1500,
      taxPaymentMinor: 1500,
      convertedSubtotalMinor: 11500,
      totalDueMinor: 11500,
      netUsdCents: 11500,
    });
    expect(sale.lines[0]).toMatchObject({
      lineTotalMinor: 11500,
      taxRateBp: 1500,
      taxUsdCents: 1500,
      taxPaymentMinor: 1500,
      netLineTotalMinor: 11500,
      netExTaxUsdCents: 10000,
      profitUsdCents: 10500,
    });
    expect(sale.payments).toEqual([
      expect.objectContaining({
        method: 'shamcash',
        amountMinor: 11500,
        tenderedMinor: null,
        changeMinor: null,
        shamcashReceiptNo: 'SC-1',
      }),
    ]);

    const dupRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'sc-sale-dup',
        lines: [{ productId, qty: 1, unitPriceMinor: 11500 }],
        paymentCurrency: 'USD',
        payments: [
          { method: 'shamcash', amountMinor: 11500, shamcashReceiptNo: 'SC-1' },
        ],
      }),
    );
    expect(dupRes.status).toBe(409);
    const dupBody = await jsonOf(dupRes);
    expect(dupBody.error.code).toBe('DUPLICATE_SHAMCASH');
    expect(dupBody.error.details.earlier.saleId).toBe(sale.id);

    const zeroRes = await salesPost(
      requestContext('POST', '/api/sales', db, {
        clientRequestId: 'sc-sale-zero',
        lines: [{ productId, qty: 1, unitPriceMinor: 11500 }],
        discountTotalMinor: 11500,
        paymentCurrency: 'USD',
        payments: [{ method: 'shamcash', amountMinor: 1, shamcashReceiptNo: 'SC-ZERO' }],
      }),
    );
    expect(zeroRes.status).toBe(422);
    expect((await jsonOf(zeroRes)).error.code).toBe('ZERO_TOTAL_SHAMCASH');

    const unconfirmed = await refundsPost(
      requestContext(
        'POST',
        `/api/sales/${sale.id}/refunds`,
        db,
        { clientRequestId: 'sc-refund-1' },
        { id: String(sale.id) },
      ),
    );
    expect(unconfirmed.status).toBe(422);
    expect((await jsonOf(unconfirmed)).error.code).toBe('SHAMCASH_REFUND_NOT_CONFIRMED');

    const refundRes = await refundsPost(
      requestContext(
        'POST',
        `/api/sales/${sale.id}/refunds`,
        db,
        { clientRequestId: 'sc-refund-2', shamcashSentConfirmed: true },
        { id: String(sale.id) },
      ),
    );
    expect(refundRes.status).toBe(201);
    const refund = await jsonOf(refundRes);
    expect(refund).toMatchObject({
      paymentMethod: 'shamcash',
      refundMethod: 'shamcash',
      netUsdCents: 11500,
      taxUsdCents: 1500,
      taxPaymentMinor: 1500,
      totalDueMinor: 11500,
      shamcashSentConfirmed: true,
    });
    expect(refund.items[0]).toMatchObject({
      taxUsdCents: 1500,
      taxPaymentMinor: 1500,
      refundUsdCents: 11500,
      refundPaymentMinor: 11500,
    });
    expect(refund.receiptSnapshot).toMatchObject({
      paymentMethod: 'shamcash',
      refundMethod: 'shamcash',
      taxUsdCents: 1500,
    });

    // ShamCash sale + ShamCash refund cancel out in the drawer bucket.
    const current = await jsonOf(
      await shiftsRequest(requestContext('GET', '/api/shifts/current', db)),
    );
    expect(current.summary.expectedByCurrency).toEqual({
      USD: { cash: 0, shamcash: 0 },
      TL: { cash: 0, shamcash: 0 },
      SYP: { cash: 0, shamcash: 0 },
    });

    // Close with matching counts.
    const closed = await shiftsRequest(
      requestContext(
        'POST',
        `/api/shifts/${shift.id}/close`,
        db,
        { countedCash: { USD: 0, TL: 0, SYP: 0 }, countedShamCash: { USD: 0, TL: 0, SYP: 0 } },
        { rest: `${shift.id}/close` },
      ),
    );
    expect(closed.status).toBe(200);
  });
});

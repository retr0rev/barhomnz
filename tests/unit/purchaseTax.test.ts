// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  computePurchaseTaxUsdCents,
  onRequestDelete,
  onRequestGet,
  onRequestPatch,
  onRequestPost,
  type PurchaseDto,
} from '../../server/api/purchases';
import { onRequestPost as postSupplierPayment } from '../../server/api/supplierPayments';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function seedProduct(db: DatabaseHandle, sku: string, name: string): Promise<number> {
  return insertRow(db, 'products', {
    sku,
    name_en: name,
    cost_usd_cents: 0,
    on_hand: 0,
    unit: 'piece',
    base_unit: 'piece',
  });
}

interface JournalLineRow {
  systemKey: string;
  debit: number;
  credit: number;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
}

async function activePurchaseEntryLines(
  db: DatabaseHandle,
  purchaseId: number,
): Promise<{ entryId: number; lines: JournalLineRow[] } | null> {
  const entry = await db
    .prepare(
      `SELECT id FROM journal_entries
        WHERE source_type = 'purchase' AND source_id = ?
          AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL`,
    )
    .bind(purchaseId)
    .first<{ id: number }>();
  if (!entry) return null;
  const { results } = await db
    .prepare(
      `SELECT a.system_key AS systemKey,
              jl.debit_usd_cents AS debit, jl.credit_usd_cents AS credit,
              jl.party_type AS partyType, jl.party_id AS partyId,
              jl.party_name AS partyName
         FROM journal_lines jl
         JOIN accounts a ON a.id = jl.account_id
        WHERE jl.entry_id = ?
        ORDER BY jl.id ASC`,
    )
    .bind(entry.id)
    .all<JournalLineRow>();
  return { entryId: entry.id, lines: results };
}

function lineFor(lines: JournalLineRow[], systemKey: string): JournalLineRow {
  const found = lines.find((line) => line.systemKey === systemKey);
  if (!found) throw new Error(`Missing journal line for ${systemKey}`);
  return found;
}

describe('computePurchaseTaxUsdCents', () => {
  it('computes half-up integer tax in basis points', () => {
    expect(computePurchaseTaxUsdCents(2500, 1500)).toBe(375);
    expect(computePurchaseTaxUsdCents(333, 1500)).toBe(50); // 49.95 -> 50
    expect(computePurchaseTaxUsdCents(101, 500)).toBe(5); // 5.05 -> 5
    expect(computePurchaseTaxUsdCents(100, 500)).toBe(5);
    expect(computePurchaseTaxUsdCents(1, 5000)).toBe(1); // 0.5 -> 1
    expect(computePurchaseTaxUsdCents(500, 10000)).toBe(500); // 100%
    expect(computePurchaseTaxUsdCents(2500, 0)).toBe(0);
    expect(computePurchaseTaxUsdCents(0, 1500)).toBe(0);
  });
});

describe('purchase input VAT (API + posting)', () => {
  it('creates a taxed invoice, stores tax columns, exposes DTO fields and posts input VAT', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Tax Supplier' });
    const p1 = await seedProduct(db, 'TAX-1', 'Product 1');
    const p2 = await seedProduct(db, 'TAX-2', 'Product 2');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-create-1',
          supplierId,
          invoiceRef: 'INV-TAX-1',
          lines: [
            { productId: p1, qty: 2, unitCostUsdCents: 1000 },
            { productId: p2, qty: 1, unitCostUsdCents: 500 },
          ],
          landedCost: { amountUsdCents: 100 },
          taxRateBp: 1500,
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    // Base = 2*1000 + 1*500 = 2500; tax = 15% = 375; landed is excluded from
    // both the tax base and the supplier payable.
    expect(body.totalCostUsdCents).toBe(2500);
    expect(body.taxRateBp).toBe(1500);
    expect(body.taxUsdCents).toBe(375);
    expect(body.totalDueUsdCents).toBe(2875);
    expect(body.landedCostUsdCents).toBe(100);
    expect(body.balanceUsdCents).toBe(2875);
    expect(body.paymentStatus).toBe('unpaid');

    const row = await db
      .prepare('SELECT tax_rate_bp, tax_usd_cents FROM purchases WHERE id = ?')
      .bind(body.id)
      .first<{ tax_rate_bp: number; tax_usd_cents: number }>();
    expect(row).toEqual({ tax_rate_bp: 1500, tax_usd_cents: 375 });

    const posted = await activePurchaseEntryLines(db, body.id);
    expect(posted).not.toBeNull();
    const lines = posted?.lines ?? [];
    expect(lineFor(lines, 'inventory')).toMatchObject({ debit: 2600, credit: 0 });
    expect(lineFor(lines, 'tax_receivable')).toMatchObject({ debit: 375, credit: 0 });
    expect(lineFor(lines, 'ap')).toMatchObject({
      debit: 0,
      credit: 2875,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Tax Supplier',
    });
    expect(lineFor(lines, 'accrued_liabilities')).toMatchObject({ debit: 0, credit: 100 });
    const totalDebit = lines.reduce((sum, line) => sum + line.debit, 0);
    const totalCredit = lines.reduce((sum, line) => sum + line.credit, 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(2975);
  });

  it('rounds tax half-up through the handler and accepts 0..100%', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Round Supplier' });
    const productId = await seedProduct(db, 'TAX-ROUND', 'Round product');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-round-1',
          supplierId,
          lines: [{ productId, qty: 1, unitCostUsdCents: 333 }],
          taxRateBp: 1500,
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    expect(body.taxUsdCents).toBe(50);
    expect(body.totalDueUsdCents).toBe(383);

    const maxRes = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-max-1',
          supplierId,
          lines: [{ productId, qty: 1, unitCostUsdCents: 500 }],
          taxRateBp: 10000,
        }),
      ),
    );
    expect(maxRes.status).toBe(201);
    const maxBody = await readJson<PurchaseDto>(maxRes);
    expect(maxBody.taxUsdCents).toBe(500);
    expect(maxBody.totalDueUsdCents).toBe(1000);
  });

  it('defaults tax to 0 when omitted and posts no tax line', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Plain Supplier' });
    const productId = await seedProduct(db, 'TAX-NONE', 'No tax product');

    const response = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-none-1',
          supplierId,
          lines: [{ productId, qty: 3, unitCostUsdCents: 1000 }],
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = await readJson<PurchaseDto>(response);
    expect(body.taxRateBp).toBe(0);
    expect(body.taxUsdCents).toBe(0);
    expect(body.totalDueUsdCents).toBe(3000);
    expect(body.balanceUsdCents).toBe(3000);

    const posted = await activePurchaseEntryLines(db, body.id);
    const lines = posted?.lines ?? [];
    expect(lineFor(lines, 'inventory')).toMatchObject({ debit: 3000 });
    expect(lineFor(lines, 'ap')).toMatchObject({ credit: 3000 });
    expect(lines.find((line) => line.systemKey === 'tax_receivable')).toBeUndefined();
  });

  it('rejects taxRateBp outside 0..10000 or non-integer', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Bad Tax Supplier' });
    const productId = await seedProduct(db, 'TAX-BAD', 'Bad tax product');

    for (const [key, taxRateBp] of [
      ['tax-bad-high', 10001],
      ['tax-bad-negative', -1],
      ['tax-bad-float', 12.5],
    ] as const) {
      const response = await onRequestPost(
        ctx(
          db,
          jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
            clientRequestId: key,
            supplierId,
            lines: [{ productId, qty: 1, unitCostUsdCents: 100 }],
            taxRateBp,
          }),
        ),
      );
      expect(response.status).toBe(400);
      const error = await readJson<{ error: { code: string } }>(response);
      expect(error.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('includes tax in supplier payments, balance and payment status', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Pay Supplier' });
    const productId = await seedProduct(db, 'TAX-PAY', 'Pay product');

    const created = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-pay-create',
          supplierId,
          lines: [{ productId, qty: 1, unitCostUsdCents: 2500 }],
          taxRateBp: 1500,
        }),
      ),
    );
    expect(created.status).toBe(201);
    const purchase = await readJson<PurchaseDto>(created);
    expect(purchase.totalDueUsdCents).toBe(2875);

    const overpay = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'tax-pay-over',
          purchaseId: purchase.id,
          amountUsdCents: 2876,
          method: 'cash',
        }),
      ),
    );
    expect(overpay.status).toBe(422);
    const overBody = await overpay.json();
    expect(overBody).toMatchObject({
      error: {
        code: 'PAYMENT_EXCEEDS_BALANCE',
        details: { remainingUsdCents: 2875, requestedUsdCents: 2876 },
      },
    });

    const partial = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'tax-pay-partial',
          purchaseId: purchase.id,
          amountUsdCents: 1000,
          method: 'cash',
        }),
      ),
    );
    expect(partial.status).toBe(201);

    const afterPartial = await readJson<PurchaseDto[]>(
      await onRequestGet(ctx(db, new Request('http://127.0.0.1/api/purchases'))),
    );
    expect(afterPartial[0]).toMatchObject({
      taxUsdCents: 375,
      totalDueUsdCents: 2875,
      paidUsdCents: 1000,
      balanceUsdCents: 1875,
      paymentStatus: 'partial',
    });

    const finalPay = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'tax-pay-final',
          purchaseId: purchase.id,
          amountUsdCents: 1875,
          method: 'cash',
        }),
      ),
    );
    expect(finalPay.status).toBe(201);

    const afterPaid = await readJson<PurchaseDto[]>(
      await onRequestGet(ctx(db, new Request('http://127.0.0.1/api/purchases'))),
    );
    expect(afterPaid[0]).toMatchObject({
      paidUsdCents: 2875,
      balanceUsdCents: 0,
      paymentStatus: 'paid',
    });
  });

  it('recalculates tax on PATCH, reposts journals and guards paid totals incl. tax', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Edit Tax Supplier' });
    const productId = await seedProduct(db, 'TAX-EDIT', 'Edit product');

    const created = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-edit-create',
          supplierId,
          lines: [{ productId, qty: 2, unitCostUsdCents: 1250 }],
          landedCost: { amountUsdCents: 100 },
          taxRateBp: 1500,
        }),
      ),
    );
    expect(created.status).toBe(201);
    const initial = await readJson<PurchaseDto>(created);
    expect(initial.taxUsdCents).toBe(375);
    expect(initial.totalDueUsdCents).toBe(2875);

    const patched = await onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${initial.id}`, 'PATCH', {
          clientRequestId: 'tax-edit-1',
          supplierId,
          lines: [{ productId, qty: 2, unitCostUsdCents: 1250 }],
          landedCost: { amountUsdCents: 100 },
          taxRateBp: 1000,
        }),
        { id: String(initial.id) },
      ),
    );
    expect(patched.status).toBe(200);
    const edited = await readJson<PurchaseDto>(patched);
    expect(edited.taxRateBp).toBe(1000);
    expect(edited.taxUsdCents).toBe(250);
    expect(edited.totalDueUsdCents).toBe(2750);
    expect(edited.balanceUsdCents).toBe(2750);

    const row = await db
      .prepare('SELECT tax_rate_bp, tax_usd_cents FROM purchases WHERE id = ?')
      .bind(initial.id)
      .first<{ tax_rate_bp: number; tax_usd_cents: number }>();
    expect(row).toEqual({ tax_rate_bp: 1000, tax_usd_cents: 250 });

    const edit = await db
      .prepare('SELECT before_json, after_json FROM purchase_edits WHERE client_request_id = ?')
      .bind('tax-edit-1')
      .first<{ before_json: string; after_json: string }>();
    expect(JSON.parse(edit?.after_json ?? '{}')).toMatchObject({
      taxRateBp: 1000,
      taxUsdCents: 250,
      totalDueUsdCents: 2750,
    });
    expect(JSON.parse(edit?.before_json ?? '{}')).toMatchObject({
      taxRateBp: 1500,
      taxUsdCents: 375,
    });

    const posted = await activePurchaseEntryLines(db, initial.id);
    const lines = posted?.lines ?? [];
    expect(lineFor(lines, 'inventory')).toMatchObject({ debit: 2600 });
    expect(lineFor(lines, 'tax_receivable')).toMatchObject({ debit: 250 });
    expect(lineFor(lines, 'ap')).toMatchObject({ credit: 2750, partyName: 'Edit Tax Supplier' });
    expect(lineFor(lines, 'accrued_liabilities')).toMatchObject({ credit: 100 });
    const totalDebit = lines.reduce((sum, line) => sum + line.debit, 0);
    const totalCredit = lines.reduce((sum, line) => sum + line.credit, 0);
    expect(totalDebit).toBe(totalCredit);

    // Omitting taxRateBp on a full-state PATCH clears the tax back to 0.
    const cleared = await onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${initial.id}`, 'PATCH', {
          clientRequestId: 'tax-edit-clear',
          supplierId,
          lines: [{ productId, qty: 2, unitCostUsdCents: 1250 }],
        }),
        { id: String(initial.id) },
      ),
    );
    expect(cleared.status).toBe(200);
    const clearedBody = await readJson<PurchaseDto>(cleared);
    expect(clearedBody.taxRateBp).toBe(0);
    expect(clearedBody.taxUsdCents).toBe(0);
    expect(clearedBody.totalDueUsdCents).toBe(2500);
    const clearedLines = (await activePurchaseEntryLines(db, initial.id))?.lines ?? [];
    expect(clearedLines.find((line) => line.systemKey === 'tax_receivable')).toBeUndefined();
    expect(lineFor(clearedLines, 'ap')).toMatchObject({ credit: 2500 });

    // Paid amount is compared against the new tax-inclusive total.
    const p2 = await seedProduct(db, 'TAX-EDIT-2', 'Edit product 2');
    const paidPurchaseRes = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-edit-paid-create',
          supplierId,
          lines: [{ productId: p2, qty: 2, unitCostUsdCents: 500 }],
          taxRateBp: 1500,
        }),
      ),
    );
    const paidPurchase = await readJson<PurchaseDto>(paidPurchaseRes);
    expect(paidPurchase.totalDueUsdCents).toBe(1150);
    const payRes = await postSupplierPayment(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/supplier-payments', 'POST', {
          clientRequestId: 'tax-edit-paid-pay',
          purchaseId: paidPurchase.id,
          amountUsdCents: 1100,
          method: 'cash',
        }),
      ),
    );
    expect(payRes.status).toBe(201);
    const blocked = await onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${paidPurchase.id}`, 'PATCH', {
          clientRequestId: 'tax-edit-paid-patch',
          supplierId,
          lines: [{ productId: p2, qty: 1, unitCostUsdCents: 500 }],
          taxRateBp: 1500,
        }),
        { id: String(paidPurchase.id) },
      ),
    );
    expect(blocked.status).toBe(422);
    const blockedBody = await blocked.json();
    expect(blockedBody).toMatchObject({
      error: { code: 'PAID_EXCEEDS_TOTAL', details: { paidUsdCents: 1100, totalUsdCents: 575 } },
    });
  });

  it('reverses the tax-inclusive purchase entry on delete', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const supplierId = await insertRow(db, 'suppliers', { name: 'Delete Tax Supplier' });
    const productId = await seedProduct(db, 'TAX-DEL', 'Delete product');

    const created = await onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/purchases', 'POST', {
          clientRequestId: 'tax-del-create',
          supplierId,
          lines: [{ productId, qty: 1, unitCostUsdCents: 1000 }],
          taxRateBp: 1500,
        }),
      ),
    );
    expect(created.status).toBe(201);
    const purchase = await readJson<PurchaseDto>(created);
    expect(await activePurchaseEntryLines(db, purchase.id)).not.toBeNull();

    const deleted = await onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/purchases/${purchase.id}`, 'DELETE', {
          clientRequestId: 'tax-del-delete',
        }),
        { id: String(purchase.id) },
      ),
    );
    expect(deleted.status).toBe(200);
    expect(await activePurchaseEntryLines(db, purchase.id)).toBeNull();
    const row = await db
      .prepare('SELECT id FROM purchases WHERE id = ?')
      .bind(purchase.id)
      .first<{ id: number }>();
    expect(row).toBeNull();
  });
});

// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore -- test-only import of the local SQLite shim
import { openDatabase } from '../../server/sqlite.mjs';
import { onRequestPost as salesPost } from '../../server/api/sales';
import { onRequestGet as purchasesGet, onRequestPost as purchasesPost } from '../../server/api/purchases';
import {
  onRequestDelete as supplierPaymentDelete,
  onRequestGet as supplierPaymentsGet,
} from '../../server/api/supplierPayments';
import { onRequestPost as suppliersPost } from '../../server/api/suppliers';
import * as customers from '../../server/api/customers';
import { onRequest as shiftsRequest } from '../../server/api/shifts';
import { computeShiftTotals } from '../../server/api/_lib/shiftMath';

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
  const dir = mkdtempSync(join(tmpdir(), 'barhomnz-supplier-offset-'));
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

function ctx(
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
    data: { actor: { email: 'owner@shop.local', source: 'local', role: 'owner' } },
  };
}

async function seedShiftAndProduct(db: any): Promise<{ shiftId: number; productId: number }> {
  const prod = await db
    .prepare(
      `INSERT INTO products (sku, name_en, name_ar, cost_usd_cents, on_hand, unit, base_unit, active)
       VALUES ('OFF-1', 'Item One', 'صنف واحد', 1000, 100, 'piece', 'piece', 1)`,
    )
    .run();
  const opened = await shiftsRequest(
    ctx('POST', '/api/shifts/open', db, { floats: { USD: 5000, TL: 0, SYP: 0 } }),
  );
  expect(opened.status).toBe(201);
  const shift = await opened.json();
  return { shiftId: shift.id, productId: Number(prod.meta.last_row_id) };
}

async function createSupplier(db: any, name: string): Promise<number> {
  const res = await suppliersPost(ctx('POST', '/api/suppliers', db, { name }));
  expect(res.status).toBe(201);
  return (await res.json()).id;
}

async function createPurchase(
  db: any,
  supplierId: number,
  productId: number,
  qty: number,
  unitCostUsdCents: number,
  receivedDate: string,
  reqId: string,
  invoiceRef?: string,
): Promise<number> {
  const res = await purchasesPost(
    ctx('POST', '/api/purchases', db, {
      clientRequestId: reqId,
      supplierId,
      receivedDate,
      invoiceRef: invoiceRef ?? null,
      lines: [{ productId, qty, unit: 'piece', unitCostUsdCents }],
    }),
  );
  expect(res.status).toBe(201);
  return (await res.json()).id;
}

describe('Customer <-> Supplier sale-to-purchase contra offset', () => {
  it('deducts a credit sale from a specifically chosen unpaid purchase invoice via linkedSupplierId without touching cash drawer', async () => {
    const db = await buildDb();
    const { shiftId, productId } = await seedShiftAndProduct(db);

    const supplierId = await createSupplier(db, 'شركة النور للمواد');
    const p1 = await createPurchase(db, supplierId, productId, 10, 1000, '2026-12-01', 'po-1', 'INV-01'); // $100
    const p2 = await createPurchase(db, supplierId, productId, 6, 1000, '2026-12-05', 'po-2', 'INV-02'); // $60

    // Customer with a DIFFERENT name explicitly linked to the supplier.
    const custRes = await customers.onRequestPost(
      ctx('POST', '/api/customers', db, {
        name: 'أبو علي (عميل مرتبط)',
        linkedSupplierId: supplierId,
      }),
    );
    expect(custRes.status).toBe(201);
    const customer = await custRes.json();
    expect(customer.linkedSupplierId).toBe(supplierId);
    expect(customer.matchedSupplierId).toBe(supplierId);
    expect(customer.supplierUnpaidUsdCents).toBe(16000);

    // Record a $40 credit sale targeting purchase #2 explicitly.
    const saleRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'sale-target-p2',
        paymentCurrency: 'USD',
        customerId: customer.id,
        lines: [{ productId, qty: 2, unit: 'piece', unitPriceMinor: 2000 }], // $40
        payments: [{ method: 'credit', amountMinor: 4000 }],
        supplierOffset: { enabled: true, supplierId, purchaseId: p2 },
      }),
    );
    expect(saleRes.status).toBe(201);
    const sale = await saleRes.json();
    expect(sale.supplierOffsets).toHaveLength(1);
    expect(sale.supplierOffsets[0]).toMatchObject({
      supplierId,
      purchaseId: p2,
      amountUsdCents: 4000,
    });

    // Purchase #2 drops from $60 -> $20 (partial); Purchase #1 stays $100 (unpaid).
    const allPurchases = await (await purchasesGet(ctx('GET', `/api/purchases?supplierId=${supplierId}`, db))).json();
    const dto1 = allPurchases.find((p: any) => p.id === p1);
    const dto2 = allPurchases.find((p: any) => p.id === p2);
    expect(dto1.balanceUsdCents).toBe(10000);
    expect(dto1.paymentStatus).toBe('unpaid');
    expect(dto2.paidUsdCents).toBe(4000);
    expect(dto2.balanceUsdCents).toBe(2000);
    expect(dto2.paymentStatus).toBe('partial');

    // Supplier payment DTO exposes offset metadata and null shiftId.
    const spList = await (
      await supplierPaymentsGet(ctx('GET', `/api/supplier-payments?purchaseId=${p2}`, db))
    ).json();
    expect(spList).toHaveLength(1);
    expect(spList[0].shiftId).toBeNull();
    expect(spList[0].offsetSaleId).toBe(sale.id);
    expect(spList[0].offsetReceiptNo).toBe(sale.receiptNo);

    // Shift expected USD cash drawer is still exactly the $50 opening float!
    const expected = await computeShiftTotals(db, shiftId);
    expect(expected.USD.expectedCash).toBe(5000);
    expect(expected.USD.expectedShamCash).toBe(0);

    // Customer balance (both stored and AR ledger) is 0!
    const customersList = await (await customers.onRequestGet(ctx('GET', '/api/customers', db))).json();
    const updatedCustomer = customersList.find((c: any) => c.id === customer.id);
    expect(updatedCustomer.creditBalanceUsdCents).toBe(0);
    expect(updatedCustomer.ledgerBalanceUsdCents).toBe(0);
    expect(updatedCustomer.supplierUnpaidUsdCents).toBe(12000);

    // Double-entry trial balance is 100% balanced, and supplier_payment entry credits AR (not Cash).
    const totals = (await db
      .prepare(
        `SELECT SUM(l.debit_usd_cents) AS dr, SUM(l.credit_usd_cents) AS cr
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
          WHERE e.voided_by_entry_id IS NULL`,
      )
      .first()) as { dr: number; cr: number };
    expect(totals.dr).toBe(totals.cr);

    const offsetJournal = await db
      .prepare(
        `SELECT a.system_key, l.debit_usd_cents, l.credit_usd_cents, l.party_type, l.party_id
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE e.source_type = 'supplier_payment' AND e.source_id = ?
          ORDER BY l.id ASC`,
      )
      .bind(sale.supplierOffsets[0].supplierPaymentId)
      .all();
    expect(offsetJournal.results).toEqual([
      { system_key: 'ap', debit_usd_cents: 4000, credit_usd_cents: 0, party_type: 'supplier', party_id: supplierId },
      { system_key: 'ar', debit_usd_cents: 0, credit_usd_cents: 4000, party_type: 'customer', party_id: customer.id },
    ]);
  });

  it('auto-matches by normalized name and allocates FIFO across multiple unpaid purchases oldest-first', async () => {
    const db = await buildDb();
    const { productId } = await seedShiftAndProduct(db);

    const supplierId = await createSupplier(db, 'أحمد للتجارة');
    const pOld = await createPurchase(db, supplierId, productId, 5, 1000, '2026-11-10', 'fifo-1'); // $50
    const pNew = await createPurchase(db, supplierId, productId, 8, 1000, '2026-11-20', 'fifo-2'); // $80

    // Customer with identical name (no explicit linkedSupplierId).
    const custRes = await customers.onRequestPost(
      ctx('POST', '/api/customers', db, { name: '  أحمد للتجارة  ' }),
    );
    expect(custRes.status).toBe(201);
    const customer = await custRes.json();
    expect(customer.linkedSupplierId).toBeNull();
    expect(customer.matchedSupplierId).toBe(supplierId);
    expect(customer.supplierUnpaidUsdCents).toBe(13000);

    // Endpoint lists unpaid purchases oldest-first.
    const spEndpoint = await customers.onRequestSupplierPurchases(
      ctx('GET', `/api/customers/${customer.id}/supplier-purchases`, db, undefined, {
        id: String(customer.id),
      }),
    );
    expect(spEndpoint.status).toBe(200);
    const spData = await spEndpoint.json();
    expect(spData.supplierId).toBe(supplierId);
    expect(spData.totalUnpaidUsdCents).toBe(13000);
    expect(spData.purchases.map((p: any) => p.id)).toEqual([pOld, pNew]);

    // Credit sale of $90 auto-allocates $50 to pOld (paid) + $40 to pNew (partial $40 left).
    const saleRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'sale-fifo-auto',
        paymentCurrency: 'USD',
        customerId: customer.id,
        lines: [{ productId, qty: 3, unit: 'piece', unitPriceMinor: 3000 }], // $90
        payments: [{ method: 'credit', amountMinor: 9000 }],
      }),
    );
    expect(saleRes.status).toBe(201);
    const sale = await saleRes.json();
    expect(sale.supplierOffsets).toHaveLength(2);
    expect(sale.supplierOffsets[0]).toMatchObject({ purchaseId: pOld, amountUsdCents: 5000 });
    expect(sale.supplierOffsets[1]).toMatchObject({ purchaseId: pNew, amountUsdCents: 4000 });

    const allPurchases = await (await purchasesGet(ctx('GET', `/api/purchases?supplierId=${supplierId}`, db))).json();
    expect(allPurchases.find((p: any) => p.id === pOld).paymentStatus).toBe('paid');
    expect(allPurchases.find((p: any) => p.id === pNew).balanceUsdCents).toBe(4000);
  });

  it('caps offset at total unpaid purchases, leaves excess on customer credit, and respects net credit limit', async () => {
    const db = await buildDb();
    const { productId } = await seedShiftAndProduct(db);

    const supplierId = await createSupplier(db, 'مورد جملة');
    const p1 = await createPurchase(db, supplierId, productId, 10, 1000, '2026-12-01', 'cap-1'); // $100

    // Customer has credit limit of $50 — a $130 credit sale should SUCCEED because
    // $100 is offset against AP and only $30 increases AR (<= $50).
    const custRes = await customers.onRequestPost(
      ctx('POST', '/api/customers', db, {
        name: 'مورد جملة',
        creditLimitUsdCents: 5000,
      }),
    );
    const customer = await custRes.json();

    const saleRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'sale-cap-excess',
        paymentCurrency: 'USD',
        customerId: customer.id,
        finalTotalMinor: 13000, // $130 quick final-total sale!
        lines: [{ productId, qty: 5, unit: 'piece' }],
        payments: [{ method: 'credit', amountMinor: 13000 }],
      }),
    );
    expect(saleRes.status).toBe(201);
    const sale = await saleRes.json();
    expect(sale.supplierOffsets).toHaveLength(1);
    expect(sale.supplierOffsets[0]).toMatchObject({ purchaseId: p1, amountUsdCents: 10000 });

    const customersList = await (await customers.onRequestGet(ctx('GET', '/api/customers', db))).json();
    const updated = customersList.find((c: any) => c.id === customer.id);
    expect(updated.creditBalanceUsdCents).toBe(3000);
    expect(updated.ledgerBalanceUsdCents).toBe(3000);
    expect(updated.supplierUnpaidUsdCents).toBe(0);
  });

  it('respects explicit opt-out and restores customer credit balance when voiding an offset payment', async () => {
    const db = await buildDb();
    const { productId } = await seedShiftAndProduct(db);

    const supplierId = await createSupplier(db, 'مورد تجريبي');
    const p1 = await createPurchase(db, supplierId, productId, 10, 1000, '2026-12-01', 'opt-1'); // $100
    const custRes = await customers.onRequestPost(
      ctx('POST', '/api/customers', db, { name: 'مورد تجريبي' }),
    );
    const customer = await custRes.json();

    // 1. Opt-out leaves purchase untouched and records $25 customer debt.
    const optOutSale = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'sale-opt-out',
        paymentCurrency: 'USD',
        customerId: customer.id,
        lines: [{ productId, qty: 1, unit: 'piece', unitPriceMinor: 2500 }],
        payments: [{ method: 'credit', amountMinor: 2500 }],
        supplierOffset: { enabled: false },
      }),
    );
    expect(optOutSale.status).toBe(201);
    expect((await optOutSale.json()).supplierOffsets).toBeUndefined();

    // 2. Second sale ($30) WITH offset deducts $30 from p1.
    const offsetSaleRes = await salesPost(
      ctx('POST', '/api/sales', db, {
        clientRequestId: 'sale-with-offset',
        paymentCurrency: 'USD',
        customerId: customer.id,
        lines: [{ productId, qty: 1, unit: 'piece', unitPriceMinor: 3000 }],
        payments: [{ method: 'credit', amountMinor: 3000 }],
      }),
    );
    expect(offsetSaleRes.status).toBe(201);
    const offsetSale = await offsetSaleRes.json();
    const paymentId = offsetSale.supplierOffsets[0].supplierPaymentId;

    // Voiding the offset payment restores purchase balance to $100 and customer debt to $25 + $30 = $55.
    const voidRes = await supplierPaymentDelete(
      ctx('DELETE', `/api/supplier-payments/${paymentId}`, db, undefined, {
        id: String(paymentId),
      }),
    );
    expect(voidRes.status).toBe(200);

    const allPurchases = await (await purchasesGet(ctx('GET', `/api/purchases?supplierId=${supplierId}`, db))).json();
    expect(allPurchases.find((p: any) => p.id === p1).balanceUsdCents).toBe(10000);

    const customersList = await (await customers.onRequestGet(ctx('GET', '/api/customers', db))).json();
    const updated = customersList.find((c: any) => c.id === customer.id);
    expect(updated.creditBalanceUsdCents).toBe(5500);
    expect(updated.ledgerBalanceUsdCents).toBe(5500);
  });
});

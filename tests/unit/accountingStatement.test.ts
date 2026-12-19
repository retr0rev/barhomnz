// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as reportsApi from '../../server/api/accountingReports';
import * as customersApi from '../../server/api/customers';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const MANAGER = {
  email: 'manager1',
  username: 'manager1',
  source: 'password' as const,
  role: 'manager',
  permissions: ['accounting_view', 'accounting_manage'],
  userId: 2,
};

function ctx(db: DatabaseHandle, request: Request, params?: Record<string, string>) {
  return { request, env: { DB: db }, params: params ?? {}, data: { actor: MANAGER } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function getReq(url: string): Request {
  return new Request(url, { method: 'GET' });
}

async function today(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function accountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return row.id;
}

let entryCounter = 0;

interface LineSpec {
  accountId: number;
  debitUsdCents?: number;
  creditUsdCents?: number;
  memo?: string | null;
  partyType?: string | null;
  partyId?: number | null;
  partyName?: string | null;
}

interface EntrySpec {
  entryDate: string;
  description: string;
  sourceType?: string | null;
  sourceId?: number | null;
  sourceRef?: string | null;
  lines: LineSpec[];
  voided?: boolean;
  reversal?: boolean;
}

async function insertJournalEntry(
  db: DatabaseHandle,
  spec: EntrySpec,
): Promise<number> {
  entryCounter += 1;
  const entryNo = `JE-TEST-${String(entryCounter).padStart(5, '0')}`;
  const entryId = await insertRow(db, 'journal_entries', {
    entry_no: entryNo,
    entry_date: spec.entryDate,
    description: spec.description,
    source_type: spec.sourceType ?? null,
    source_id: spec.sourceId ?? null,
    source_ref: spec.sourceRef ?? null,
    created_by: 'tester',
    created_at: `${spec.entryDate}T10:00:00Z`,
  });
  if (spec.voided) {
    // A voided entry is paired with a reversal row and excluded from reports.
    const reversalId = await insertRow(db, 'journal_entries', {
      entry_no: `${entryNo}-R`,
      entry_date: spec.entryDate,
      description: `عكس ${spec.description}`,
      source_type: 'reversal',
      source_id: entryId,
      source_ref: entryNo,
      reverses_entry_id: entryId,
      created_by: 'tester',
      created_at: `${spec.entryDate}T10:05:00Z`,
    });
    await db
      .prepare('UPDATE journal_entries SET voided_by_entry_id = ? WHERE id = ?')
      .bind(reversalId, entryId)
      .run();
  }
  if (spec.reversal) {
    await db
      .prepare('UPDATE journal_entries SET reverses_entry_id = ? WHERE id = ?')
      .bind(entryId - 1, entryId)
      .run();
  }
  for (const line of spec.lines) {
    await insertRow(db, 'journal_lines', {
      entry_id: entryId,
      account_id: line.accountId,
      debit_usd_cents: line.debitUsdCents ?? 0,
      credit_usd_cents: line.creditUsdCents ?? 0,
      memo: line.memo ?? null,
      party_type: line.partyType ?? null,
      party_id: line.partyId ?? null,
      party_name: line.partyName ?? null,
    });
  }
  return entryId;
}

interface StatementRow {
  entryId: number;
  entryNo: string;
  entryDate: string;
  sourceType: string | null;
  sourceRef: string | null;
  description: string;
  memo: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
  runningBalanceUsdCents: number;
  detail: any;
}

interface StatementReport {
  partyType: string;
  party: {
    id: number;
    name: string;
    phone: string | null;
    email: string | null;
    address: string | null;
  };
  from: string;
  to: string;
  openingBalanceUsdCents: number;
  closingBalanceUsdCents: number;
  totalDebitUsdCents: number;
  totalCreditUsdCents: number;
  rows: StatementRow[];
  storedLegacyBalanceUsdCents: number | null;
  ledgerDifferenceUsdCents: number | null;
  reconciled: boolean | null;
}

async function getReport(db: DatabaseHandle, url: string): Promise<Response> {
  return reportsApi.onRequestGet(ctx(db, getReq(`http://localhost${url}`)));
}

describe('detailed party statement', () => {
  it('computes customer AR statement with opening, running balance, details and legacy reconciliation', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const from = shiftDate(todayDate, -2);
    const to = todayDate;
    const openingDate = shiftDate(todayDate, -10);

    const ar = await accountId(db, 'ar');
    const ap = await accountId(db, 'ap');
    const cash = await accountId(db, 'cash');

    const customerId = await insertRow(db, 'customers', {
      name: 'Ali Customer',
      phone: '099-111',
      email: 'ali@example.com',
      address: 'Damascus',
      credit_balance_usd_cents: 8800,
    });

    // Opening lines: tagged + untagged name match; foreign party same name excluded.
    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'قيد افتتاحي',
      sourceType: 'opening_entry',
      sourceRef: 'OPEN-2026',
      lines: [
        {
          accountId: ar,
          debitUsdCents: 5000,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Ali Customer',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'رصيد قديم غير موسوم',
      sourceType: null,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 2000,
          partyType: 'customer',
          partyId: null,
          partyName: ' ali customer ',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'عميل آخر بنفس الاسم',
      sourceType: null,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 9999,
          partyType: 'customer',
          partyId: 999,
          partyName: 'Ali Customer',
        },
      ],
    });
    // Voided and reversal entries are excluded even when tagged to the customer.
    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'قيد ملغى',
      sourceType: null,
      voided: true,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 3000,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Ali Customer',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'قيد عكسي',
      sourceType: null,
      reversal: true,
      lines: [
        {
          accountId: ar,
          creditUsdCents: 4000,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Ali Customer',
        },
      ],
    });
    // AP line for the same id must not leak into the customer statement.
    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'ذمة مورد',
      sourceType: null,
      lines: [
        {
          accountId: ap,
          creditUsdCents: 7000,
          partyType: 'supplier',
          partyId: customerId,
          partyName: 'Ali Customer',
        },
      ],
    });

    // Credit sale document + AR debit line in the period.
    const shiftId = await insertRow(db, 'shifts', {
      business_date: from,
      status: 'closed',
      opened_at: `${from}T08:00:00Z`,
    });
    const productId = await insertRow(db, 'products', {
      sku: 'SKU-STMT-1',
      name_en: 'Tea',
      name_ar: 'شاي',
      cost_usd_cents: 800,
      on_hand: 10,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });
    const saleId = await insertRow(db, 'sales', {
      receipt_no: 'BH-STMT-0001',
      shift_id: shiftId,
      business_date: from,
      status: 'completed',
      subtotal_usd_cents: 3000,
      discount_usd_cents: 0,
      net_usd_cents: 3000,
      payment_method: 'cash',
      payment_currency: 'USD',
      converted_subtotal_minor: 3000,
      discount_payment_minor: 0,
      discount_currency: 'USD',
      total_due_minor: 3000,
      receipt_snapshot: '{}',
      client_request_id: 'stmt-sale-1',
      customer_id: customerId,
      customer_name: 'Ali Customer',
    });
    await insertRow(db, 'sale_items', {
      sale_id: saleId,
      product_id: productId,
      sku: 'SKU-STMT-1',
      name_en: 'Tea',
      name_ar: 'شاي',
      unit: 'piece',
      unit_factor: 1,
      qty: 2,
      base_qty: 2,
      unit_price_usd_cents: 1500,
      unit_cost_usd_cents: 800,
      gross_line_total_usd_cents: 3000,
      allocated_discount_usd_cents: 0,
      net_line_total_usd_cents: 3000,
      profit_usd_cents: 1400,
    });
    await insertRow(db, 'sale_payments', {
      sale_id: saleId,
      method: 'credit',
      amount_payment_minor: 3000,
      usd_cents: 3000,
    });
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'فاتورة بيع BH-STMT-0001',
      sourceType: 'sale',
      sourceId: saleId,
      sourceRef: 'BH-STMT-0001',
      lines: [
        {
          accountId: ar,
          debitUsdCents: 3000,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Ali Customer',
          memo: 'ذمة فاتورة',
        },
        { accountId: cash, creditUsdCents: 3000 },
      ],
    });

    // Receipt voucher in the period.
    const voucherId = await insertRow(db, 'vouchers', {
      voucher_no: `RV-${from.replace(/-/g, '')}-000001`,
      kind: 'receipt',
      voucher_date: from,
      party_type: 'customer',
      party_id: customerId,
      party_name: 'Ali Customer',
      contra_account_id: ar,
      method: 'cash',
      currency: 'USD',
      amount_minor: 1500,
      amount_usd_cents: 1500,
      description: 'دفعة من العميل',
      note: 'دفعة نقدية',
      status: 'active',
    });
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'سند قبض',
      sourceType: 'receipt_voucher',
      sourceId: voucherId,
      sourceRef: `RV-${from.replace(/-/g, '')}-000001`,
      lines: [
        { accountId: cash, debitUsdCents: 1500 },
        {
          accountId: ar,
          creditUsdCents: 1500,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Ali Customer',
        },
      ],
    });

    // Untagged legacy AR line on the last day, matched by name only.
    await insertJournalEntry(db, {
      entryDate: to,
      description: 'قيد يدوي باسم العميل',
      sourceType: null,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 500,
          partyType: 'customer',
          partyId: null,
          partyName: 'ALI CUSTOMER',
        },
      ],
    });
    // Invoice on a later date beyond `to` is ignored.
    await insertJournalEntry(db, {
      entryDate: shiftDate(todayDate, 3),
      description: 'بعد الفترة',
      sourceType: null,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 777,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Ali Customer',
        },
      ],
    });

    const res = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=customer&partyId=${customerId}&from=${from}&to=${to}`,
    );
    expect(res.status).toBe(200);
    const report = await readJson<StatementReport>(res);

    expect(report.partyType).toBe('customer');
    expect(report.party).toEqual({
      id: customerId,
      name: 'Ali Customer',
      phone: '099-111',
      email: 'ali@example.com',
      address: 'Damascus',
    });
    expect(report.from).toBe(from);
    expect(report.to).toBe(to);
    expect(report.openingBalanceUsdCents).toBe(7000);
    expect(report.totalDebitUsdCents).toBe(3500);
    expect(report.totalCreditUsdCents).toBe(1500);
    expect(report.closingBalanceUsdCents).toBe(9000);
    expect(report.rows).toHaveLength(3);

    expect(report.rows[0]).toMatchObject({
      entryDate: from,
      sourceType: 'sale',
      sourceRef: 'BH-STMT-0001',
      description: 'فاتورة بيع BH-STMT-0001',
      memo: 'ذمة فاتورة',
      debitUsdCents: 3000,
      creditUsdCents: 0,
      runningBalanceUsdCents: 10000,
    });
    expect(report.rows[0].detail).toMatchObject({
      receiptNo: 'BH-STMT-0001',
      saleId,
      customerName: 'Ali Customer',
      items: [
        {
          sku: 'SKU-STMT-1',
          nameAr: 'شاي',
          nameEn: 'Tea',
          qty: 2,
          unit: 'piece',
          unitPriceUsdCents: 1500,
          lineTotalUsdCents: 3000,
        },
      ],
      payments: [
        {
          method: 'credit',
          currency: null,
          amountMinor: 3000,
          usdCents: 3000,
        },
      ],
    });

    expect(report.rows[1]).toMatchObject({
      entryDate: from,
      sourceType: 'receipt_voucher',
      sourceRef: `RV-${from.replace(/-/g, '')}-000001`,
      debitUsdCents: 0,
      creditUsdCents: 1500,
      runningBalanceUsdCents: 8500,
    });
    expect(report.rows[1].detail).toMatchObject({
      voucherNo: `RV-${from.replace(/-/g, '')}-000001`,
      kind: 'receipt',
      voucherDate: from,
      partyType: 'customer',
      partyName: 'Ali Customer',
      contraAccountId: ar,
      method: 'cash',
      currency: 'USD',
      amountMinor: 1500,
      amountUsdCents: 1500,
      shiftId: null,
      reference: null,
      description: 'دفعة من العميل',
      note: 'دفعة نقدية',
    });

    expect(report.rows[2]).toMatchObject({
      entryDate: to,
      sourceType: null,
      sourceRef: null,
      description: 'قيد يدوي باسم العميل',
      debitUsdCents: 500,
      creditUsdCents: 0,
      runningBalanceUsdCents: 9000,
      detail: null,
    });

    expect(report.storedLegacyBalanceUsdCents).toBe(8800);
    expect(report.ledgerDifferenceUsdCents).toBe(-200);
    expect(report.reconciled).toBe(false);
  });

  it('computes supplier AP statement with purchase details and credit-debit convention', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const from = shiftDate(todayDate, -2);
    const to = todayDate;
    const openingDate = shiftDate(todayDate, -10);

    const ap = await accountId(db, 'ap');
    const cash = await accountId(db, 'cash');
    const supplierId = await insertRow(db, 'suppliers', {
      name: 'Acme Supplies',
      phone: '011-222',
      email: 'sales@acme.test',
      address: 'Aleppo',
    });
    const productId = await insertRow(db, 'products', {
      sku: 'SKU-P-1',
      name_en: 'Sugar',
      name_ar: 'سكر',
      cost_usd_cents: 1250,
      on_hand: 20,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });

    await insertJournalEntry(db, {
      entryDate: openingDate,
      description: 'رصيد افتتاحي مورد',
      sourceType: 'opening_entry',
      sourceRef: 'OPEN-2026',
      lines: [
        {
          accountId: ap,
          creditUsdCents: 4000,
          partyType: 'supplier',
          partyId: supplierId,
          partyName: 'Acme Supplies',
        },
      ],
    });

    const purchaseId = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      invoice_ref: 'INV-77',
      received_at: `${from}T09:00:00Z`,
      total_cost_usd_cents: 2500,
      client_request_id: 'stmt-purchase-1',
    });
    await insertRow(db, 'purchase_items', {
      purchase_id: purchaseId,
      product_id: productId,
      unit: 'piece',
      unit_factor: 1,
      qty: 2,
      base_qty: 2,
      unit_cost_usd_cents: 1250,
      line_total_usd_cents: 2500,
      landed_cost_usd_cents: 0,
    });
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'فاتورة شراء INV-77 — Acme Supplies',
      sourceType: 'purchase',
      sourceId: purchaseId,
      sourceRef: 'INV-77',
      lines: [
        {
          accountId: ap,
          creditUsdCents: 2500,
          partyType: 'supplier',
          partyId: supplierId,
          partyName: 'Acme Supplies',
        },
      ],
    });

    await insertJournalEntry(db, {
      entryDate: to,
      description: 'سند دفع مورد',
      sourceType: 'supplier_payment',
      sourceId: 1,
      sourceRef: 'PAY-1',
      lines: [
        {
          accountId: ap,
          debitUsdCents: 1000,
          partyType: 'supplier',
          partyId: supplierId,
          partyName: 'Acme Supplies',
        },
        { accountId: cash, creditUsdCents: 1000 },
      ],
    });

    const res = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=supplier&partyId=${supplierId}&from=${from}&to=${to}`,
    );
    expect(res.status).toBe(200);
    const report = await readJson<StatementReport>(res);

    expect(report.partyType).toBe('supplier');
    expect(report.party).toMatchObject({
      id: supplierId,
      name: 'Acme Supplies',
      phone: '011-222',
      email: 'sales@acme.test',
      address: 'Aleppo',
    });
    expect(report.openingBalanceUsdCents).toBe(4000);
    expect(report.totalDebitUsdCents).toBe(1000);
    expect(report.totalCreditUsdCents).toBe(2500);
    expect(report.closingBalanceUsdCents).toBe(5500);
    expect(report.storedLegacyBalanceUsdCents).toBeNull();
    expect(report.ledgerDifferenceUsdCents).toBeNull();
    expect(report.reconciled).toBeNull();
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]).toMatchObject({
      sourceType: 'purchase',
      sourceRef: 'INV-77',
      debitUsdCents: 0,
      creditUsdCents: 2500,
      runningBalanceUsdCents: 6500,
    });
    expect(report.rows[0].detail).toMatchObject({
      purchaseId,
      invoiceRef: 'INV-77',
      supplierName: 'Acme Supplies',
      items: [
        {
          sku: 'SKU-P-1',
          nameAr: 'سكر',
          nameEn: 'Sugar',
          qty: 2,
          unit: 'piece',
          unitCostUsdCents: 1250,
          lineTotalUsdCents: 2500,
        },
      ],
    });
    expect(report.rows[1]).toMatchObject({
      sourceType: 'supplier_payment',
      sourceRef: 'PAY-1',
      debitUsdCents: 1000,
      creditUsdCents: 0,
      runningBalanceUsdCents: 5500,
      detail: null,
    });
  });

  it('defaults to month-start..today and validates party/date params', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const monthStart = `${todayDate.slice(0, 7)}-01`;
    const previousMonthDate = shiftDate(monthStart, -5);
    const ar = await accountId(db, 'ar');
    const customerId = await insertRow(db, 'customers', { name: 'Default Range Customer' });

    await insertJournalEntry(db, {
      entryDate: previousMonthDate,
      description: 'الشهر السابق',
      lines: [
        {
          accountId: ar,
          debitUsdCents: 1000,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Default Range Customer',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: todayDate,
      description: 'اليوم',
      lines: [
        {
          accountId: ar,
          debitUsdCents: 250,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Default Range Customer',
        },
      ],
    });

    const res = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=customer&partyId=${customerId}`,
    );
    expect(res.status).toBe(200);
    const report = await readJson<StatementReport>(res);
    expect(report.from).toBe(monthStart);
    expect(report.to).toBe(todayDate);
    expect(report.openingBalanceUsdCents).toBe(1000);
    expect(report.closingBalanceUsdCents).toBe(1250);
    expect(report.rows).toHaveLength(1);

    const badType = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=other&partyId=${customerId}`,
    );
    expect(badType.status).toBe(422);
    expect((await readJson<any>(badType)).error.code).toBe('VALIDATION_ERROR');

    const missingType = await getReport(db, `/api/accounting/reports/statement?partyId=${customerId}`);
    expect(missingType.status).toBe(422);

    const badPartyId = await getReport(
      db,
      '/api/accounting/reports/statement?partyType=customer&partyId=abc',
    );
    expect(badPartyId.status).toBe(422);

    const missingPartyId = await getReport(db, '/api/accounting/reports/statement?partyType=customer');
    expect(missingPartyId.status).toBe(422);

    const unknownParty = await getReport(
      db,
      '/api/accounting/reports/statement?partyType=customer&partyId=99999',
    );
    expect(unknownParty.status).toBe(404);
    expect((await readJson<any>(unknownParty)).error.code).toBe('PARTY_NOT_FOUND');

    const badDate = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=customer&partyId=${customerId}&from=2026-13-40`,
    );
    expect(badDate.status).toBe(422);

    const reversedRange = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=customer&partyId=${customerId}&from=2026-12-10&to=2026-12-01`,
    );
    expect(reversedRange.status).toBe(422);
  });
});

interface TrialBalanceReport {
  from: string;
  to: string;
  rows: any[];
  totals: {
    openingDebitUsdCents: number;
    openingCreditUsdCents: number;
    periodDebitUsdCents: number;
    periodCreditUsdCents: number;
    closingDebitUsdCents: number;
    closingCreditUsdCents: number;
  };
  openingBalanced: boolean;
  periodBalanced: boolean;
  closingBalanced: boolean;
  balanced: boolean;
}

describe('trial balance balance flags', () => {
  it('flags opening, period and closing balance independently', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const cash = await accountId(db, 'cash');
    const revenue = await accountId(db, 'sales_revenue');
    const from = '2026-12-01';
    const to = '2026-12-31';

    // Balanced period entry only.
    await insertJournalEntry(db, {
      entryDate: '2026-12-10',
      description: 'بيع نقدي',
      sourceType: 'manual',
      lines: [
        { accountId: cash, debitUsdCents: 1000 },
        { accountId: revenue, creditUsdCents: 1000 },
      ],
    });

    const balancedRes = await getReport(
      db,
      `/api/accounting/reports/trial-balance?from=${from}&to=${to}`,
    );
    expect(balancedRes.status).toBe(200);
    const balanced = await readJson<TrialBalanceReport>(balancedRes);
    expect(balanced.openingBalanced).toBe(true);
    expect(balanced.periodBalanced).toBe(true);
    expect(balanced.closingBalanced).toBe(true);
    expect(balanced.balanced).toBe(true);
    expect(balanced.totals.periodDebitUsdCents).toBe(1000);
    expect(balanced.totals.periodCreditUsdCents).toBe(1000);

    // Unbalanced raw period line.
    await insertJournalEntry(db, {
      entryDate: '2026-12-12',
      description: 'سطر غير متوازن',
      sourceType: 'manual',
      lines: [{ accountId: cash, debitUsdCents: 500 }],
    });
    const unbalancedPeriod = await readJson<TrialBalanceReport>(
      await getReport(db, `/api/accounting/reports/trial-balance?from=${from}&to=${to}`),
    );
    expect(unbalancedPeriod.openingBalanced).toBe(true);
    expect(unbalancedPeriod.periodBalanced).toBe(false);
    expect(unbalancedPeriod.closingBalanced).toBe(false);
    expect(unbalancedPeriod.balanced).toBe(false);

    // Fresh DB with an unbalanced opening line.
    const second = await createMigratedDb();
    open.push(second);
    const cash2 = await accountId(second.db, 'cash');
    await insertJournalEntry(second.db, {
      entryDate: '2026-11-15',
      description: 'افتتاحي غير متوازن',
      sourceType: 'manual',
      lines: [{ accountId: cash2, debitUsdCents: 700 }],
    });
    const unbalancedOpening = await readJson<TrialBalanceReport>(
      await getReport(
        second.db,
        `/api/accounting/reports/trial-balance?from=${from}&to=${to}`,
      ),
    );
    expect(unbalancedOpening.openingBalanced).toBe(false);
    expect(unbalancedOpening.periodBalanced).toBe(true);
    expect(unbalancedOpening.closingBalanced).toBe(false);
    expect(unbalancedOpening.balanced).toBe(false);
  });
});

interface IncomeStatementReport {
  revenue: Array<{ accountId: number; code: string; amountUsdCents: number }>;
  totalRevenueUsdCents: number;
  expenses: Array<{ accountId: number; code: string; amountUsdCents: number }>;
  totalExpensesUsdCents: number;
  netIncomeUsdCents: number;
}

interface BalanceSheetReport {
  equity: Array<{ code: string; amountUsdCents: number }>;
  currentEarningsUsdCents: number;
  totalEquityUsdCents: number;
  balanced: boolean;
}

describe('closing entry exclusion from income statement', () => {
  it('keeps revenue/expenses in the income statement after a closing entry while balance sheet still includes it', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const cash = await accountId(db, 'cash');
    const revenue = await accountId(db, 'sales_revenue');
    const rent = await accountId(db, 'exp_rent');
    const retained = await accountId(db, 'retained_earnings');
    const from = '2026-12-01';
    const to = '2026-12-31';

    await insertJournalEntry(db, {
      entryDate: '2026-12-05',
      description: 'إيراد مبيعات',
      sourceType: 'manual',
      lines: [
        { accountId: cash, debitUsdCents: 1000 },
        { accountId: revenue, creditUsdCents: 1000 },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: '2026-12-06',
      description: 'مصروف إيجار',
      sourceType: 'manual',
      lines: [
        { accountId: rent, debitUsdCents: 400 },
        { accountId: cash, creditUsdCents: 400 },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: '2026-12-31',
      description: 'قيد إقفال السنة المالية 2026',
      sourceType: 'closing_entry',
      sourceId: 2026,
      sourceRef: 'CLOSE-2026',
      lines: [
        { accountId: revenue, debitUsdCents: 1000 },
        { accountId: rent, creditUsdCents: 400 },
        { accountId: retained, creditUsdCents: 600 },
      ],
    });

    const income = await readJson<IncomeStatementReport>(
      await getReport(
        db,
        `/api/accounting/reports/income-statement?from=${from}&to=${to}`,
      ),
    );
    expect(income.totalRevenueUsdCents).toBe(1000);
    expect(income.totalExpensesUsdCents).toBe(400);
    expect(income.netIncomeUsdCents).toBe(600);
    expect(income.revenue.map((line) => line.code)).toContain('4000');
    expect(income.expenses.map((line) => line.code)).toContain('5100');

    const balanceSheet = await readJson<BalanceSheetReport>(
      await getReport(db, '/api/accounting/reports/balance-sheet?asOf=2026-12-31'),
    );
    const retainedLine = balanceSheet.equity.find((line) => line.code === '3200');
    expect(retainedLine?.amountUsdCents).toBe(600);
    expect(balanceSheet.currentEarningsUsdCents).toBe(0);
    expect(balanceSheet.totalEquityUsdCents).toBe(600);
    expect(balanceSheet.balanced).toBe(true);

    const trial = await readJson<TrialBalanceReport>(
      await getReport(
        db,
        `/api/accounting/reports/trial-balance?from=${from}&to=${to}`,
      ),
    );
    expect(trial.closingBalanced).toBe(true);
    expect(trial.balanced).toBe(true);
  });
});

describe('customer ledger DTO fields + collect-debt voucher integration', () => {
  it('reports AR ledger balance/activity and posts collect-debt through a receipt voucher and journal', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const from = `${todayDate.slice(0, 7)}-01`;
    const to = todayDate;
    const ar = await accountId(db, 'ar');
    const cash = await accountId(db, 'cash');

    const createdRes = await customersApi.onRequestPost(
      ctx(db, jsonRequest('http://localhost/api/customers', 'POST', { name: 'Zaid Customer' })),
    );
    expect(createdRes.status).toBe(201);
    const created = await readJson<any>(createdRes);
    const customerId: number = created.id;
    expect(created.ledgerBalanceUsdCents).toBe(0);
    expect(created.hasLedgerActivity).toBe(false);

    // Tagged AR debit + untagged name-matched line + AP line + voided entry.
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'مبيعات آجلة',
      sourceType: null,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 1500,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Zaid Customer',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'قيد غير موسوم',
      sourceType: null,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 500,
          partyType: 'customer',
          partyId: null,
          partyName: '  ZAID CUSTOMER ',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'ذمة مورد',
      sourceType: null,
      lines: [
        {
          accountId: await accountId(db, 'ap'),
          creditUsdCents: 999,
          partyType: 'supplier',
          partyId: customerId,
          partyName: 'Zaid Customer',
        },
      ],
    });
    await insertJournalEntry(db, {
      entryDate: from,
      description: 'قيد ملغى',
      sourceType: null,
      voided: true,
      lines: [
        {
          accountId: ar,
          debitUsdCents: 777,
          partyType: 'customer',
          partyId: customerId,
          partyName: 'Zaid Customer',
        },
      ],
    });

    // Keep the cached legacy balance in sync for the collection route.
    await db
      .prepare('UPDATE customers SET credit_balance_usd_cents = 2000 WHERE id = ?')
      .bind(customerId)
      .run();

    const list = await readJson<any[]>(
      await customersApi.onRequestGet(ctx(db, new Request('http://localhost/api/customers'))),
    );
    expect(list.find((row) => row.id === customerId)).toMatchObject({
      ledgerBalanceUsdCents: 2000,
      hasLedgerActivity: true,
    });

    const patched = await readJson<any>(
      await customersApi.onRequestPatch(
        ctx(
          db,
          jsonRequest(`http://localhost/api/customers/${customerId}`, 'PATCH', {
            phone: '0999',
          }),
          { id: String(customerId) },
        ),
      ),
    );
    expect(patched).toMatchObject({
      phone: '0999',
      ledgerBalanceUsdCents: 2000,
      hasLedgerActivity: true,
    });

    const shiftId = await insertRow(db, 'shifts', {
      business_date: todayDate,
      status: 'open',
      opened_at: `${todayDate}T08:00:00Z`,
    });

    const collectRes = await customersApi.onRequestCollectDebt(
      ctx(
        db,
        jsonRequest(`http://localhost/api/customers/${customerId}/collect-debt`, 'POST', {
          clientRequestId: 'debt-voucher-1',
          amountUsdCents: 700,
          method: 'cash',
          note: 'دفعة أولى',
        }),
        { id: String(customerId) },
      ),
    );
    expect(collectRes.status).toBe(200);
    const collected = await readJson<any>(collectRes);
    expect(collected).toMatchObject({
      creditBalanceUsdCents: 1300,
      ledgerBalanceUsdCents: 1300,
      hasLedgerActivity: true,
    });

    const expectedPrefix = `RV-${todayDate.replace(/-/g, '')}-`;
    const voucher = await db
      .prepare('SELECT * FROM vouchers WHERE client_request_id = ?')
      .bind('debt-voucher-1')
      .first<any>();
    expect(voucher).toBeTruthy();
    expect(voucher).toMatchObject({
      voucher_no: `${expectedPrefix}000001`,
      kind: 'receipt',
      voucher_date: todayDate,
      party_type: 'customer',
      party_id: customerId,
      party_name: 'Zaid Customer',
      contra_account_id: ar,
      method: 'cash',
      currency: 'USD',
      amount_minor: 700,
      amount_usd_cents: 700,
      shift_id: shiftId,
      reference: null,
      description: 'سند قبض — تحصيل دين Zaid Customer',
      note: 'دفعة أولى',
      status: 'active',
      client_request_id: 'debt-voucher-1',
    });

    const journalEntry = await db
      .prepare(
        `SELECT id, entry_no, entry_date, source_type, source_id, source_ref
           FROM journal_entries WHERE source_type = 'receipt_voucher' AND source_id = ?`,
      )
      .bind(voucher.id)
      .first<any>();
    expect(journalEntry).toBeTruthy();
    expect(journalEntry).toMatchObject({
      entry_date: todayDate,
      source_type: 'receipt_voucher',
      source_id: voucher.id,
      source_ref: voucher.voucher_no,
    });
    const journalLines = await db
      .prepare(
        `SELECT account_id, debit_usd_cents, credit_usd_cents, party_type, party_id, party_name
           FROM journal_lines WHERE entry_id = ? ORDER BY id ASC`,
      )
      .bind(journalEntry.id)
      .all<any>();
    expect(journalLines.results).toHaveLength(2);
    expect(journalLines.results[0]).toMatchObject({
      account_id: cash,
      debit_usd_cents: 700,
      credit_usd_cents: 0,
    });
    expect(journalLines.results[1]).toMatchObject({
      account_id: ar,
      debit_usd_cents: 0,
      credit_usd_cents: 700,
      party_type: 'customer',
      party_id: customerId,
      party_name: 'Zaid Customer',
    });

    const debtPayment = await db
      .prepare('SELECT customer_id, amount_usd_cents, method FROM debt_payments WHERE client_request_id = ?')
      .bind('debt-voucher-1')
      .first<any>();
    expect(debtPayment).toEqual({ customer_id: customerId, amount_usd_cents: 700, method: 'cash' });

    // Replay returns the current customer without creating a second voucher.
    const replayRes = await customersApi.onRequestCollectDebt(
      ctx(
        db,
        jsonRequest(`http://localhost/api/customers/${customerId}/collect-debt`, 'POST', {
          clientRequestId: 'debt-voucher-1',
          amountUsdCents: 700,
          method: 'cash',
        }),
        { id: String(customerId) },
      ),
    );
    expect(replayRes.status).toBe(200);
    expect((await readJson<any>(replayRes)).creditBalanceUsdCents).toBe(1300);
    const voucherCount = await db
      .prepare('SELECT COUNT(*) AS n FROM vouchers WHERE client_request_id = ?')
      .bind('debt-voucher-1')
      .first<{ n: number }>();
    expect(voucherCount?.n).toBe(1);
    const debtCount = await db
      .prepare('SELECT COUNT(*) AS n FROM debt_payments WHERE client_request_id = ?')
      .bind('debt-voucher-1')
      .first<{ n: number }>();
    expect(debtCount?.n).toBe(1);

    // The detailed statement reflects the collection voucher and reconciles.
    const statementRes = await getReport(
      db,
      `/api/accounting/reports/statement?partyType=customer&partyId=${customerId}&from=${from}&to=${to}`,
    );
    expect(statementRes.status).toBe(200);
    const statement = await readJson<StatementReport>(statementRes);
    expect(statement.openingBalanceUsdCents).toBe(0);
    expect(statement.totalDebitUsdCents).toBe(2000);
    expect(statement.totalCreditUsdCents).toBe(700);
    expect(statement.closingBalanceUsdCents).toBe(1300);
    expect(statement.storedLegacyBalanceUsdCents).toBe(1300);
    expect(statement.ledgerDifferenceUsdCents).toBe(0);
    expect(statement.reconciled).toBe(true);
    const receiptRow = statement.rows.find((row) => row.sourceType === 'receipt_voucher');
    expect(receiptRow).toMatchObject({
      sourceRef: `${expectedPrefix}000001`,
      debitUsdCents: 0,
      creditUsdCents: 700,
      runningBalanceUsdCents: 1300,
    });
    expect(receiptRow?.detail).toMatchObject({
      voucherNo: `${expectedPrefix}000001`,
      kind: 'receipt',
      method: 'cash',
      currency: 'USD',
      amountMinor: 700,
      amountUsdCents: 700,
      shiftId,
    });
  });
});

// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccountingError,
  createJournalEntry,
  postSource,
  repostSource,
  reverseEntry,
  reverseSource,
  syncAccounting,
  systemAccountId,
  todayStoreDate,
  type PostingLineInput,
} from '../../server/accounting/posting';
import {
  accountCreate,
  accountPatch,
  journalEntryCreate,
} from '../../shared/v4-accounting';
import {
  onRequestPost as expensePost,
  onRequestDelete as expenseDelete,
} from '../../server/api/expenses';
import { onRequestPost as cashMovementPost } from '../../server/api/cashMovements';
import {
  createMigratedDb,
  insertRow,
  jsonRequest,
  type TestDatabase,
} from './testDatabase';

const open: TestDatabase[] = [];
afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
  vi.restoreAllMocks();
});

async function freshDb(): Promise<DatabaseHandle> {
  const test = await createMigratedDb();
  open.push(test);
  return test.db;
}

let sequence = 0;
function nextKey(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

interface LineView {
  accountId: number;
  systemKey: string | null;
  debit: number;
  credit: number;
  memo: string | null;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  currency: string | null;
  amountMinor: number | null;
}

interface EntryView {
  id: number;
  entry_no: string;
  entry_date: string;
  description: string;
  note: string | null;
  source_type: string | null;
  source_id: number | null;
  source_ref: string | null;
  reverses_entry_id: number | null;
  voided_by_entry_id: number | null;
  created_by: string | null;
}

const ENTRY_COLUMNS =
  'id, entry_no, entry_date, description, note, source_type, source_id, source_ref, reverses_entry_id, voided_by_entry_id, created_by';

async function entryById(db: DatabaseHandle, id: number): Promise<EntryView | null> {
  return db
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM journal_entries WHERE id = ?`)
    .bind(id)
    .first<EntryView>();
}

async function linesOf(db: DatabaseHandle, entryId: number): Promise<LineView[]> {
  const { results } = await db
    .prepare(
      `SELECT l.account_id, a.system_key, l.debit_usd_cents, l.credit_usd_cents,
              l.memo, l.party_type, l.party_id, l.party_name, l.currency, l.amount_minor
         FROM journal_lines l
         JOIN accounts a ON a.id = l.account_id
        WHERE l.entry_id = ?
        ORDER BY l.id ASC`,
    )
    .bind(entryId)
    .all<{
      account_id: number;
      system_key: string | null;
      debit_usd_cents: number;
      credit_usd_cents: number;
      memo: string | null;
      party_type: string | null;
      party_id: number | null;
      party_name: string | null;
      currency: string | null;
      amount_minor: number | null;
    }>();
  return results.map((row) => ({
    accountId: row.account_id,
    systemKey: row.system_key,
    debit: row.debit_usd_cents,
    credit: row.credit_usd_cents,
    memo: row.memo,
    partyType: row.party_type,
    partyId: row.party_id,
    partyName: row.party_name,
    currency: row.currency,
    amountMinor: row.amount_minor,
  }));
}

function lineFor(lines: LineView[], systemKey: string): LineView {
  const line = lines.find((item) => item.systemKey === systemKey);
  expect(line, `expected a line on ${systemKey}`).toBeDefined();
  return line as LineView;
}

function totalsOf(lines: LineView[]): { debit: number; credit: number } {
  return lines.reduce(
    (acc, line) => ({ debit: acc.debit + line.debit, credit: acc.credit + line.credit }),
    { debit: 0, credit: 0 },
  );
}

async function expectBalanced(db: DatabaseHandle, entryId: number): Promise<LineView[]> {
  const lines = await linesOf(db, entryId);
  const totals = totalsOf(lines);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  expect(totals.debit).toBe(totals.credit);
  expect(totals.debit).toBeGreaterThan(0);
  return lines;
}

async function expectAllActiveBalanced(db: DatabaseHandle): Promise<void> {
  const { results } = await db
    .prepare('SELECT id FROM journal_entries WHERE voided_by_entry_id IS NULL ORDER BY id ASC')
    .bind()
    .all<{ id: number }>();
  for (const row of results) {
    const lines = await linesOf(db, row.id);
    const totals = totalsOf(lines);
    expect(totals.debit, `entry ${row.id} debit == credit`).toBe(totals.credit);
    expect(totals.debit, `entry ${row.id} non-zero`).toBeGreaterThan(0);
  }
  const global = await db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_usd_cents), 0) AS debit,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
        WHERE e.voided_by_entry_id IS NULL`,
    )
    .bind()
    .first<{ debit: number; credit: number }>();
  expect(Number(global?.debit ?? 0)).toBe(Number(global?.credit ?? 0));
}

async function activeEntryForSource(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
): Promise<EntryView | null> {
  return db
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM journal_entries
        WHERE source_type = ? AND source_id = ?
          AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL
        ORDER BY id DESC LIMIT 1`,
    )
    .bind(sourceType, sourceId)
    .first<EntryView>();
}

async function entriesForSource(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
): Promise<EntryView[]> {
  const { results } = await db
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM journal_entries
        WHERE source_type = ? AND source_id = ? ORDER BY id ASC`,
    )
    .bind(sourceType, sourceId)
    .all<EntryView>();
  return results;
}

async function accountBalance(db: DatabaseHandle, systemKey: string): Promise<number> {
  const id = await systemAccountId(db, systemKey);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS balance
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.voided_by_entry_id IS NULL`,
    )
    .bind(id)
    .first<{ balance: number }>();
  return Number(row?.balance ?? 0);
}

/* ------------------------------------------------------------------ */
/* Seed helpers                                                        */
/* ------------------------------------------------------------------ */

async function insertProduct(
  db: DatabaseHandle,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  return insertRow(db, 'products', {
    sku: nextKey('SKU'),
    name_en: 'Test Product',
    name_ar: 'منتج',
    cost_usd_cents: 100,
    on_hand: 100,
    active: 1,
    ...overrides,
  });
}

async function insertSupplier(db: DatabaseHandle, name = 'Acme Supplies'): Promise<number> {
  return insertRow(db, 'suppliers', { name, active: 1 });
}

async function insertShift(
  db: DatabaseHandle,
  opts: { businessDate?: string; status?: 'open' | 'closed' } = {},
): Promise<number> {
  const businessDate = opts.businessDate ?? '2026-12-01';
  const status = opts.status ?? 'closed';
  return insertRow(db, 'shifts', {
    business_date: businessDate,
    status,
    opened_at: `${businessDate}T08:00:00Z`,
    closed_at: status === 'closed' ? `${businessDate}T18:00:00Z` : null,
    opened_by: 'Ahmad',
    closed_by: status === 'closed' ? 'Ahmad' : null,
  });
}

async function insertRate(
  db: DatabaseHandle,
  currency: 'TL' | 'SYP',
  effectiveDate: string,
  unitsPerUsd: string,
): Promise<number> {
  return insertRow(db, 'exchange_rates', {
    currency,
    effective_date: effectiveDate,
    units_per_usd: unitsPerUsd,
    actor: 'Ahmad',
  });
}

async function insertSale(
  db: DatabaseHandle,
  opts: {
    shiftId: number;
    receiptNo?: string;
    businessDate?: string;
    subtotal: number;
    discount?: number;
    net: number;
    tax?: number;
    taxInclusive?: boolean;
    paymentMethod?: 'cash' | 'shamcash';
    customerId?: number | null;
    customerName?: string | null;
    actor?: string | null;
  },
): Promise<number> {
  const businessDate = opts.businessDate ?? '2026-12-01';
  const paymentMethod = opts.paymentMethod ?? 'cash';
  const discount = opts.discount ?? 0;
  const totalDue = opts.net;
  return insertRow(db, 'sales', {
    receipt_no: opts.receiptNo ?? nextKey('BH-TEST'),
    shift_id: opts.shiftId,
    business_date: businessDate,
    status: 'completed',
    subtotal_usd_cents: opts.subtotal,
    discount_usd_cents: discount,
    net_usd_cents: opts.net,
    payment_method: paymentMethod,
    payment_currency: 'USD',
    rate_id: null,
    rate_units_per_usd: null,
    converted_subtotal_minor: totalDue + 0,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: totalDue,
    tendered_minor: paymentMethod === 'cash' ? totalDue : null,
    change_minor: paymentMethod === 'cash' ? 0 : null,
    shamcash_receipt_no: paymentMethod === 'shamcash' ? nextKey('SC') : null,
    receipt_snapshot: '{"kind":"sale"}',
    client_request_id: nextKey('sale'),
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    created_at: `${businessDate}T10:00:00Z`,
    customer_id: opts.customerId ?? null,
    customer_name: opts.customerName ?? null,
    tax_usd_cents: opts.tax ?? 0,
    tax_payment_minor: 0,
    tax_inclusive: opts.taxInclusive ? 1 : 0,
  });
}

async function insertSaleItem(
  db: DatabaseHandle,
  opts: {
    saleId: number;
    productId: number;
    qty: number;
    unitPrice: number;
    unitCost: number;
    allocatedDiscount?: number;
    netExTax?: number | null;
    taxUsd?: number;
  },
): Promise<number> {
  const discount = opts.allocatedDiscount ?? 0;
  const gross = opts.qty * opts.unitPrice;
  const net = gross - discount;
  const profit = net - opts.qty * opts.unitCost;
  return insertRow(db, 'sale_items', {
    sale_id: opts.saleId,
    product_id: opts.productId,
    sku: nextKey('SKU-SI'),
    name_en: 'Item',
    name_ar: 'صنف',
    unit: 'piece',
    unit_factor: 1,
    qty: opts.qty,
    base_qty: opts.qty,
    unit_price_usd_cents: opts.unitPrice,
    unit_price_minor: opts.unitPrice,
    line_total_minor: gross,
    net_line_total_minor: net,
    unit_cost_usd_cents: opts.unitCost,
    gross_line_total_usd_cents: gross,
    allocated_discount_usd_cents: discount,
    net_line_total_usd_cents: net,
    profit_usd_cents: profit,
    tax_rate_bp: 0,
    tax_usd_cents: opts.taxUsd ?? 0,
    tax_payment_minor: 0,
    net_ex_tax_usd_cents: opts.netExTax === undefined ? net : opts.netExTax,
  });
}

async function insertSalePayment(
  db: DatabaseHandle,
  saleId: number,
  method: string,
  usdCents: number,
): Promise<number> {
  return insertRow(db, 'sale_payments', {
    sale_id: saleId,
    method,
    amount_payment_minor: usdCents,
    usd_cents: usdCents,
    points: 0,
  });
}

async function insertRefund(
  db: DatabaseHandle,
  opts: {
    saleId: number;
    shiftId: number;
    businessDate?: string;
    net: number;
    tax?: number;
    refundMethod?: string | null;
    paymentMethod?: 'cash' | 'shamcash';
    actor?: string | null;
  },
): Promise<number> {
  const businessDate = opts.businessDate ?? '2026-12-02';
  const paymentMethod = opts.paymentMethod ?? 'cash';
  return insertRow(db, 'refunds', {
    sale_id: opts.saleId,
    shift_id: opts.shiftId,
    business_date: businessDate,
    subtotal_usd_cents: opts.net,
    discount_usd_cents: 0,
    net_usd_cents: opts.net,
    payment_method: paymentMethod,
    payment_currency: 'USD',
    rate_id: null,
    rate_units_per_usd: null,
    converted_subtotal_minor: opts.net,
    discount_payment_minor: 0,
    total_due_minor: opts.net,
    receipt_snapshot: '{"kind":"refund"}',
    client_request_id: nextKey('refund'),
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    created_at: `${businessDate}T12:00:00Z`,
    refund_method: opts.refundMethod === undefined ? null : opts.refundMethod,
    tax_usd_cents: opts.tax ?? 0,
  });
}

async function insertRefundItem(
  db: DatabaseHandle,
  opts: {
    refundId: number;
    saleItemId: number;
    productId: number;
    costUsdCents: number;
    restock: 0 | 1;
    unitPrice?: number;
  },
): Promise<number> {
  const price = opts.unitPrice ?? 100;
  return insertRow(db, 'refund_items', {
    refund_id: opts.refundId,
    sale_item_id: opts.saleItemId,
    product_id: opts.productId,
    sku: nextKey('SKU-RI'),
    name_en: 'Item',
    name_ar: 'صنف',
    qty: 1,
    unit_price_usd_cents: price,
    unit_cost_usd_cents: opts.costUsdCents,
    refund_usd_cents: price,
    refund_payment_minor: price,
    cost_usd_cents: opts.costUsdCents,
    restock: opts.restock,
  });
}

async function insertPurchase(
  db: DatabaseHandle,
  opts: {
    supplierId: number;
    total: number;
    landed?: number;
    receivedAt?: string;
    invoiceRef?: string | null;
    actor?: string | null;
  },
): Promise<number> {
  return insertRow(db, 'purchases', {
    supplier_id: opts.supplierId,
    invoice_ref: opts.invoiceRef === undefined ? null : opts.invoiceRef,
    received_at: opts.receivedAt ?? '2026-12-04T10:00:00Z',
    total_cost_usd_cents: opts.total,
    landed_cost_usd_cents: opts.landed ?? 0,
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    client_request_id: nextKey('purchase'),
    created_at: '2026-12-04T10:00:00Z',
  });
}

async function insertPurchaseReturn(
  db: DatabaseHandle,
  opts: {
    purchaseId: number;
    supplierId: number;
    returnNo?: string;
    businessDate?: string;
    total: number;
    actor?: string | null;
  },
): Promise<number> {
  return insertRow(db, 'purchase_returns', {
    return_no: opts.returnNo ?? nextKey('PR-TEST'),
    purchase_id: opts.purchaseId,
    supplier_id: opts.supplierId,
    business_date: opts.businessDate ?? '2026-12-04',
    total_usd_cents: opts.total,
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    client_request_id: nextKey('pret'),
  });
}

async function insertSupplierPayment(
  db: DatabaseHandle,
  opts: {
    supplierId: number;
    purchaseId: number;
    amount: number;
    method?: 'cash' | 'shamcash';
    reference?: string | null;
    paidAt?: string;
    actor?: string | null;
    voided?: boolean;
  },
): Promise<number> {
  return insertRow(db, 'supplier_payments', {
    supplier_id: opts.supplierId,
    purchase_id: opts.purchaseId,
    amount_usd_cents: opts.amount,
    method: opts.method ?? 'cash',
    reference: opts.reference === undefined ? null : opts.reference,
    paid_at: opts.paidAt ?? '2026-12-04T12:30:00Z',
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    client_request_id: nextKey('sp-test'),
    voided_at: opts.voided ? '2026-12-04T13:00:00Z' : null,
    voided_by: opts.voided ? 'Ahmad' : null,
  });
}

async function insertExpense(
  db: DatabaseHandle,
  opts: {
    shiftId: number;
    category?: string;
    businessDate?: string;
    amountUsd?: number;
    paymentMethod?: 'cash' | 'shamcash';
    actor?: string | null;
    voided?: boolean;
  } = { shiftId: 0 },
): Promise<number> {
  const businessDate = opts.businessDate ?? '2026-12-04';
  return insertRow(db, 'expenses', {
    shift_id: opts.shiftId,
    business_date: businessDate,
    category: opts.category ?? 'rent',
    amount_minor: opts.amountUsd ?? 500,
    currency: 'USD',
    rate_id: null,
    rate_units_per_usd: null,
    amount_usd_cents: opts.amountUsd ?? 500,
    payment_method: opts.paymentMethod ?? 'cash',
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    client_request_id: nextKey('exp-test'),
    created_at: `${businessDate}T13:00:00Z`,
    voided_at: opts.voided ? `${businessDate}T14:00:00Z` : null,
    voided_by: opts.voided ? 'Ahmad' : null,
  });
}

async function insertCashMovement(
  db: DatabaseHandle,
  opts: {
    shiftId: number;
    kind: 'pay_in' | 'pay_out' | 'drop' | 'no_sale';
    currency?: 'USD' | 'TL' | 'SYP';
    amountMinor: number;
    reason?: string;
    businessDate?: string;
    actor?: string | null;
  },
): Promise<number> {
  const businessDate = opts.businessDate ?? '2026-12-04';
  return insertRow(db, 'cash_movements', {
    shift_id: opts.shiftId,
    business_date: businessDate,
    kind: opts.kind,
    currency: opts.currency ?? 'USD',
    amount_minor: opts.amountMinor,
    reason: opts.reason ?? 'Movement reason',
    actor: opts.actor === undefined ? 'Ahmad' : opts.actor,
    client_request_id: nextKey('cm-test'),
    created_at: `${businessDate}T11:00:00Z`,
  });
}

async function insertCheque(
  db: DatabaseHandle,
  opts: {
    chequeNo?: string;
    direction?: 'incoming' | 'outgoing';
    partyType?: 'customer' | 'supplier' | 'other';
    partyName?: string;
    amountUsdCents: number;
    status?: 'pending' | 'deposited' | 'cleared' | 'bounced' | 'cancelled';
    clearedAt?: string | null;
    createdBy?: string | null;
  },
): Promise<number> {
  return insertRow(db, 'cheques', {
    cheque_no: opts.chequeNo ?? nextKey('CHK'),
    direction: opts.direction ?? 'incoming',
    party_type: opts.partyType ?? 'customer',
    party_name: opts.partyName ?? 'Ali Customer',
    currency: 'USD',
    amount_minor: opts.amountUsdCents,
    amount_usd_cents: opts.amountUsdCents,
    due_date: '2026-12-10',
    status: opts.status ?? 'cleared',
    cleared_at: opts.clearedAt === undefined ? '2026-12-05' : opts.clearedAt,
    created_by: opts.createdBy === undefined ? 'Ahmad' : opts.createdBy,
  });
}

async function insertFixedAsset(
  db: DatabaseHandle,
  opts: {
    fundingAccountId: number;
    cost: number;
    code?: string | null;
    nameAr?: string;
    nameEn?: string;
    purchaseDate?: string;
    createdBy?: string | null;
  },
): Promise<number> {
  return insertRow(db, 'fixed_assets', {
    code: opts.code === undefined ? null : opts.code,
    name_ar: opts.nameAr ?? 'طابعة ليزر',
    name_en: opts.nameEn ?? 'Laser printer',
    purchase_date: opts.purchaseDate ?? '2026-12-01',
    cost_usd_cents: opts.cost,
    salvage_usd_cents: 0,
    useful_life_months: 12,
    funding_account_id: opts.fundingAccountId,
    created_by: opts.createdBy === undefined ? 'Ahmad' : opts.createdBy,
  });
}

async function insertDepreciation(
  db: DatabaseHandle,
  opts: {
    assetId: number;
    period: string;
    amount: number;
    createdBy?: string | null;
  },
): Promise<number> {
  return insertRow(db, 'fixed_asset_depreciations', {
    asset_id: opts.assetId,
    period: opts.period,
    amount_usd_cents: opts.amount,
    created_by: opts.createdBy === undefined ? 'Ahmad' : opts.createdBy,
  });
}

async function expectAccountingError(
  promise: Promise<unknown>,
  code: string,
  status?: number,
): Promise<AccountingError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AccountingError);
    const accountingError = error as AccountingError;
    expect(accountingError.code).toBe(code);
    if (status !== undefined) expect(accountingError.status).toBe(status);
    return accountingError;
  }
  throw new Error(`Expected AccountingError ${code} but call resolved`);
}

/* ------------------------------------------------------------------ */
/* Shared schemas                                                      */
/* ------------------------------------------------------------------ */

describe('shared/v4-accounting schemas', () => {
  it('validates accountCreate / accountPatch', () => {
    const created = accountCreate.safeParse({
      code: '  9500  ',
      nameAr: ' حساب اختبار ',
      nameEn: ' Test account ',
      type: 'asset',
      parentId: 1,
      note: ' note ',
      active: true,
    });
    expect(created.success).toBe(true);
    if (created.success) {
      expect(created.data.code).toBe('9500');
      expect(created.data.nameAr).toBe('حساب اختبار');
      expect(created.data.nameEn).toBe('Test account');
      expect(created.data.note).toBe('note');
    }
    expect(accountCreate.safeParse({ code: '', nameAr: 'a', nameEn: 'b', type: 'asset' }).success).toBe(false);
    expect(accountCreate.safeParse({ code: '1', nameAr: ' ', nameEn: 'b', type: 'asset' }).success).toBe(false);
    expect(accountCreate.safeParse({ code: 'x'.repeat(21), nameAr: 'a', nameEn: 'b', type: 'asset' }).success).toBe(false);
    expect(accountCreate.safeParse({ code: '1', nameAr: 'a', nameEn: 'b', type: 'bogus' }).success).toBe(false);
    expect(accountCreate.safeParse({ code: '1', nameAr: 'a', nameEn: 'b', type: 'asset', parentId: 0 }).success).toBe(false);
    expect(accountCreate.safeParse({ code: '1', nameAr: 'a', nameEn: 'b', type: 'asset', note: 'x'.repeat(301) }).success).toBe(false);
    expect(accountCreate.safeParse({ code: '1', nameAr: 'a', nameEn: 'b', type: 'asset', active: 'yes' }).success).toBe(false);

    const patch = accountPatch.safeParse({ nameEn: 'Renamed', note: '' });
    expect(patch.success).toBe(true);
    if (patch.success) {
      expect(patch.data.nameEn).toBe('Renamed');
      expect(patch.data.note).toBeNull();
      expect(patch.data.code).toBeUndefined();
    }
    expect(accountPatch.safeParse({ code: '   ' }).success).toBe(false);
    expect(accountPatch.safeParse({ active: false }).success).toBe(true);
  });

  it('validates journalEntryCreate (balance, single-sided lines, parties, memo pairing)', () => {
    const base = {
      entryDate: '2026-12-03',
      description: ' Opening entry ',
      note: ' memo ',
      lines: [
        { accountId: 1, debitUsdCents: 1000, memo: ' debit ' },
        { accountId: 2, creditUsdCents: 1000, partyName: ' Ali ', partyType: null },
      ],
    };
    const parsed = journalEntryCreate.safeParse(base);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.description).toBe('Opening entry');
      expect(parsed.data.note).toBe('memo');
      expect(parsed.data.lines[0]).toMatchObject({ debitUsdCents: 1000, memo: 'debit' });
      // partyName without partyType defaults to 'other' and trims.
      expect(parsed.data.lines[1]).toMatchObject({
        creditUsdCents: 1000,
        partyType: 'other',
        partyName: 'Ali',
      });
    }

    const invalidCases: unknown[] = [
      { ...base, entryDate: '2026-02-30' },
      { ...base, entryDate: '2026/12/03' },
      { ...base, description: '   ' },
      { ...base, description: 'x'.repeat(301) },
      { ...base, note: 'x'.repeat(1001) },
      { ...base, lines: [{ accountId: 1, debitUsdCents: 100 }] },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, creditUsdCents: 100 },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 0 },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100 },
          { accountId: 2, creditUsdCents: 99 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 10.5 },
          { accountId: 2, creditUsdCents: 10.5 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 0, debitUsdCents: 100 },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, partyType: 'customer' },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, partyType: 'bogus', partyName: 'Ali' },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, currency: 'USD' },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, amountMinor: 100 },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
      {
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, currency: 'EUR', amountMinor: 100 },
          { accountId: 2, creditUsdCents: 100 },
        ],
      },
    ];
    for (const payload of invalidCases) {
      expect(journalEntryCreate.safeParse(payload).success, JSON.stringify(payload)).toBe(false);
    }

    const memoOk = journalEntryCreate.safeParse({
      ...base,
      lines: [
        { accountId: 1, debitUsdCents: 100, currency: 'SYP', amountMinor: 14500 },
        { accountId: 2, creditUsdCents: 100, partyType: 'supplier', partyName: 'Acme' },
      ],
    });
    expect(memoOk.success).toBe(true);
    // New journal lines reject Turkish Lira (legacy DTO rows still read).
    expect(
      journalEntryCreate.safeParse({
        ...base,
        lines: [
          { accountId: 1, debitUsdCents: 100, currency: 'TL', amountMinor: 3850 },
          { accountId: 2, creditUsdCents: 100, partyType: 'supplier', partyName: 'Acme' },
        ],
      }).success,
    ).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Core engine: manual entries, validation, account lookup             */
/* ------------------------------------------------------------------ */

describe('posting engine core', () => {
  it('resolves system accounts and today in the store timezone', async () => {
    const db = await freshDb();
    const cashId = await systemAccountId(db, 'cash');
    expect(cashId).toBeGreaterThan(0);
    expect(await systemAccountId(db, 'inventory')).not.toBe(cashId);
    await expectAccountingError(systemAccountId(db, 'does_not_exist'), 'ACCOUNT_NOT_FOUND');

    const today = await todayStoreDate(db);
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await todayStoreDate(db, 'UTC')).toBe(new Date().toISOString().slice(0, 10));
    expect(await todayStoreDate(db, 'Asia/Damascus')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('creates manual balanced entries with sequential entry numbers', async () => {
    const db = await freshDb();
    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');

    const first = await createJournalEntry(db, {
      entryDate: '2026-12-03',
      description: '  Manual entry  ',
      note: '  memo  ',
      createdBy: 'tester',
      lines: [
        { accountId: cashId, debitUsdCents: 1234, memo: ' in ' },
        { accountId: revenueId, creditUsdCents: 1234 },
      ],
    });
    expect(first.entryNo).toBe(`JE-20261203-${String(first.id).padStart(6, '0')}`);
    const entry = await entryById(db, first.id);
    expect(entry).toMatchObject({
      entry_no: first.entryNo,
      entry_date: '2026-12-03',
      description: 'Manual entry',
      note: 'memo',
      source_type: null,
      source_id: null,
      reverses_entry_id: null,
      voided_by_entry_id: null,
      created_by: 'tester',
    });
    const lines = await expectBalanced(db, first.id);
    expect(lines).toHaveLength(2);
    const debitLine = lines.find((line) => line.accountId === cashId);
    expect(debitLine).toMatchObject({ debit: 1234, credit: 0, memo: 'in' });
    const creditLine = lines.find((line) => line.accountId === revenueId);
    expect(creditLine).toMatchObject({ debit: 0, credit: 1234 });

    const second = await createJournalEntry(db, {
      entryDate: '2026-12-03',
      description: 'Second manual',
      lines: [
        { accountId: cashId, debitUsdCents: 500 },
        { accountId: revenueId, creditUsdCents: 500 },
      ],
    });
    expect(second.id).toBeGreaterThan(first.id);
    expect(second.entryNo).toBe(`JE-20261203-${String(second.id).padStart(6, '0')}`);
    await expectBalanced(db, second.id);
  });

  it('rejects invalid manual entries with AccountingError codes', async () => {
    const db = await freshDb();
    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');
    const validLines: PostingLineInput[] = [
      { accountId: cashId, debitUsdCents: 100 },
      { accountId: revenueId, creditUsdCents: 100 },
    ];
    const base = { entryDate: '2026-12-03', description: 'Entry', lines: validLines };

    await expectAccountingError(
      createJournalEntry(db, { ...base, entryDate: '2026-02-30' }),
      'INVALID_DATE',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, { ...base, entryDate: '2026/12/03' }),
      'INVALID_DATE',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, { ...base, description: '   ' }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, { ...base, description: 'x'.repeat(301) }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, { ...base, lines: [{ accountId: cashId, debitUsdCents: 100 }] }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: cashId, debitUsdCents: 100, creditUsdCents: 100 },
          { accountId: revenueId, creditUsdCents: 100 },
        ],
      }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: cashId, debitUsdCents: 0 },
          { accountId: revenueId, creditUsdCents: 100 },
        ],
      }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: cashId, debitUsdCents: 100 },
          { accountId: revenueId, creditUsdCents: 99 },
        ],
      }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: cashId, debitUsdCents: 10.5 },
          { accountId: revenueId, creditUsdCents: 10.5 },
        ],
      }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: cashId, debitUsdCents: -10 },
          { accountId: revenueId, creditUsdCents: -10 },
        ],
      }),
      'VALIDATION_ERROR',
      422,
    );
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: 999999, debitUsdCents: 100 },
          { accountId: revenueId, creditUsdCents: 100 },
        ],
      }),
      'ACCOUNT_NOT_FOUND',
      422,
    );

    const inactiveId = await insertRow(db, 'accounts', {
      code: '9501',
      name_ar: 'حساب موقوف',
      name_en: 'Inactive account',
      type: 'asset',
      active: 0,
    });
    await expectAccountingError(
      createJournalEntry(db, {
        ...base,
        lines: [
          { accountId: inactiveId, debitUsdCents: 100 },
          { accountId: revenueId, creditUsdCents: 100 },
        ],
      }),
      'ACCOUNT_INACTIVE',
      422,
    );

    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(count?.n ?? 0)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Sale posting                                                        */
/* ------------------------------------------------------------------ */

describe('sale posting', () => {
  it('posts discount + COGS + revenue for a cash sale', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 300 });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-20261201-11',
      subtotal: 1000,
      discount: 100,
      net: 900,
      paymentMethod: 'cash',
    });
    await insertSaleItem(db, {
      saleId,
      productId,
      qty: 2,
      unitPrice: 500,
      unitCost: 300,
      allocatedDiscount: 100,
      netExTax: 900,
    });
    await insertSalePayment(db, saleId, 'cash', 900);

    const entryId = await postSource(db, 'sale', saleId);
    expect(entryId).not.toBeNull();
    const entry = await entryById(db, entryId as number);
    expect(entry).toMatchObject({
      entry_date: '2026-12-01',
      description: 'فاتورة بيع BH-20261201-11',
      source_type: 'sale',
      source_id: saleId,
      source_ref: 'BH-20261201-11',
      created_by: 'Ahmad',
    });
    const lines = await expectBalanced(db, entryId as number);
    expect(lineFor(lines, 'cash')).toMatchObject({ debit: 900, credit: 0 });
    expect(lineFor(lines, 'sales_discounts')).toMatchObject({ debit: 100, credit: 0 });
    expect(lineFor(lines, 'cogs')).toMatchObject({ debit: 600, credit: 0 });
    expect(lineFor(lines, 'sales_revenue')).toMatchObject({ debit: 0, credit: 1000 });
    expect(lineFor(lines, 'inventory')).toMatchObject({ debit: 0, credit: 600 });
    expect(lines.find((line) => line.systemKey === 'tax_payable')).toBeUndefined();
    expect(lines.find((line) => line.systemKey === 'cash_over_short')).toBeUndefined();

    // Idempotent.
    expect(await postSource(db, 'sale', saleId)).toBe(entryId);
    expect(await entriesForSource(db, 'sale', saleId)).toHaveLength(1);
  });

  it('posts a tax-inclusive sale (revenue excludes tax, tax payable credited)', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 700 });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-TAX-INC',
      subtotal: 1100,
      net: 1100,
      tax: 100,
      taxInclusive: true,
    });
    await insertSaleItem(db, {
      saleId,
      productId,
      qty: 1,
      unitPrice: 1100,
      unitCost: 700,
      netExTax: 1000,
      taxUsd: 100,
    });
    await insertSalePayment(db, saleId, 'cash', 1100);

    const entryId = (await postSource(db, 'sale', saleId)) as number;
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'cash')).toMatchObject({ debit: 1100 });
    expect(lineFor(lines, 'cogs')).toMatchObject({ debit: 700 });
    expect(lineFor(lines, 'inventory')).toMatchObject({ credit: 700 });
    expect(lineFor(lines, 'sales_revenue')).toMatchObject({ credit: 1000 });
    expect(lineFor(lines, 'tax_payable')).toMatchObject({ credit: 100 });
    expect(lines.find((line) => line.systemKey === 'sales_discounts')).toBeUndefined();
  });

  it('posts a tax-exclusive split-payment sale (cash + shamcash)', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 400 });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-TAX-EXC',
      subtotal: 1100,
      net: 1100,
      tax: 100,
      paymentMethod: 'cash',
    });
    await insertSaleItem(db, {
      saleId,
      productId,
      qty: 1,
      unitPrice: 1000,
      unitCost: 400,
      netExTax: 1000,
      taxUsd: 100,
    });
    await insertSalePayment(db, saleId, 'cash', 500);
    await insertSalePayment(db, saleId, 'shamcash', 600);

    const entryId = (await postSource(db, 'sale', saleId)) as number;
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'cash')).toMatchObject({ debit: 500 });
    expect(lineFor(lines, 'shamcash')).toMatchObject({ debit: 600 });
    expect(lineFor(lines, 'cogs')).toMatchObject({ debit: 400 });
    expect(lineFor(lines, 'inventory')).toMatchObject({ credit: 400 });
    expect(lineFor(lines, 'sales_revenue')).toMatchObject({ credit: 1000 });
    expect(lineFor(lines, 'tax_payable')).toMatchObject({ credit: 100 });
  });

  it('falls back to the legacy payment method when no sale_payments rows exist', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 250 });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-LEGACY',
      subtotal: 500,
      net: 500,
    });
    await insertSaleItem(db, {
      saleId,
      productId,
      qty: 2,
      unitPrice: 250,
      unitCost: 250,
      netExTax: 500,
    });

    const entryId = (await postSource(db, 'sale', saleId)) as number;
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'cash')).toMatchObject({ debit: 500 });
    expect(lineFor(lines, 'sales_revenue')).toMatchObject({ credit: 500 });
    expect(lineFor(lines, 'cogs')).toMatchObject({ debit: 500 });
    expect(lineFor(lines, 'inventory')).toMatchObject({ credit: 500 });
  });

  it('plugs payment-vs-net differences through cash_over_short (gain and short)', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 200 });

    // Over-tendered / round-up gain: paymentTotal 1050 > net 1000.
    const gainSale = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-GAIN',
      subtotal: 1000,
      net: 1000,
    });
    await insertSaleItem(db, {
      saleId: gainSale,
      productId,
      qty: 1,
      unitPrice: 1000,
      unitCost: 200,
      netExTax: 1000,
    });
    await insertSalePayment(db, gainSale, 'cash', 1050);
    const gainEntry = (await postSource(db, 'sale', gainSale)) as number;
    const gainLines = await expectBalanced(db, gainEntry);
    expect(lineFor(gainLines, 'cash')).toMatchObject({ debit: 1050 });
    expect(lineFor(gainLines, 'cash_over_short')).toMatchObject({ debit: 0, credit: 50 });
    expect(lineFor(gainLines, 'sales_revenue')).toMatchObject({ credit: 1000 });
    expect(lineFor(gainLines, 'inventory')).toMatchObject({ credit: 200 });

    // Short change: paymentTotal 950 < net 1000.
    const shortSale = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-SHORT',
      subtotal: 1000,
      net: 1000,
    });
    await insertSaleItem(db, {
      saleId: shortSale,
      productId,
      qty: 1,
      unitPrice: 1000,
      unitCost: 200,
      netExTax: 1000,
    });
    await insertSalePayment(db, shortSale, 'cash', 950);
    const shortEntry = (await postSource(db, 'sale', shortSale)) as number;
    const shortLines = await expectBalanced(db, shortEntry);
    expect(lineFor(shortLines, 'cash')).toMatchObject({ debit: 950 });
    expect(lineFor(shortLines, 'cash_over_short')).toMatchObject({ debit: 50, credit: 0 });
  });

  it('maps store credit (ar), points (sales_discounts), card (bank) and wallet payments', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 100 });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-SPLIT-METHODS',
      subtotal: 1000,
      net: 1000,
    });
    await insertSaleItem(db, {
      saleId,
      productId,
      qty: 1,
      unitPrice: 1000,
      unitCost: 100,
      netExTax: 1000,
    });
    await insertSalePayment(db, saleId, 'credit', 400);
    await insertSalePayment(db, saleId, 'card', 300);
    await insertSalePayment(db, saleId, 'wallet', 200);
    await insertSalePayment(db, saleId, 'points', 100);

    const entryId = (await postSource(db, 'sale', saleId)) as number;
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'ar')).toMatchObject({ debit: 400 });
    expect(lineFor(lines, 'bank')).toMatchObject({ debit: 300 });
    expect(lineFor(lines, 'wallet')).toMatchObject({ debit: 200 });
    expect(lineFor(lines, 'sales_discounts')).toMatchObject({ debit: 100 });
    expect(lineFor(lines, 'sales_revenue')).toMatchObject({ credit: 1000 });
    expect(lineFor(lines, 'cogs')).toMatchObject({ debit: 100 });
    expect(lineFor(lines, 'inventory')).toMatchObject({ credit: 100 });
  });

  it('returns null for a missing sale', async () => {
    const db = await freshDb();
    expect(await postSource(db, 'sale', 9999)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Refund posting                                                      */
/* ------------------------------------------------------------------ */

describe('refund posting', () => {
  it('posts restock cost and non-restock cost correctly, with tax and COALESCE method', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db);
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-REFUND-BASE',
      subtotal: 500,
      net: 500,
      customerName: 'Ali Customer',
    });
    const saleItemId = await insertSaleItem(db, {
      saleId,
      productId,
      qty: 2,
      unitPrice: 250,
      unitCost: 150,
      netExTax: 500,
    });

    // refund_method NULL -> COALESCE falls back to payment_method ('cash').
    const refundId = await insertRefund(db, {
      saleId,
      shiftId,
      businessDate: '2026-12-02',
      net: 250,
      tax: 25,
      refundMethod: null,
      paymentMethod: 'cash',
    });
    await insertRefundItem(db, {
      refundId,
      saleItemId,
      productId,
      costUsdCents: 150,
      restock: 1,
    });
    await insertRefundItem(db, {
      refundId,
      saleItemId,
      productId,
      costUsdCents: 300,
      restock: 0,
    });

    const entryId = (await postSource(db, 'refund', refundId)) as number;
    const entry = await entryById(db, entryId);
    expect(entry).toMatchObject({
      entry_date: '2026-12-02',
      description: 'مرتجع بيع — فاتورة BH-REFUND-BASE',
      source_type: 'refund',
      source_id: refundId,
      source_ref: 'BH-REFUND-BASE',
    });
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'sales_returns')).toMatchObject({ debit: 225 });
    expect(lineFor(lines, 'tax_payable')).toMatchObject({ debit: 25 });
    expect(lineFor(lines, 'cash')).toMatchObject({ credit: 250 });
    expect(lineFor(lines, 'inventory')).toMatchObject({ debit: 150 });
    expect(lineFor(lines, 'cogs')).toMatchObject({ credit: 150 });

    expect(await postSource(db, 'refund', refundId)).toBe(entryId);

    // Non-restock refund (no inventory/cogs lines) with card method -> bank.
    const refund2 = await insertRefund(db, {
      saleId,
      shiftId,
      businessDate: '2026-12-02',
      net: 100,
      tax: 0,
      refundMethod: 'card',
      paymentMethod: 'cash',
    });
    await insertRefundItem(db, {
      refundId: refund2,
      saleItemId,
      productId,
      costUsdCents: 50,
      restock: 0,
    });
    const entry2 = (await postSource(db, 'refund', refund2)) as number;
    const lines2 = await expectBalanced(db, entry2);
    expect(lineFor(lines2, 'sales_returns')).toMatchObject({ debit: 100 });
    expect(lineFor(lines2, 'bank')).toMatchObject({ credit: 100 });
    expect(lines2.find((line) => line.systemKey === 'inventory')).toBeUndefined();
    expect(lines2.find((line) => line.systemKey === 'cogs')).toBeUndefined();
    expect(lines2.find((line) => line.systemKey === 'cash')).toBeUndefined();
  });

  it('posts a store-credit refund against store_credit with customer party', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db);
    const customerId = await insertRow(db, 'customers', {
      name: 'Ali Customer',
      credit_balance_usd_cents: 0,
    });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-CREDIT',
      subtotal: 200,
      net: 200,
      customerId,
      customerName: 'Ali Customer',
    });
    const saleItemId = await insertSaleItem(db, {
      saleId,
      productId,
      qty: 1,
      unitPrice: 200,
      unitCost: 100,
      netExTax: 200,
    });
    const refundId = await insertRefund(db, {
      saleId,
      shiftId,
      net: 200,
      tax: 0,
      refundMethod: 'credit',
      paymentMethod: 'cash',
    });
    await insertRefundItem(db, {
      refundId,
      saleItemId,
      productId,
      costUsdCents: 100,
      restock: 0,
    });

    const entryId = (await postSource(db, 'refund', refundId)) as number;
    const lines = await expectBalanced(db, entryId);
    const storeCredit = lineFor(lines, 'store_credit');
    expect(storeCredit).toMatchObject({
      debit: 0,
      credit: 200,
      partyType: 'customer',
      partyId: customerId,
      partyName: 'Ali Customer',
    });
    expect(lineFor(lines, 'sales_returns')).toMatchObject({ debit: 200 });
  });
});

/* ------------------------------------------------------------------ */
/* Purchase, purchase return, supplier payment, expense                */
/* ------------------------------------------------------------------ */

describe('purchase, return, supplier payment and expense posting', () => {
  it('posts purchase invoices with landed cost and supplier party', async () => {
    const db = await freshDb();
    const supplierId = await insertSupplier(db, 'Acme Supplies');

    const purchase1 = await insertPurchase(db, {
      supplierId,
      total: 1000,
      landed: 100,
      receivedAt: '2026-12-04T10:00:00Z',
      invoiceRef: 'INV-9',
    });
    const entry1 = (await postSource(db, 'purchase', purchase1)) as number;
    const row1 = await entryById(db, entry1);
    expect(row1).toMatchObject({
      entry_date: '2026-12-04',
      description: 'فاتورة شراء INV-9 — Acme Supplies',
      source_type: 'purchase',
      source_id: purchase1,
      source_ref: 'INV-9',
      created_by: 'Ahmad',
    });
    const lines1 = await expectBalanced(db, entry1);
    expect(lineFor(lines1, 'inventory')).toMatchObject({ debit: 1100 });
    const ap = lineFor(lines1, 'ap');
    expect(ap).toMatchObject({
      credit: 1000,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Acme Supplies',
    });
    expect(lineFor(lines1, 'accrued_liabilities')).toMatchObject({ credit: 100 });

    const purchase2 = await insertPurchase(db, {
      supplierId,
      total: 500,
      landed: 0,
      receivedAt: '2026-12-05T09:15:00Z',
      invoiceRef: null,
    });
    const entry2 = (await postSource(db, 'purchase', purchase2)) as number;
    const row2 = await entryById(db, entry2);
    expect(row2).toMatchObject({
      entry_date: '2026-12-05',
      description: `فاتورة شراء ${purchase2} — Acme Supplies`,
      source_ref: String(purchase2),
    });
    const lines2 = await expectBalanced(db, entry2);
    expect(lineFor(lines2, 'inventory')).toMatchObject({ debit: 500 });
    expect(lineFor(lines2, 'ap')).toMatchObject({ credit: 500, partyName: 'Acme Supplies' });
    expect(lines2.find((line) => line.systemKey === 'accrued_liabilities')).toBeUndefined();
  });

  it('posts purchase returns, supplier payments (skip voided) and expense categories', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db, { businessDate: '2026-12-04', status: 'open' });
    const supplierId = await insertSupplier(db, 'Acme Supplies');
    const purchaseId = await insertPurchase(db, { supplierId, total: 1000, invoiceRef: 'INV-9' });

    const returnId = await insertPurchaseReturn(db, {
      purchaseId,
      supplierId,
      returnNo: 'PR-20261204-1',
      businessDate: '2026-12-04',
      total: 200,
    });
    const returnEntry = (await postSource(db, 'purchase_return', returnId)) as number;
    expect(await entryById(db, returnEntry)).toMatchObject({
      entry_date: '2026-12-04',
      description: 'مرتجع مشتريات PR-20261204-1',
      source_type: 'purchase_return',
      source_id: returnId,
      source_ref: 'PR-20261204-1',
    });
    const returnLines = await expectBalanced(db, returnEntry);
    expect(lineFor(returnLines, 'ap')).toMatchObject({
      debit: 200,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Acme Supplies',
    });
    expect(lineFor(returnLines, 'inventory')).toMatchObject({ credit: 200 });

    const paymentId = await insertSupplierPayment(db, {
      supplierId,
      purchaseId,
      amount: 300,
      method: 'cash',
      reference: 'RCP-7',
      paidAt: '2026-12-04T12:30:00Z',
    });
    const paymentEntry = (await postSource(db, 'supplier_payment', paymentId)) as number;
    expect(await entryById(db, paymentEntry)).toMatchObject({
      entry_date: '2026-12-04',
      description: 'سند دفع مورد RCP-7 — Acme Supplies',
      source_type: 'supplier_payment',
      source_ref: 'RCP-7',
    });
    const paymentLines = await expectBalanced(db, paymentEntry);
    expect(lineFor(paymentLines, 'ap')).toMatchObject({
      debit: 300,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Acme Supplies',
    });
    expect(lineFor(paymentLines, 'cash')).toMatchObject({ credit: 300 });

    const payment2 = await insertSupplierPayment(db, {
      supplierId,
      purchaseId,
      amount: 150,
      method: 'shamcash',
      reference: null,
      paidAt: '2026-12-04T12:30:00Z',
    });
    const paymentEntry2 = (await postSource(db, 'supplier_payment', payment2)) as number;
    expect(await entryById(db, paymentEntry2)).toMatchObject({
      description: `سند دفع مورد ${payment2} — Acme Supplies`,
      source_ref: String(payment2),
    });
    const paymentLines2 = await expectBalanced(db, paymentEntry2);
    expect(lineFor(paymentLines2, 'shamcash')).toMatchObject({ credit: 150 });

    const voidedPayment = await insertSupplierPayment(db, {
      supplierId,
      purchaseId,
      amount: 100,
      voided: true,
    });
    expect(await postSource(db, 'supplier_payment', voidedPayment)).toBeNull();

    const rentExpense = await insertExpense(db, {
      shiftId,
      category: 'rent',
      businessDate: '2026-12-04',
      amountUsd: 500,
      paymentMethod: 'cash',
    });
    const rentEntry = (await postSource(db, 'expense', rentExpense)) as number;
    expect(await entryById(db, rentEntry)).toMatchObject({
      entry_date: '2026-12-04',
      description: 'مصروف rent',
      source_type: 'expense',
      source_id: rentExpense,
    });
    const rentLines = await expectBalanced(db, rentEntry);
    expect(lineFor(rentLines, 'exp_rent')).toMatchObject({ debit: 500 });
    expect(lineFor(rentLines, 'cash')).toMatchObject({ credit: 500 });

    const categories: Array<[string, string]> = [
      ['rent', 'exp_rent'],
      ['salaries', 'exp_salaries'],
      ['utilities', 'exp_utilities'],
      ['transport', 'exp_transport'],
      ['maintenance', 'exp_maintenance'],
      ['supplies', 'exp_supplies'],
      ['marketing', 'exp_marketing'],
      ['other', 'exp_other'],
    ];
    for (const [category, accountKey] of categories) {
      const expenseId = await insertExpense(db, {
        shiftId,
        category,
        businessDate: '2026-12-04',
        amountUsd: 100,
        paymentMethod: category === 'other' ? 'shamcash' : 'cash',
      });
      const entryId = (await postSource(db, 'expense', expenseId)) as number;
      const lines = await expectBalanced(db, entryId);
      expect(lineFor(lines, accountKey)).toMatchObject({ debit: 100 });
      expect(
        lineFor(lines, category === 'other' ? 'shamcash' : 'cash'),
      ).toMatchObject({ credit: 100 });
    }

    const voidedExpense = await insertExpense(db, {
      shiftId,
      category: 'rent',
      voided: true,
    });
    expect(await postSource(db, 'expense', voidedExpense)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Cash movements                                                      */
/* ------------------------------------------------------------------ */

describe('cash movement posting', () => {
  it('posts USD pay_in/pay_out/drop and ignores no_sale', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db, { businessDate: '2026-12-04', status: 'open' });

    const payIn = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 1000,
      reason: 'Top up',
      businessDate: '2026-12-04',
    });
    const payInEntry = (await postSource(db, 'cash_movement', payIn)) as number;
    expect(await entryById(db, payInEntry)).toMatchObject({
      entry_date: '2026-12-04',
      description: 'حركة نقدية — pay_in (Top up)',
      source_type: 'cash_movement',
      source_id: payIn,
      source_ref: 'Top up',
      created_by: 'Ahmad',
    });
    const linesIn = await expectBalanced(db, payInEntry);
    expect(lineFor(linesIn, 'cash')).toMatchObject({
      debit: 1000,
      memo: 'Top up',
      currency: 'USD',
      amountMinor: 1000,
    });
    expect(lineFor(linesIn, 'owner_current')).toMatchObject({ credit: 1000, memo: 'Top up' });

    const payOut = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_out',
      amountMinor: 400,
      reason: 'Petty cash',
    });
    const payOutLines = await expectBalanced(
      db,
      (await postSource(db, 'cash_movement', payOut)) as number,
    );
    expect(lineFor(payOutLines, 'owner_current')).toMatchObject({ debit: 400 });
    expect(lineFor(payOutLines, 'cash')).toMatchObject({ credit: 400 });

    const drop = await insertCashMovement(db, {
      shiftId,
      kind: 'drop',
      amountMinor: 250,
      reason: 'Safe drop',
    });
    const dropLines = await expectBalanced(
      db,
      (await postSource(db, 'cash_movement', drop)) as number,
    );
    expect(lineFor(dropLines, 'safe')).toMatchObject({ debit: 250 });
    expect(lineFor(dropLines, 'cash')).toMatchObject({ credit: 250 });

    const noSale = await insertCashMovement(db, {
      shiftId,
      kind: 'no_sale',
      amountMinor: 0,
      reason: 'Drawer check',
    });
    expect(await postSource(db, 'cash_movement', noSale)).toBeNull();
  });

  it('converts TL/SYP via the latest rate <= business_date and skips when unavailable', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db, { businessDate: '2026-12-04', status: 'open' });
    await insertRate(db, 'TL', '2026-12-01', '38.50');
    await insertRate(db, 'TL', '2026-12-05', '40.00');
    await insertRate(db, 'SYP', '2026-12-01', '14500');

    const tlMovement = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_in',
      currency: 'TL',
      amountMinor: 3850,
      reason: 'TL float',
      businessDate: '2026-12-02',
    });
    const tlEntry = (await postSource(db, 'cash_movement', tlMovement)) as number;
    const tlLines = await expectBalanced(db, tlEntry);
    expect(lineFor(tlLines, 'cash')).toMatchObject({
      debit: 100,
      currency: 'TL',
      amountMinor: 3850,
    });
    expect(lineFor(tlLines, 'owner_current')).toMatchObject({ credit: 100 });

    // Uses the later rate when the business date is on/after it.
    const tlLater = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_out',
      currency: 'TL',
      amountMinor: 4000,
      reason: 'TL out',
      businessDate: '2026-12-05',
    });
    const tlLaterLines = await expectBalanced(
      db,
      (await postSource(db, 'cash_movement', tlLater)) as number,
    );
    expect(lineFor(tlLaterLines, 'owner_current')).toMatchObject({ debit: 100 });
    expect(lineFor(tlLaterLines, 'cash')).toMatchObject({ credit: 100 });

    const sypMovement = await insertCashMovement(db, {
      shiftId,
      kind: 'drop',
      currency: 'SYP',
      amountMinor: 14500,
      reason: 'SYP drop',
      businessDate: '2026-12-02',
    });
    const sypLines = await expectBalanced(
      db,
      (await postSource(db, 'cash_movement', sypMovement)) as number,
    );
    expect(lineFor(sypLines, 'safe')).toMatchObject({ debit: 100 });
    expect(lineFor(sypLines, 'cash')).toMatchObject({ credit: 100 });

    // Rate only exists after the business date -> unconvertible, returns null.
    const tlBeforeRate = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_in',
      currency: 'TL',
      amountMinor: 3850,
      reason: 'Before any rate',
      businessDate: '2026-11-30',
    });
    expect(await postSource(db, 'cash_movement', tlBeforeRate)).toBeNull();

    // Unknown currency rate (all rates moved to after the date) is checked via SYP
    // on a date before its only rate.
    const sypBeforeRate = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_in',
      currency: 'SYP',
      amountMinor: 14500,
      reason: 'Before SYP rate',
      businessDate: '2026-11-30',
    });
    expect(await postSource(db, 'cash_movement', sypBeforeRate)).toBeNull();

    // Tiny amount rounds to zero USD cents -> skipped.
    const tiny = await insertCashMovement(db, {
      shiftId,
      kind: 'pay_in',
      currency: 'TL',
      amountMinor: 1,
      reason: 'Tiny',
      businessDate: '2026-12-02',
    });
    expect(await postSource(db, 'cash_movement', tiny)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Inventory adjustments                                               */
/* ------------------------------------------------------------------ */

describe('inventory adjustment posting', () => {
  it('posts opening vs gain/loss adjustments and skips excluded/zero rows', async () => {
    const db = await freshDb();
    const productId = await insertProduct(db, {
      name_ar: 'شاي',
      name_en: 'Tea',
      cost_usd_cents: 100,
    });
    const zeroCostProduct = await insertProduct(db, { cost_usd_cents: 0 });

    const move = (row: Record<string, unknown>) =>
      insertRow(db, 'inventory_movements', {
        product_id: productId,
        created_at: '2026-12-06T09:00:00Z',
        actor: 'Ahmad',
        ...row,
      });

    const opening = await move({ qty_delta: 5, type: 'adjustment', reason: 'opening' });
    const openingEntry = (await postSource(db, 'inventory_adjustment', opening)) as number;
    expect(await entryById(db, openingEntry)).toMatchObject({
      entry_date: '2026-12-06',
      description: `تسوية مخزون — شاي #${opening}`,
      source_type: 'inventory_adjustment',
      source_id: opening,
      source_ref: String(opening),
    });
    const openingLines = await expectBalanced(db, openingEntry);
    expect(lineFor(openingLines, 'inventory')).toMatchObject({ debit: 500 });
    expect(lineFor(openingLines, 'opening_equity')).toMatchObject({ credit: 500 });

    const openingNote = await move({
      qty_delta: 2,
      type: 'adjustment',
      reason: 'count_correction',
      note: 'opening stock',
    });
    const openingNoteLines = await expectBalanced(
      db,
      (await postSource(db, 'inventory_adjustment', openingNote)) as number,
    );
    expect(lineFor(openingNoteLines, 'inventory')).toMatchObject({ debit: 200 });
    expect(lineFor(openingNoteLines, 'opening_equity')).toMatchObject({ credit: 200 });

    const openingNegative = await move({ qty_delta: -1, type: 'adjustment', reason: 'opening' });
    const openingNegLines = await expectBalanced(
      db,
      (await postSource(db, 'inventory_adjustment', openingNegative)) as number,
    );
    expect(lineFor(openingNegLines, 'opening_equity')).toMatchObject({ debit: 100 });
    expect(lineFor(openingNegLines, 'inventory')).toMatchObject({ credit: 100 });

    const damage = await move({ qty_delta: -3, type: 'adjustment', reason: 'damage' });
    const damageLines = await expectBalanced(
      db,
      (await postSource(db, 'inventory_adjustment', damage)) as number,
    );
    expect(lineFor(damageLines, 'inventory_adjustments')).toMatchObject({ debit: 300 });
    expect(lineFor(damageLines, 'inventory')).toMatchObject({ credit: 300 });

    const gain = await move({ qty_delta: 4, type: 'adjustment', reason: 'count_correction' });
    const gainLines = await expectBalanced(
      db,
      (await postSource(db, 'inventory_adjustment', gain)) as number,
    );
    expect(lineFor(gainLines, 'inventory')).toMatchObject({ debit: 400 });
    expect(lineFor(gainLines, 'inventory_adjustments')).toMatchObject({ credit: 400 });

    const supplierReturn = await move({
      qty_delta: -2,
      type: 'adjustment',
      reason: 'return_to_supplier',
    });
    expect(await postSource(db, 'inventory_adjustment', supplierReturn)).toBeNull();

    const purchaseReturnRef = await move({
      qty_delta: -2,
      type: 'adjustment',
      reason: 'damage',
      reference_type: 'purchase_return',
      reference_id: 1,
    });
    expect(await postSource(db, 'inventory_adjustment', purchaseReturnRef)).toBeNull();

    const zeroCost = await insertRow(db, 'inventory_movements', {
      product_id: zeroCostProduct,
      qty_delta: 3,
      type: 'adjustment',
      reason: 'count_correction',
      created_at: '2026-12-06T09:00:00Z',
    });
    expect(await postSource(db, 'inventory_adjustment', zeroCost)).toBeNull();

    const purchaseMovement = await move({
      qty_delta: 4,
      type: 'purchase',
      reference_type: 'purchase',
      reference_id: 1,
    });
    expect(await postSource(db, 'inventory_adjustment', purchaseMovement)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Cheques                                                             */
/* ------------------------------------------------------------------ */

describe('cheque cleared posting', () => {
  it('posts incoming/outgoing cleared cheques with party and ignores non-cleared', async () => {
    const db = await freshDb();
    const incomingId = await insertCheque(db, {
      chequeNo: 'CHK-1',
      direction: 'incoming',
      partyType: 'customer',
      partyName: 'Ali Customer',
      amountUsdCents: 5000,
      status: 'cleared',
      clearedAt: '2026-12-05',
      createdBy: 'Ahmad',
    });
    const incomingEntry = (await postSource(db, 'cheque_cleared', incomingId)) as number;
    expect(await entryById(db, incomingEntry)).toMatchObject({
      entry_date: '2026-12-05',
      description: 'تحصيل شيك وارد رقم CHK-1 — Ali Customer',
      source_type: 'cheque_cleared',
      source_id: incomingId,
      source_ref: 'CHK-1',
      created_by: 'Ahmad',
    });
    const incomingLines = await expectBalanced(db, incomingEntry);
    expect(lineFor(incomingLines, 'bank')).toMatchObject({ debit: 5000 });
    expect(lineFor(incomingLines, 'ar')).toMatchObject({
      credit: 5000,
      partyType: 'customer',
      partyName: 'Ali Customer',
    });

    const outgoingId = await insertCheque(db, {
      chequeNo: 'CHK-2',
      direction: 'outgoing',
      partyType: 'supplier',
      partyName: 'Acme Supplies',
      amountUsdCents: 3000,
      status: 'cleared',
      clearedAt: '2026-12-06',
    });
    const outgoingEntry = (await postSource(db, 'cheque_cleared', outgoingId)) as number;
    expect(await entryById(db, outgoingEntry)).toMatchObject({
      entry_date: '2026-12-06',
      description: 'صرف شيك صادر رقم CHK-2 — Acme Supplies',
      source_ref: 'CHK-2',
    });
    const outgoingLines = await expectBalanced(db, outgoingEntry);
    expect(lineFor(outgoingLines, 'ap')).toMatchObject({
      debit: 3000,
      partyType: 'supplier',
      partyName: 'Acme Supplies',
    });
    expect(lineFor(outgoingLines, 'bank')).toMatchObject({ credit: 3000 });

    const pendingId = await insertCheque(db, {
      chequeNo: 'CHK-3',
      amountUsdCents: 1000,
      status: 'deposited',
      clearedAt: null,
    });
    expect(await postSource(db, 'cheque_cleared', pendingId)).toBeNull();

    const noClearedAtId = await insertCheque(db, {
      chequeNo: 'CHK-4',
      amountUsdCents: 1000,
      status: 'cleared',
      clearedAt: null,
    });
    const noClearedAtEntry = (await postSource(db, 'cheque_cleared', noClearedAtId)) as number;
    const noClearedAtRow = await entryById(db, noClearedAtEntry);
    expect(noClearedAtRow?.entry_date).toBe(await todayStoreDate(db));
  });
});

/* ------------------------------------------------------------------ */
/* Fixed assets + depreciation                                         */
/* ------------------------------------------------------------------ */

describe('fixed asset and depreciation posting', () => {
  it('posts fixed asset acquisition and rejects invalid funding accounts', async () => {
    const db = await freshDb();
    const bankId = await systemAccountId(db, 'bank');
    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');

    const assetId = await insertFixedAsset(db, {
      fundingAccountId: bankId,
      cost: 120000,
      code: 'FA-01',
      nameAr: 'طابعة ليزر',
      nameEn: 'Laser printer',
      purchaseDate: '2026-12-01',
      createdBy: 'Ahmad',
    });
    const entryId = (await postSource(db, 'fixed_asset', assetId)) as number;
    expect(await entryById(db, entryId)).toMatchObject({
      entry_date: '2026-12-01',
      description: 'شراء أصل ثابت — طابعة ليزر',
      source_type: 'fixed_asset',
      source_id: assetId,
      source_ref: 'FA-01',
      created_by: 'Ahmad',
    });
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'fixed_assets')).toMatchObject({ debit: 120000 });
    expect(lineFor(lines, 'bank')).toMatchObject({ credit: 120000 });

    const noCodeAsset = await insertFixedAsset(db, {
      fundingAccountId: cashId,
      cost: 5000,
      code: null,
      nameAr: 'كرسي',
      nameEn: 'Chair',
      purchaseDate: '2026-12-02',
    });
    const noCodeEntry = (await postSource(db, 'fixed_asset', noCodeAsset)) as number;
    expect(await entryById(db, noCodeEntry)).toMatchObject({
      source_ref: String(noCodeAsset),
      description: 'شراء أصل ثابت — كرسي',
    });
    const noCodeLines = await expectBalanced(db, noCodeEntry);
    expect(lineFor(noCodeLines, 'fixed_assets')).toMatchObject({ debit: 5000 });
    expect(lineFor(noCodeLines, 'cash')).toMatchObject({ credit: 5000 });

    // Revenue accounts cannot fund an asset.
    const badAsset = await insertFixedAsset(db, {
      fundingAccountId: revenueId,
      cost: 1000,
      nameAr: 'أصل خاطئ',
    });
    await expectAccountingError(
      postSource(db, 'fixed_asset', badAsset),
      'INVALID_FUNDING_ACCOUNT',
      422,
    );

    const inactiveAccount = await insertRow(db, 'accounts', {
      code: '9502',
      name_ar: 'حساب موقوف',
      name_en: 'Inactive asset',
      type: 'asset',
      active: 0,
    });
    const inactiveAsset = await insertFixedAsset(db, {
      fundingAccountId: inactiveAccount,
      cost: 1000,
      nameAr: 'أصل بحساب موقوف',
    });
    await expectAccountingError(
      postSource(db, 'fixed_asset', inactiveAsset),
      'INVALID_FUNDING_ACCOUNT',
      422,
    );
  });

  it('posts depreciation on the last calendar day of the period', async () => {
    const db = await freshDb();
    const cashId = await systemAccountId(db, 'cash');
    const assetId = await insertFixedAsset(db, {
      fundingAccountId: cashId,
      cost: 120000,
      code: 'FA-01',
      nameAr: 'طابعة ليزر',
      nameEn: 'Laser printer',
      purchaseDate: '2024-01-01',
    });
    const depId = await insertDepreciation(db, {
      assetId,
      period: '2024-02',
      amount: 10000,
      createdBy: 'Ahmad',
    });
    const entryId = (await postSource(db, 'fixed_asset_depreciation', depId)) as number;
    expect(await entryById(db, entryId)).toMatchObject({
      entry_date: '2024-02-29',
      description: 'إهلاك 2024-02 — طابعة ليزر',
      source_type: 'fixed_asset_depreciation',
      source_id: depId,
      source_ref: 'FA-01/2024-02',
      created_by: 'Ahmad',
    });
    const lines = await expectBalanced(db, entryId);
    expect(lineFor(lines, 'depreciation_expense')).toMatchObject({ debit: 10000 });
    expect(lineFor(lines, 'accum_depreciation')).toMatchObject({ credit: 10000 });

    const dep2 = await insertDepreciation(db, {
      assetId,
      period: '2024-12',
      amount: 10000,
    });
    const entry2 = (await postSource(db, 'fixed_asset_depreciation', dep2)) as number;
    expect((await entryById(db, entry2))?.entry_date).toBe('2024-12-31');
    expect((await entryById(db, entry2))?.source_ref).toBe('FA-01/2024-12');

    const dep3 = await insertDepreciation(db, {
      assetId,
      period: '2025-02',
      amount: 10000,
    });
    const entry3 = (await postSource(db, 'fixed_asset_depreciation', dep3)) as number;
    expect((await entryById(db, entry3))?.entry_date).toBe('2025-02-28');
  });
});

/* ------------------------------------------------------------------ */
/* Reversal + repost                                                   */
/* ------------------------------------------------------------------ */

describe('reversal and repost', () => {
  it('reverses manual entries atomically (swap lines, dates, reason, void link)', async () => {
    const db = await freshDb();
    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');
    const created = await createJournalEntry(db, {
      entryDate: '2026-12-01',
      description: 'Manual sale',
      createdBy: 'Ahmad',
      lines: [
        { accountId: cashId, debitUsdCents: 500, memo: 'cash in' },
        { accountId: revenueId, creditUsdCents: 500 },
      ],
    });

    const revId = await reverseEntry(db, created.id, {
      date: '2026-12-02',
      reason: 'تصحيح',
      createdBy: 'tester',
    });
    expect(revId).not.toBeNull();
    const reversal = await entryById(db, revId as number);
    expect(reversal).toMatchObject({
      entry_date: '2026-12-02',
      description: `عكس القيد ${created.entryNo} — تصحيح`,
      source_type: 'reversal',
      source_id: created.id,
      reverses_entry_id: created.id,
      created_by: 'tester',
    });
    expect(reversal?.note).toBe('تصحيح');
    const original = await entryById(db, created.id);
    expect(original?.voided_by_entry_id).toBe(revId);

    const revLines = await expectBalanced(db, revId as number);
    const cashLine = lineFor(revLines, 'cash');
    expect(cashLine).toMatchObject({ debit: 0, credit: 500, memo: 'عكس: cash in' });
    const revenueLine = lineFor(revLines, 'sales_revenue');
    expect(revenueLine).toMatchObject({ debit: 500, credit: 0, memo: 'عكس' });

    // Reversing an already-voided entry is a no-op.
    expect(await reverseEntry(db, created.id)).toBeNull();
    expect(await reverseEntry(db, 999999)).toBeNull();

    // Default date = today store date; no reason suffix.
    const created2 = await createJournalEntry(db, {
      entryDate: '2026-12-01',
      description: 'Manual 2',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: revenueId, creditUsdCents: 100 },
      ],
    });
    const rev2 = await reverseEntry(db, created2.id);
    const reversal2 = await entryById(db, rev2 as number);
    expect(reversal2?.entry_date).toBe(await todayStoreDate(db));
    expect(reversal2?.description).toBe(`عكس القيد ${created2.entryNo}`);

    const created3 = await createJournalEntry(db, {
      entryDate: '2026-12-01',
      description: 'Manual 3',
      lines: [
        { accountId: cashId, debitUsdCents: 50 },
        { accountId: revenueId, creditUsdCents: 50 },
      ],
    });
    await expectAccountingError(
      reverseEntry(db, created3.id, { date: 'bad-date' }),
      'INVALID_DATE',
      422,
    );
    expect(await entryById(db, created3.id)).toMatchObject({ voided_by_entry_id: null });
    await expectAllActiveBalanced(db);
  });

  it('reposts purchases (reverse today + new entry on document date) and reverses deletions', async () => {
    const db = await freshDb();
    const supplierId = await insertSupplier(db, 'Acme Supplies');
    const purchaseId = await insertPurchase(db, {
      supplierId,
      total: 1000,
      receivedAt: '2026-12-04T10:00:00Z',
      invoiceRef: 'INV-EDIT',
    });

    const firstEntryId = (await postSource(db, 'purchase', purchaseId)) as number;
    await db.prepare('UPDATE purchases SET total_cost_usd_cents = 1500 WHERE id = ?').bind(purchaseId).run();
    const today = await todayStoreDate(db);
    const secondEntryId = (await repostSource(db, 'purchase', purchaseId)) as number;
    expect(secondEntryId).not.toBe(firstEntryId);

    const all = await entriesForSource(db, 'purchase', purchaseId);
    expect(all).toHaveLength(2); // old voided normal entry + new active entry
    const active = await activeEntryForSource(db, 'purchase', purchaseId);
    expect(active?.id).toBe(secondEntryId);
    expect(active?.entry_date).toBe('2026-12-04');

    const first = await entryById(db, firstEntryId);
    expect(first?.voided_by_entry_id).not.toBeNull();
    const reversal = await entryById(db, first?.voided_by_entry_id as number);
    expect(reversal).toMatchObject({
      entry_date: today,
      source_type: 'reversal',
      source_id: firstEntryId,
      reverses_entry_id: firstEntryId,
    });
    expect(reversal?.description).toContain(`عكس القيد ${first?.entry_no}`);
    const reversalLines = await expectBalanced(db, reversal?.id as number);
    expect(lineFor(reversalLines, 'ap')).toMatchObject({ debit: 1000 });
    expect(lineFor(reversalLines, 'inventory')).toMatchObject({ credit: 1000 });

    const activeLines = await expectBalanced(db, secondEntryId);
    expect(lineFor(activeLines, 'inventory')).toMatchObject({ debit: 1500 });
    expect(lineFor(activeLines, 'ap')).toMatchObject({ credit: 1500 });

    // Second edit reverses again and posts another active entry.
    await db.prepare('UPDATE purchases SET total_cost_usd_cents = 1800 WHERE id = ?').bind(purchaseId).run();
    const thirdEntryId = (await repostSource(db, 'purchase', purchaseId)) as number;
    expect(thirdEntryId).not.toBe(secondEntryId);
    const second = await entryById(db, secondEntryId);
    expect(second?.voided_by_entry_id).not.toBeNull();
    const active3 = await activeEntryForSource(db, 'purchase', purchaseId);
    expect(active3?.id).toBe(thirdEntryId);
    expect(active3?.entry_date).toBe('2026-12-04');
    const active3Lines = await expectBalanced(db, thirdEntryId);
    expect(lineFor(active3Lines, 'inventory')).toMatchObject({ debit: 1800 });
    expect(lineFor(active3Lines, 'ap')).toMatchObject({ credit: 1800 });

    // Deleting the source: reverseSource voids the active entry.
    const reversedId = await reverseSource(db, 'purchase', purchaseId);
    expect(reversedId).not.toBeNull();
    expect(await activeEntryForSource(db, 'purchase', purchaseId)).toBeNull();
    expect(await reverseSource(db, 'purchase', purchaseId)).toBeNull();
    const third = await entryById(db, thirdEntryId);
    expect(third?.voided_by_entry_id).toBe(reversedId);
    const finalReversal = await entryById(db, reversedId as number);
    expect(finalReversal?.source_type).toBe('reversal');
    expect(finalReversal?.reverses_entry_id).toBe(thirdEntryId);

    // Missing source with no active entry: repost returns null and creates nothing.
    expect(await repostSource(db, 'purchase', 999999)).toBeNull();
    await expectAllActiveBalanced(db);
  });

  it('repostSource only reverses when the source becomes voided (supplier payment)', async () => {
    const db = await freshDb();
    const supplierId = await insertSupplier(db);
    const purchaseId = await insertPurchase(db, { supplierId, total: 1000 });
    const paymentId = await insertSupplierPayment(db, {
      supplierId,
      purchaseId,
      amount: 300,
    });
    const entryId = (await postSource(db, 'supplier_payment', paymentId)) as number;
    await db
      .prepare("UPDATE supplier_payments SET voided_at = '2026-12-04T15:00:00Z' WHERE id = ?")
      .bind(paymentId)
      .run();
    const observed = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    const reposted = await repostSource(db, 'supplier_payment', paymentId);
    expect(reposted).toBeNull();
    expect(await activeEntryForSource(db, 'supplier_payment', paymentId)).toBeNull();
    const old = await entryById(db, entryId);
    expect(old?.voided_by_entry_id).not.toBeNull();
    const after = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(after?.n ?? 0)).toBe(Number(observed?.n ?? 0) + 1);
    await expectAllActiveBalanced(db);
  });
});

/* ------------------------------------------------------------------ */
/* Opening balance + sync                                              */
/* ------------------------------------------------------------------ */

describe('opening balance and syncAccounting', () => {
  it('posts opening cash from the earliest shift (USD + converted TL), skipping missing rates', async () => {
    const db = await freshDb();
    await insertRate(db, 'TL', '2026-12-01', '38.50');
    const laterShift = await insertShift(db, { businessDate: '2026-12-05' });
    const earliestShift = await insertShift(db, { businessDate: '2026-12-01' });
    await insertRow(db, 'shift_currency_totals', {
      shift_id: laterShift,
      currency: 'USD',
      opening_float_minor: 99999,
    });
    await insertRow(db, 'shift_currency_totals', {
      shift_id: earliestShift,
      currency: 'USD',
      opening_float_minor: 10000,
    });
    await insertRow(db, 'shift_currency_totals', {
      shift_id: earliestShift,
      currency: 'TL',
      opening_float_minor: 3850,
    });
    await insertRow(db, 'shift_currency_totals', {
      shift_id: earliestShift,
      currency: 'SYP',
      opening_float_minor: 0,
    });

    const entryId = await postSource(db, 'opening_balance', 1);
    expect(entryId).not.toBeNull();
    const entry = await entryById(db, entryId as number);
    expect(entry).toMatchObject({
      entry_date: '2026-12-01',
      description: 'الرصيد الافتتاحي للنقدية',
      source_type: 'opening_balance',
      source_id: 1,
      source_ref: 'OPENING',
      created_by: 'system',
    });
    const lines = await expectBalanced(db, entryId as number);
    expect(lineFor(lines, 'cash')).toMatchObject({ debit: 10100 });
    expect(lineFor(lines, 'opening_equity')).toMatchObject({ credit: 10100 });
    expect(await postSource(db, 'opening_balance', 1)).toBe(entryId);

    // Missing rate for TL component: only USD is included.
    const db2 = await freshDb();
    const shift2 = await insertShift(db2, { businessDate: '2026-12-01' });
    await insertRow(db2, 'shift_currency_totals', {
      shift_id: shift2,
      currency: 'USD',
      opening_float_minor: 5000,
    });
    await insertRow(db2, 'shift_currency_totals', {
      shift_id: shift2,
      currency: 'TL',
      opening_float_minor: 3850,
    });
    const entry2 = (await postSource(db2, 'opening_balance', 1)) as number;
    const lines2 = await expectBalanced(db2, entry2);
    expect(lineFor(lines2, 'cash')).toMatchObject({ debit: 5000 });
    expect(lineFor(lines2, 'opening_equity')).toMatchObject({ credit: 5000 });

    // Zero floats -> no entry.
    const db3 = await freshDb();
    const shift3 = await insertShift(db3, { businessDate: '2026-12-01' });
    await insertRow(db3, 'shift_currency_totals', {
      shift_id: shift3,
      currency: 'USD',
      opening_float_minor: 0,
    });
    expect(await postSource(db3, 'opening_balance', 1)).toBeNull();
  });

  it('backfills every source type, reports skipped rows and is idempotent', async () => {
    const db = await freshDb();
    await insertRate(db, 'TL', '2026-12-01', '38.50');
    const oldShift = await insertShift(db, { businessDate: '2026-12-01', status: 'closed' });
    const openShift = await insertShift(db, { businessDate: '2026-12-03', status: 'open' });
    await insertRow(db, 'shift_currency_totals', {
      shift_id: oldShift,
      currency: 'USD',
      opening_float_minor: 5000,
    });
    await insertRow(db, 'shift_currency_totals', {
      shift_id: oldShift,
      currency: 'TL',
      opening_float_minor: 3850,
    });

    const supplierId = await insertSupplier(db, 'Acme Supplies');
    const productId = await insertProduct(db, { cost_usd_cents: 200, name_ar: 'شاي' });
    const zeroCostProduct = await insertProduct(db, { cost_usd_cents: 0 });

    const purchaseId = await insertPurchase(db, {
      supplierId,
      total: 1000,
      landed: 100,
      receivedAt: '2026-12-01T10:00:00Z',
      invoiceRef: 'INV-1',
    });
    await insertPurchaseReturn(db, {
      purchaseId,
      supplierId,
      businessDate: '2026-12-02',
      total: 200,
    });

    const saleId = await insertSale(db, {
      shiftId: oldShift,
      receiptNo: 'BH-SYNC-1',
      businessDate: '2026-12-01',
      subtotal: 900,
      net: 900,
    });
    const saleItemId = await insertSaleItem(db, {
      saleId,
      productId,
      qty: 2,
      unitPrice: 450,
      unitCost: 200,
      netExTax: 900,
    });
    await insertSalePayment(db, saleId, 'cash', 900);

    const refundId = await insertRefund(db, {
      saleId,
      shiftId: openShift,
      businessDate: '2026-12-02',
      net: 200,
      tax: 0,
      refundMethod: 'cash',
    });
    await insertRefundItem(db, {
      refundId,
      saleItemId,
      productId,
      costUsdCents: 200,
      restock: 1,
    });

    await insertSupplierPayment(db, {
      supplierId,
      purchaseId,
      amount: 300,
      paidAt: '2026-12-02T09:00:00Z',
    });
    await insertSupplierPayment(db, {
      supplierId,
      purchaseId,
      amount: 100,
      voided: true,
    });

    await insertExpense(db, {
      shiftId: openShift,
      category: 'rent',
      businessDate: '2026-12-03',
      amountUsd: 500,
      paymentMethod: 'cash',
    });
    await insertExpense(db, {
      shiftId: openShift,
      category: 'other',
      businessDate: '2026-12-03',
      amountUsd: 100,
      voided: true,
    });

    await insertCashMovement(db, {
      shiftId: openShift,
      kind: 'pay_in',
      currency: 'USD',
      amountMinor: 1000,
      reason: 'USD in',
      businessDate: '2026-12-03',
    });
    await insertCashMovement(db, {
      shiftId: openShift,
      kind: 'pay_in',
      currency: 'TL',
      amountMinor: 3850,
      reason: 'TL in',
      businessDate: '2026-12-03',
    });
    await insertCashMovement(db, {
      shiftId: openShift,
      kind: 'pay_in',
      currency: 'SYP',
      amountMinor: 14500,
      reason: 'SYP in (no rate)',
      businessDate: '2026-12-03',
    });
    await insertCashMovement(db, {
      shiftId: openShift,
      kind: 'no_sale',
      currency: 'USD',
      amountMinor: 0,
      reason: 'drawer check',
      businessDate: '2026-12-03',
    });

    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: 2,
      type: 'adjustment',
      reason: 'opening',
      created_at: '2026-12-01T08:00:00Z',
    });
    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: -1,
      type: 'adjustment',
      reason: 'damage',
      created_at: '2026-12-02T08:00:00Z',
    });
    await insertRow(db, 'inventory_movements', {
      product_id: productId,
      qty_delta: -1,
      type: 'adjustment',
      reason: 'return_to_supplier',
      reference_type: 'purchase_return',
      reference_id: 1,
      created_at: '2026-12-02T08:00:00Z',
    });
    await insertRow(db, 'inventory_movements', {
      product_id: zeroCostProduct,
      qty_delta: 3,
      type: 'adjustment',
      reason: 'count_correction',
      created_at: '2026-12-02T08:00:00Z',
    });

    await insertCheque(db, {
      chequeNo: 'CHK-SYNC',
      direction: 'incoming',
      partyName: 'Ali Customer',
      amountUsdCents: 5000,
      status: 'cleared',
      clearedAt: '2026-12-04',
    });

    const bankId = await systemAccountId(db, 'bank');
    const fixedAssetId = await insertFixedAsset(db, {
      fundingAccountId: bankId,
      cost: 120000,
      code: 'FA-1',
      purchaseDate: '2026-12-01',
    });
    await insertDepreciation(db, {
      assetId: fixedAssetId,
      period: '2026-12',
      amount: 10000,
    });

    const first = await syncAccounting(db);
    expect(first).toEqual({ posted: 14, skipped: 2 });
    const countAfterFirst = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(countAfterFirst?.n ?? 0)).toBe(14);
    expect(await entriesForSource(db, 'opening_balance', 1)).toHaveLength(1);
    expect(await activeEntryForSource(db, 'cash_movement', 3)).toBeNull(); // SYP has no rate
    expect(await entriesForSource(db, 'supplier_payment', 2)).toHaveLength(0); // voided
    expect(await entriesForSource(db, 'expense', 2)).toHaveLength(0); // voided

    const second = await syncAccounting(db);
    expect(second.posted).toBe(0);
    expect(second.skipped).toBe(2); // unpostable rows are re-evaluated on each sync
    const countAfterSecond = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(countAfterSecond?.n ?? 0)).toBe(14);

    await expectAllActiveBalanced(db);

    // Key account balances (signed debit - credit, active entries only).
    expect(await accountBalance(db, 'cash')).toBe(6100);
    expect(await accountBalance(db, 'inventory')).toBe(900);
    expect(await accountBalance(db, 'ap')).toBe(-500);
    expect(await accountBalance(db, 'ar')).toBe(-5000);
    expect(await accountBalance(db, 'bank')).toBe(-115000);
    expect(await accountBalance(db, 'sales_revenue')).toBe(-900);
    expect(await accountBalance(db, 'cogs')).toBe(200);
    expect(await accountBalance(db, 'opening_equity')).toBe(-5500);
    expect(await accountBalance(db, 'owner_current')).toBe(-1100);
    expect(await accountBalance(db, 'fixed_assets')).toBe(120000);
    expect(await accountBalance(db, 'accum_depreciation')).toBe(-10000);
    expect(await accountBalance(db, 'depreciation_expense')).toBe(10000);
    expect(await accountBalance(db, 'sales_returns')).toBe(200);
  });
});

/* ------------------------------------------------------------------ */
/* Handler hooks                                                       */
/* ------------------------------------------------------------------ */

describe('handler accounting hooks', () => {
  const actor = { email: 'tester', source: 'password' as const };

  it('expenses and cash movement handlers post/reverse entries without changing responses', async () => {
    const db = await freshDb();
    await insertShift(db, { businessDate: '2026-12-04', status: 'open' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const createRes = await expensePost({
      request: jsonRequest('http://localhost/api/expenses', 'POST', {
        clientRequestId: 'exp-hook-1',
        category: 'rent',
        amountMinor: 500,
        currency: 'USD',
        paymentMethod: 'cash',
      }),
      env: { DB: db },
      params: {},
      data: { actor },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: number; category: string };
    expect(created.category).toBe('rent');
    const expenseEntry = await activeEntryForSource(db, 'expense', created.id);
    expect(expenseEntry).not.toBeNull();
    const expenseLines = await expectBalanced(db, expenseEntry?.id as number);
    expect(lineFor(expenseLines, 'exp_rent')).toMatchObject({ debit: 500 });
    expect(lineFor(expenseLines, 'cash')).toMatchObject({ credit: 500 });

    const deleteRes = await expenseDelete({
      request: jsonRequest(`http://localhost/api/expenses/${created.id}`, 'DELETE', {
        clientRequestId: 'exp-void-hook-1',
        reason: 'typo',
      }),
      env: { DB: db },
      params: { id: String(created.id) },
      data: { actor },
    });
    expect(deleteRes.status).toBe(200);
    const deleted = (await deleteRes.json()) as { id: number; voidedAt: string | null };
    expect(deleted.id).toBe(created.id);
    expect(deleted.voidedAt).not.toBeNull();
    expect(await activeEntryForSource(db, 'expense', created.id)).toBeNull();
    const voidReversal = await db
      .prepare(
        `SELECT id FROM journal_entries WHERE source_type = 'reversal'
          AND reverses_entry_id = ?`,
      )
      .bind(expenseEntry?.id)
      .first<{ id: number }>();
    expect(voidReversal).not.toBeNull();

    const cashRes = await cashMovementPost({
      request: jsonRequest('http://localhost/api/cash-movements', 'POST', {
        clientRequestId: 'cm-hook-1',
        kind: 'pay_in',
        currency: 'USD',
        amountMinor: 1000,
        reason: 'top up',
      }),
      env: { DB: db },
      data: { actor },
    });
    expect(cashRes.status).toBe(201);
    const movement = (await cashRes.json()) as { id: number };
    const cashEntry = await activeEntryForSource(db, 'cash_movement', movement.id);
    expect(cashEntry).not.toBeNull();
    const cashLines = await expectBalanced(db, cashEntry?.id as number);
    expect(lineFor(cashLines, 'cash')).toMatchObject({ debit: 1000 });
    expect(lineFor(cashLines, 'owner_current')).toMatchObject({ credit: 1000 });
    expect(errorSpy).not.toHaveBeenCalled();

    // Accounting failure must never fail the operational response.
    await db.prepare("UPDATE accounts SET active = 0 WHERE system_key = 'cash'").run();
    const resilientRes = await expensePost({
      request: jsonRequest('http://localhost/api/expenses', 'POST', {
        clientRequestId: 'exp-hook-2',
        category: 'other',
        amountMinor: 100,
        currency: 'USD',
        paymentMethod: 'cash',
      }),
      env: { DB: db },
      params: {},
      data: { actor },
    });
    expect(resilientRes.status).toBe(201);
    const resilient = (await resilientRes.json()) as { id: number };
    expect(await activeEntryForSource(db, 'expense', resilient.id)).toBeNull();
    expect(errorSpy).toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/* 4.1 corrections: group accounts and credit-sale party tagging       */
/* ------------------------------------------------------------------ */

describe('group accounts and credit-sale party tagging', () => {
  it('rejects journal lines posted to group accounts with ACCOUNT_IS_GROUP (422)', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const group11 = await db
      .prepare("SELECT id FROM accounts WHERE code = '11'")
      .bind()
      .first<{ id: number }>();
    expect(group11).not.toBeNull();
    const capitalId = await systemAccountId(db, 'capital');

    const accountingError = await expectAccountingError(
      createJournalEntry(db, {
        entryDate: today,
        description: 'posting to a group account',
        lines: [
          { accountId: Number(group11?.id), debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      }),
      'ACCOUNT_IS_GROUP',
      422,
    );
    expect(accountingError.details).toMatchObject({ accountId: Number(group11?.id) });

    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(count?.n ?? 0)).toBe(0);
  });

  it('tags the AR line of a credit sale with customer partyType, partyId and partyName', async () => {
    const db = await freshDb();
    const shiftId = await insertShift(db);
    const productId = await insertProduct(db, { cost_usd_cents: 100 });
    const customerId = await insertRow(db, 'customers', { name: 'Ali Customer' });
    const saleId = await insertSale(db, {
      shiftId,
      receiptNo: 'BH-CREDIT-1',
      subtotal: 1000,
      net: 1000,
      customerId,
      customerName: 'Ali Customer',
    });
    await insertSaleItem(db, {
      saleId,
      productId,
      qty: 1,
      unitPrice: 1000,
      unitCost: 100,
      netExTax: 1000,
    });
    await insertSalePayment(db, saleId, 'credit', 1000);

    const entryId = (await postSource(db, 'sale', saleId)) as number;
    const lines = await expectBalanced(db, entryId);
    const arLine = lineFor(lines, 'ar');
    expect(arLine).toMatchObject({
      debit: 1000,
      credit: 0,
      partyType: 'customer',
      partyId: customerId,
      partyName: 'Ali Customer',
    });
    // Non-credit lines stay untagged.
    expect(lineFor(lines, 'sales_revenue')).toMatchObject({ credit: 1000, partyName: null });
  });
});

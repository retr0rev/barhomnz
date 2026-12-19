// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as vouchersApi from '../../server/api/accountingVouchers';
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

async function freshDb(): Promise<DatabaseHandle> {
  const handle = await createMigratedDb();
  open.push(handle);
  return handle.db;
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

async function errorOf(response: Response): Promise<ErrorBody['error']> {
  const body = await readJson<ErrorBody>(response);
  return body.error;
}

function getReq(url: string): Request {
  return new Request(url, { method: 'GET' });
}

function postReq(url: string, body: unknown): Request {
  return jsonRequest(url, 'POST', body);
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

async function systemAccountId(db: DatabaseHandle, key: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(key)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${key}`);
  return Number(row.id);
}

async function accountIdByCode(db: DatabaseHandle, code: string): Promise<number> {
  const row = await db.prepare('SELECT id FROM accounts WHERE code = ?').bind(code).first<{ id: number }>();
  if (!row) throw new Error(`missing account ${code}`);
  return Number(row.id);
}

async function insertOpenShift(
  db: DatabaseHandle,
  businessDate: string,
  floats: { USD?: number; SYP?: number } = {},
): Promise<number> {
  const shiftId = await insertRow(db, 'shifts', {
    business_date: businessDate,
    status: 'open',
    opened_at: `${businessDate}T08:00:00Z`,
    opened_by: 'Ahmad',
  });
  for (const currency of ['USD', 'TL', 'SYP'] as const) {
    await insertRow(db, 'shift_currency_totals', {
      shift_id: shiftId,
      currency,
      opening_float_minor: currency === 'USD' ? (floats.USD ?? 0) : currency === 'SYP' ? (floats.SYP ?? 0) : 0,
    });
  }
  return shiftId;
}

async function insertCustomer(
  db: DatabaseHandle,
  name: string,
  balanceUsdCents = 0,
): Promise<number> {
  return insertRow(db, 'customers', {
    name,
    credit_balance_usd_cents: balanceUsdCents,
  });
}

async function insertSupplier(db: DatabaseHandle, name: string): Promise<number> {
  return insertRow(db, 'suppliers', { name, active: 1 });
}

async function insertSypRate(
  db: DatabaseHandle,
  effectiveDate: string,
  unitsPerUsd = '15000',
): Promise<number> {
  return insertRow(db, 'exchange_rates', {
    currency: 'SYP',
    effective_date: effectiveDate,
    units_per_usd: unitsPerUsd,
    actor: 'Ahmad',
  });
}

interface VoucherDto {
  id: number;
  voucherNo: string;
  kind: 'receipt' | 'payment';
  voucherDate: string;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  contraAccountId: number;
  contraAccountCode: string;
  contraAccountNameAr: string;
  contraAccountNameEn: string;
  method: string;
  currency: string;
  amountMinor: number;
  rateId: number | null;
  rateUnitsPerUsd: string | null;
  amountUsdCents: number;
  shiftId: number | null;
  reference: string | null;
  description: string;
  note: string | null;
  status: 'active' | 'reversed';
  entryId: number | null;
  entryNo: string | null;
  reversalEntryId: number | null;
  createdBy: string | null;
  createdAt: string;
  reversedBy: string | null;
  reversedAt: string | null;
}

interface LineRow {
  debit: number;
  credit: number;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  currency: string | null;
  amountMinor: number | null;
  memo: string | null;
  accountId: number;
  systemKey: string | null;
}

async function journalLines(db: DatabaseHandle, entryId: number): Promise<LineRow[]> {
  const { results } = await db
    .prepare(
      `SELECT l.debit_usd_cents, l.credit_usd_cents, l.party_type, l.party_id,
              l.party_name, l.currency, l.amount_minor, l.memo, l.account_id,
              a.system_key
         FROM journal_lines l
         JOIN accounts a ON a.id = l.account_id
        WHERE l.entry_id = ?
        ORDER BY l.id ASC`,
    )
    .bind(entryId)
    .all<{
      debit_usd_cents: number;
      credit_usd_cents: number;
      party_type: string | null;
      party_id: number | null;
      party_name: string | null;
      currency: string | null;
      amount_minor: number | null;
      memo: string | null;
      account_id: number;
      system_key: string | null;
    }>();
  return results.map((row) => ({
    debit: row.debit_usd_cents,
    credit: row.credit_usd_cents,
    partyType: row.party_type,
    partyId: row.party_id,
    partyName: row.party_name,
    currency: row.currency,
    amountMinor: row.amount_minor,
    memo: row.memo,
    accountId: row.account_id,
    systemKey: row.system_key,
  }));
}

async function customerBalance(db: DatabaseHandle, id: number): Promise<number> {
  const row = await db
    .prepare('SELECT credit_balance_usd_cents FROM customers WHERE id = ?')
    .bind(id)
    .first<{ credit_balance_usd_cents: number }>();
  return Number(row?.credit_balance_usd_cents ?? 0);
}

async function createVoucher(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ response: Response; dto: VoucherDto | null }> {
  const response = await vouchersApi.onRequestCreate(
    ctx(db, postReq(`${BASE}/api/accounting/vouchers`, body)),
  );
  if (response.status === 201 || response.status === 200) {
    return { response, dto: await readJson<VoucherDto>(response) };
  }
  return { response, dto: null };
}

/* ------------------------------------------------------------------ */
/* Create + journal + party + numbering + idempotency                  */
/* ------------------------------------------------------------------ */

describe('receipt / payment voucher API', () => {
  it('creates a USD receipt voucher with AR party, journal lines, numbering and idempotency', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const shiftId = await insertOpenShift(db, todayDate);
    const customerId = await insertCustomer(db, 'Ali Customer', 5000);
    const arId = await systemAccountId(db, 'ar');
    const cashId = await systemAccountId(db, 'cash');

    const body = {
      kind: 'receipt',
      voucherDate: todayDate,
      partyType: 'customer',
      partyId: customerId,
      partyName: 'Ignored free name',
      contraAccountId: arId,
      method: 'cash',
      currency: 'USD',
      amountMinor: 2000,
      reference: 'RCP-1',
      description: 'تحصيل دفعة من العميل',
      note: 'note text',
      clientRequestId: 'rv-1',
    };

    const first = await createVoucher(db, body);
    expect(first.response.status).toBe(201);
    const dto = first.dto as VoucherDto;
    const ymd = todayDate.replace(/-/g, '');
    expect(dto.voucherNo).toBe(`RV-${ymd}-000001`);
    expect(dto.kind).toBe('receipt');
    expect(dto.voucherDate).toBe(todayDate);
    expect(dto.partyType).toBe('customer');
    expect(dto.partyId).toBe(customerId);
    expect(dto.partyName).toBe('Ali Customer');
    expect(dto.contraAccountId).toBe(arId);
    expect(dto.contraAccountCode).toBe('1100');
    expect(dto.contraAccountNameAr).toBe('الذمم المدينة (العملاء)');
    expect(dto.contraAccountNameEn).toBe('Accounts receivable');
    expect(dto.method).toBe('cash');
    expect(dto.currency).toBe('USD');
    expect(dto.amountMinor).toBe(2000);
    expect(dto.rateId).toBeNull();
    expect(dto.rateUnitsPerUsd).toBeNull();
    expect(dto.amountUsdCents).toBe(2000);
    expect(dto.shiftId).toBe(shiftId);
    expect(dto.reference).toBe('RCP-1');
    expect(dto.description).toBe('تحصيل دفعة من العميل');
    expect(dto.note).toBe('note text');
    expect(dto.status).toBe('active');
    expect(dto.entryId).not.toBeNull();
    expect(dto.entryNo).toMatch(/^JE-\d{8}-\d{6}$/);
    expect(dto.reversalEntryId).toBeNull();
    expect(dto.createdBy).toBe('manager1');
    expect(typeof dto.createdAt).toBe('string');
    expect(dto.reversedBy).toBeNull();
    expect(dto.reversedAt).toBeNull();

    // Journal entry header and lines: Dr cash / Cr AR with customer party.
    const entry = await db
      .prepare(
        `SELECT entry_date, description, source_type, source_id, source_ref, created_by
           FROM journal_entries WHERE id = ?`,
      )
      .bind(dto.entryId as number)
      .first<{
        entry_date: string;
        description: string;
        source_type: string;
        source_id: number;
        source_ref: string;
        created_by: string;
      }>();
    expect(entry).toEqual({
      entry_date: todayDate,
      description: 'تحصيل دفعة من العميل',
      source_type: 'receipt_voucher',
      source_id: dto.id,
      source_ref: dto.voucherNo,
      created_by: 'manager1',
    });
    const lines = await journalLines(db, dto.entryId as number);
    expect(lines).toHaveLength(2);
    const cashLine = lines.find((line) => line.accountId === cashId);
    const arLine = lines.find((line) => line.accountId === arId);
    expect(cashLine).toMatchObject({
      debit: 2000,
      credit: 0,
      currency: 'USD',
      amountMinor: 2000,
    });
    expect(arLine).toMatchObject({
      debit: 0,
      credit: 2000,
      currency: 'USD',
      amountMinor: 2000,
      partyType: 'customer',
      partyId: customerId,
      partyName: 'Ali Customer',
    });

    // Cached customer balance decremented by the USD amount.
    expect(await customerBalance(db, customerId)).toBe(3000);

    // Idempotent replay: same voucher, 200, no second entry or balance change.
    const replay = await createVoucher(db, body);
    expect(replay.response.status).toBe(200);
    expect(replay.dto?.id).toBe(dto.id);
    expect(replay.dto?.voucherNo).toBe(dto.voucherNo);
    expect(await customerBalance(db, customerId)).toBe(3000);
    const entryCount = await db
      .prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'receipt_voucher'")
      .bind()
      .first<{ n: number }>();
    expect(Number(entryCount?.n ?? 0)).toBe(1);

    // Next voucher on the same day gets the next sequential number.
    const second = await createVoucher(db, {
      ...body,
      clientRequestId: 'rv-2',
      amountMinor: 500,
    });
    expect(second.response.status).toBe(201);
    expect(second.dto?.voucherNo).toBe(`RV-${ymd}-000002`);
    expect(await customerBalance(db, customerId)).toBe(2500);

    const audits = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'voucher.create'")
      .bind()
      .first<{ n: number }>();
    expect(Number(audits?.n ?? 0)).toBe(2);
  });

  it('rejects invalid voucher payloads and domain errors without creating rows', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const arId = await systemAccountId(db, 'ar');
    const apId = await systemAccountId(db, 'ap');
    const capitalId = await systemAccountId(db, 'capital');
    const customerId = await insertCustomer(db, 'Ali Customer', 0);
    const supplierId = await insertSupplier(db, 'Acme Supplies');

    const base = {
      kind: 'receipt',
      voucherDate: todayDate,
      partyType: 'customer',
      partyId: customerId,
      contraAccountId: arId,
      method: 'card',
      currency: 'USD',
      amountMinor: 1000,
      description: 'سند اختبار',
    };

    async function expectError(
      body: Record<string, unknown>,
      status: number,
      code: string,
    ): Promise<ErrorBody['error']> {
      const response = await vouchersApi.onRequestCreate(
        ctx(db, postReq(`${BASE}/api/accounting/vouchers`, body)),
      );
      expect(response.status).toBe(status);
      const error = await errorOf(response);
      expect(error.code).toBe(code);
      return error;
    }

    // No open shift for cash/shamcash.
    await expectError({ ...base, method: 'cash' }, 422, 'NO_OPEN_SHIFT');
    await expectError({ ...base, method: 'shamcash' }, 422, 'NO_OPEN_SHIFT');

    // Now open a shift so we can reach the remaining validations.
    await insertOpenShift(db, todayDate);

    // Group contra account, inactive account and missing account.
    const group11 = await accountIdByCode(db, '11');
    await expectError({ ...base, contraAccountId: group11 }, 422, 'ACCOUNT_IS_GROUP');
    const inactiveId = await insertRow(db, 'accounts', {
      code: '9991',
      name_ar: 'غير نشط',
      name_en: 'Inactive',
      type: 'asset',
      active: 0,
      is_group: 0,
    });
    await expectError({ ...base, contraAccountId: inactiveId }, 422, 'ACCOUNT_INACTIVE');
    await expectError({ ...base, contraAccountId: 999999 }, 422, 'ACCOUNT_NOT_FOUND');

    // AR needs a customer; AP needs a supplier.
    await expectError({ ...base, partyType: 'other', partyName: 'X', partyId: null }, 422, 'VALIDATION_ERROR');
    await expectError(
      {
        ...base,
        partyType: 'supplier',
        partyId: supplierId,
        contraAccountId: arId,
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        ...base,
        partyType: 'customer',
        partyId: customerId,
        contraAccountId: apId,
      },
      422,
      'VALIDATION_ERROR',
    );

    // Party must exist.
    await expectError({ ...base, partyId: 999999 }, 404, 'CUSTOMER_NOT_FOUND');
    await expectError(
      {
        ...base,
        partyType: 'supplier',
        partyId: 999999,
        contraAccountId: capitalId,
      },
      404,
      'SUPPLIER_NOT_FOUND',
    );

    // Dates: future and malformed.
    await expectError({ ...base, voucherDate: addDays(todayDate, 1) }, 422, 'INVALID_DATE');
    await expectError({ ...base, voucherDate: '2026-02-30' }, 422, 'INVALID_DATE');
    await expectError({ ...base, voucherDate: 'not-a-date' }, 422, 'INVALID_DATE');

    // Amount, currency, kind, method and schema errors.
    await expectError({ ...base, amountMinor: 0 }, 422, 'VALIDATION_ERROR');
    await expectError({ ...base, amountMinor: -5 }, 422, 'VALIDATION_ERROR');
    await expectError({ ...base, amountMinor: 10.5 }, 422, 'VALIDATION_ERROR');
    await expectError({ ...base, currency: 'TL' }, 422, 'VALIDATION_ERROR');
    await expectError({ ...base, kind: 'transfer' }, 422, 'VALIDATION_ERROR');
    await expectError({ ...base, method: 'cheque' }, 422, 'VALIDATION_ERROR');
    await expectError({ ...base, description: '   ' }, 422, 'VALIDATION_ERROR');
    await expectError(
      { ...base, partyType: 'customer', partyId: null, partyName: null },
      422,
      'VALIDATION_ERROR',
    );

    // SYP requires a pinned rate for the voucher date.
    const missingRate = await expectError(
      { ...base, currency: 'SYP', amountMinor: 15000 },
      422,
      'RATE_NOT_SET',
    );
    expect(missingRate.details?.currency).toBe('SYP');

    // Nothing was persisted by any failed request.
    const voucherCount = await db
      .prepare('SELECT COUNT(*) AS n FROM vouchers')
      .bind()
      .first<{ n: number }>();
    expect(Number(voucherCount?.n ?? 0)).toBe(0);
    const entryCount = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(entryCount?.n ?? 0)).toBe(0);
  });

  it('converts SYP via the pinned rate, maps card/wallet to bank/wallet, and copies other party names', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    await insertOpenShift(db, todayDate);
    const capitalId = await systemAccountId(db, 'capital');
    const bankId = await systemAccountId(db, 'bank');
    const apId = await systemAccountId(db, 'ap');
    const supplierId = await insertSupplier(db, 'Acme Supplies');
    const rateId = await insertSypRate(db, todayDate, '15000');

    const receipt = await createVoucher(db, {
      kind: 'receipt',
      voucherDate: todayDate,
      partyType: 'other',
      partyName: '  Walk-in  ',
      contraAccountId: capitalId,
      method: 'card',
      currency: 'SYP',
      amountMinor: 30000,
      description: 'إيداع رأس مال',
    });
    expect(receipt.response.status).toBe(201);
    const dto = receipt.dto as VoucherDto;
    expect(dto.partyType).toBe('other');
    expect(dto.partyId).toBeNull();
    expect(dto.partyName).toBe('Walk-in');
    expect(dto.method).toBe('card');
    expect(dto.currency).toBe('SYP');
    expect(dto.amountMinor).toBe(30000);
    expect(dto.rateId).toBe(rateId);
    expect(dto.rateUnitsPerUsd).toBe('15000');
    expect(dto.amountUsdCents).toBe(200);
    expect(dto.shiftId).toBeNull();
    expect(dto.voucherNo).toMatch(/^RV-\d{8}-000001$/);

    const lines = await journalLines(db, dto.entryId as number);
    const bankLine = lines.find((line) => line.accountId === bankId);
    const capitalLine = lines.find((line) => line.accountId === capitalId);
    expect(bankLine).toMatchObject({
      debit: 200,
      credit: 0,
      currency: 'SYP',
      amountMinor: 30000,
    });
    expect(capitalLine).toMatchObject({
      debit: 0,
      credit: 200,
      currency: 'SYP',
      amountMinor: 30000,
      partyType: 'other',
      partyName: 'Walk-in',
    });

    // Payment voucher against AP with a supplier party (card -> bank credit).
    const payment = await createVoucher(db, {
      kind: 'payment',
      voucherDate: todayDate,
      partyType: 'supplier',
      partyId: supplierId,
      contraAccountId: apId,
      method: 'card',
      currency: 'USD',
      amountMinor: 1200,
      description: 'دفع مورد بالبطاقة',
      clientRequestId: 'pv-card-1',
    });
    expect(payment.response.status).toBe(201);
    const paid = payment.dto as VoucherDto;
    expect(paid.voucherNo).toMatch(/^PV-\d{8}-000001$/);
    expect(paid.partyName).toBe('Acme Supplies');
    expect(paid.shiftId).toBeNull();
    const payLines = await journalLines(db, paid.entryId as number);
    expect(payLines.find((line) => line.accountId === apId)).toMatchObject({
      debit: 1200,
      credit: 0,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Acme Supplies',
    });
    expect(payLines.find((line) => line.accountId === bankId)).toMatchObject({
      debit: 0,
      credit: 1200,
    });

    // A SYP voucher dated before the pinned rate gets RATE_NOT_SET.
    if (todayDate > '2000-01-02') {
      const yesterday = addDays(todayDate, -1);
      const missing = await vouchersApi.onRequestCreate(
        ctx(
          db,
          postReq(`${BASE}/api/accounting/vouchers`, {
            kind: 'receipt',
            voucherDate: yesterday,
            partyType: 'other',
            partyName: 'X',
            contraAccountId: capitalId,
            method: 'card',
            currency: 'SYP',
            amountMinor: 15000,
            description: 'بدون سعر صرف',
          }),
        ),
      );
      expect(missing.status).toBe(422);
      expect((await errorOf(missing)).code).toBe('RATE_NOT_SET');
    }
  });

  /* ------------------------------------------------------------------ */
  /* Drawer checks + reversal                                           */
  /* ------------------------------------------------------------------ */

  it('enforces drawer buckets for cash/shamcash payment vouchers and blocks reversal on a closed shift', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const shiftId = await insertOpenShift(db, todayDate, { USD: 1000 });
    const apId = await systemAccountId(db, 'ap');
    const cashId = await systemAccountId(db, 'cash');
    const supplierId = await insertSupplier(db, 'Acme Supplies');

    const basePayment = {
      kind: 'payment',
      voucherDate: todayDate,
      partyType: 'supplier',
      partyId: supplierId,
      contraAccountId: apId,
      currency: 'USD',
      description: 'دفع نقدي لمورد',
    };

    const tooMuchCash = await vouchersApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers`, { ...basePayment, method: 'cash', amountMinor: 1500 }),
      ),
    );
    expect(tooMuchCash.status).toBe(422);
    const cashError = await errorOf(tooMuchCash);
    expect(cashError.code).toBe('INSUFFICIENT_DRAWER_CASH');
    expect(cashError.details?.expectedCashMinor).toBe(1000);

    // No ShamCash in the shift yet -> any shamcash payment is rejected.
    const tooMuchSham = await vouchersApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers`, {
          ...basePayment,
          method: 'shamcash',
          amountMinor: 100,
        }),
      ),
    );
    expect(tooMuchSham.status).toBe(422);
    expect((await errorOf(tooMuchSham)).code).toBe('INSUFFICIENT_SHAMCASH');

    const cashPayment = await createVoucher(db, {
      ...basePayment,
      method: 'cash',
      amountMinor: 600,
      clientRequestId: 'pv-cash-1',
    });
    expect(cashPayment.response.status).toBe(201);
    const cashDto = cashPayment.dto as VoucherDto;
    expect(cashDto.shiftId).toBe(shiftId);
    const cashLines = await journalLines(db, cashDto.entryId as number);
    expect(cashLines.find((line) => line.accountId === apId)).toMatchObject({
      debit: 600,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Acme Supplies',
    });
    expect(cashLines.find((line) => line.accountId === cashId)).toMatchObject({
      debit: 0,
      credit: 600,
    });

    // Reversal date validations.
    const future = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${cashDto.id}/reverse`, {
          entryDate: addDays(todayDate, 1),
        }),
        { id: String(cashDto.id) },
      ),
    );
    expect(future.status).toBe(422);
    expect((await errorOf(future)).code).toBe('INVALID_DATE');

    const beforeVoucher = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${cashDto.id}/reverse`, {
          entryDate: addDays(todayDate, -1),
        }),
        { id: String(cashDto.id) },
      ),
    );
    expect(beforeVoucher.status).toBe(422);
    expect((await errorOf(beforeVoucher)).code).toBe('INVALID_DATE');

    // Close the shift: cash voucher reversal is blocked.
    await db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE id = ?").bind(`${todayDate}T18:00:00Z`, shiftId).run();
    const blocked = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${cashDto.id}/reverse`, {}),
        { id: String(cashDto.id) },
      ),
    );
    expect(blocked.status).toBe(409);
    expect((await errorOf(blocked)).code).toBe('SHIFT_CLOSED');
    const stillActive = await db
      .prepare('SELECT status FROM vouchers WHERE id = ?')
      .bind(cashDto.id)
      .first<{ status: string }>();
    expect(stillActive?.status).toBe('active');

    // Non-cash vouchers need no open shift: create and reverse a card receipt
    // against AR for a customer while the shift is closed.
    const customerId = await insertCustomer(db, 'Reem Customer', 1000);
    const arId = await systemAccountId(db, 'ar');
    const cardReceipt = await createVoucher(db, {
      kind: 'receipt',
      voucherDate: todayDate,
      partyType: 'customer',
      partyId: customerId,
      contraAccountId: arId,
      method: 'card',
      currency: 'USD',
      amountMinor: 400,
      description: 'تحصيل بطاقة',
    });
    expect(cardReceipt.response.status).toBe(201);
    const cardDto = cardReceipt.dto as VoucherDto;
    expect(cardDto.shiftId).toBeNull();
    expect(await customerBalance(db, customerId)).toBe(600);
    const cardReversed = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${cardDto.id}/reverse`, {
          note: 'خطأ إدخال',
          entryDate: todayDate,
        }),
        { id: String(cardDto.id) },
      ),
    );
    expect(cardReversed.status).toBe(200);
    const cardReversedDto = await readJson<VoucherDto>(cardReversed);
    expect(cardReversedDto.status).toBe('reversed');
    expect(cardReversedDto.reversedBy).toBe('manager1');
    expect(typeof cardReversedDto.reversedAt).toBe('string');
    expect(cardReversedDto.reversalEntryId).not.toBeNull();
    expect(cardReversedDto.entryId).toBe(cardDto.entryId);
    expect(await customerBalance(db, customerId)).toBe(1000);

    // Reversing an already reversed voucher is rejected.
    const again = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${cardDto.id}/reverse`, {}),
        { id: String(cardDto.id) },
      ),
    );
    expect(again.status).toBe(409);
    expect((await errorOf(again)).code).toBe('VOUCHER_NOT_ACTIVE');

    // Reopen the shift and reverse the cash payment voucher.
    await db.prepare("UPDATE shifts SET status = 'open', closed_at = NULL WHERE id = ?").bind(shiftId).run();
    const reversed = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${cashDto.id}/reverse`, {
          note: 'دفع مكرر',
        }),
        { id: String(cashDto.id) },
      ),
    );
    expect(reversed.status).toBe(200);
    const reversedDto = await readJson<VoucherDto>(reversed);
    expect(reversedDto.status).toBe('reversed');
    expect(reversedDto.reversalEntryId).not.toBeNull();
    expect(reversedDto.reversalEntryId).not.toBe(cashDto.entryId);

    // Original entry is voided; reversal swaps cash/AP with the voucher date rules.
    const originalEntry = await db
      .prepare('SELECT voided_by_entry_id FROM journal_entries WHERE id = ?')
      .bind(cashDto.entryId as number)
      .first<{ voided_by_entry_id: number | null }>();
    expect(originalEntry?.voided_by_entry_id).toBe(reversedDto.reversalEntryId);
    const reversalHeader = await db
      .prepare(
        `SELECT entry_date, description, source_type, source_id, reverses_entry_id
           FROM journal_entries WHERE id = ?`,
      )
      .bind(reversedDto.reversalEntryId as number)
      .first<{
        entry_date: string;
        description: string;
        source_type: string;
        source_id: number;
        reverses_entry_id: number;
      }>();
    expect(reversalHeader).toMatchObject({
      entry_date: todayDate,
      source_type: 'reversal',
      source_id: cashDto.entryId,
      reverses_entry_id: cashDto.entryId,
    });
    expect(reversalHeader?.description).toContain('دفع مكرر');
    const reversalLines = await journalLines(db, reversedDto.reversalEntryId as number);
    expect(reversalLines.find((line) => line.accountId === apId)).toMatchObject({
      debit: 0,
      credit: 600,
      partyName: 'Acme Supplies',
    });
    expect(reversalLines.find((line) => line.accountId === cashId)).toMatchObject({
      debit: 600,
      credit: 0,
    });

    const audits = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'voucher.reverse'")
      .bind()
      .first<{ n: number }>();
    expect(Number(audits?.n ?? 0)).toBe(2);
  });

  it('keeps the customer cached balance in sync for receipt and payment vouchers and their reversals', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    await insertOpenShift(db, todayDate, { USD: 2000 });
    const customerId = await insertCustomer(db, 'Ali Customer', 1000);
    const arId = await systemAccountId(db, 'ar');

    // Receipt from customer decrements the balance.
    const receipt = await createVoucher(db, {
      kind: 'receipt',
      voucherDate: todayDate,
      partyType: 'customer',
      partyId: customerId,
      contraAccountId: arId,
      method: 'cash',
      currency: 'USD',
      amountMinor: 600,
      description: 'تحصيل',
    });
    expect(receipt.response.status).toBe(201);
    expect(await customerBalance(db, customerId)).toBe(400);
    const receiptReversed = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${receipt.dto?.id}/reverse`, {}),
        { id: String(receipt.dto?.id) },
      ),
    );
    expect(receiptReversed.status).toBe(200);
    expect(await customerBalance(db, customerId)).toBe(1000);

    // Payment to a customer (AR contra) increments the balance; reversal restores.
    const payment = await createVoucher(db, {
      kind: 'payment',
      voucherDate: todayDate,
      partyType: 'customer',
      partyId: customerId,
      contraAccountId: arId,
      method: 'cash',
      currency: 'USD',
      amountMinor: 300,
      description: 'دفع للعميل',
      clientRequestId: 'pv-customer-1',
    });
    expect(payment.response.status).toBe(201);
    expect(await customerBalance(db, customerId)).toBe(1300);
    const paymentReversed = await vouchersApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${payment.dto?.id}/reverse`, {}),
        { id: String(payment.dto?.id) },
      ),
    );
    expect(paymentReversed.status).toBe(200);
    expect(await customerBalance(db, customerId)).toBe(1000);
  });

  it('lists, filters, searches, paginates and returns voucher detail', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const yesterday = addDays(todayDate, -1);
    const customerId = await insertCustomer(db, 'Ali Customer', 5000);
    const arId = await systemAccountId(db, 'ar');
    const capitalId = await systemAccountId(db, 'capital');

    const r1 = await createVoucher(db, {
      kind: 'receipt',
      voucherDate: todayDate,
      partyType: 'customer',
      partyId: customerId,
      contraAccountId: arId,
      method: 'card',
      currency: 'USD',
      amountMinor: 500,
      reference: 'REF-ALPHA',
      description: 'تحصيل أول',
    });
    const r2 = await createVoucher(db, {
      kind: 'receipt',
      voucherDate: yesterday,
      partyType: 'other',
      partyName: 'Walk-in',
      contraAccountId: capitalId,
      method: 'card',
      currency: 'USD',
      amountMinor: 700,
      reference: 'REF-BETA',
      description: 'إيداع رأسمال',
    });
    const p1 = await createVoucher(db, {
      kind: 'payment',
      voucherDate: yesterday,
      partyType: 'other',
      partyName: 'Owner',
      contraAccountId: capitalId,
      method: 'card',
      currency: 'USD',
      amountMinor: 900,
      description: 'سحب مالك',
    });
    expect(r1.response.status).toBe(201);
    expect(r2.response.status).toBe(201);
    expect(p1.response.status).toBe(201);

    interface ListBody {
      rows: VoucherDto[];
      total: number;
    }
    async function list(query = ''): Promise<{ response: Response; body: ListBody }> {
      const response = await vouchersApi.onRequestList(
        ctx(db, getReq(`${BASE}/api/accounting/vouchers${query}`)),
      );
      if (response.status !== 200) return { response, body: { rows: [], total: 0 } };
      return { response, body: await readJson<ListBody>(response) };
    }

    const all = await list();
    expect(all.response.status).toBe(200);
    expect(all.body.total).toBe(3);
    expect(all.body.rows.map((row) => row.id)).toEqual([r1.dto?.id, p1.dto?.id, r2.dto?.id]);

    const receipts = await list('?kind=receipt');
    expect(receipts.body.total).toBe(2);
    expect(receipts.body.rows.every((row) => row.kind === 'receipt')).toBe(true);

    const payments = await list('?kind=payment');
    expect(payments.body.total).toBe(1);
    expect(payments.body.rows[0].id).toBe(p1.dto?.id);

    const todayOnly = await list(`?from=${todayDate}&to=${todayDate}`);
    expect(todayOnly.body.total).toBe(1);
    expect(todayOnly.body.rows[0].id).toBe(r1.dto?.id);

    const customerParty = await list('?partyType=customer');
    expect(customerParty.body.total).toBe(1);
    expect(customerParty.body.rows[0].id).toBe(r1.dto?.id);

    const search = await list('?query=ALPHA');
    expect(search.body.total).toBe(1);
    expect(search.body.rows[0].id).toBe(r1.dto?.id);

    const searchParty = await list(`?query=${encodeURIComponent('Walk-in')}`);
    expect(searchParty.body.total).toBe(1);
    expect(searchParty.body.rows[0].id).toBe(r2.dto?.id);

    const page1 = await list('?limit=1&offset=0');
    expect(page1.body.total).toBe(3);
    expect(page1.body.rows).toHaveLength(1);
    expect(page1.body.rows[0].id).toBe(r1.dto?.id);
    const page2 = await list('?limit=1&offset=1');
    expect(page2.body.rows[0].id).toBe(p1.dto?.id);

    for (const query of [
      '?kind=transfer',
      '?partyType=bogus',
      '?from=2026-02-30',
      '?to=nope',
      `?from=${todayDate}&to=${yesterday}`,
      '?limit=0',
      '?limit=abc',
      '?offset=-1',
      '?offset=1.5',
    ]) {
      const bad = await list(query);
      expect(bad.response.status).toBe(422);
      expect((await errorOf(bad.response)).code).toBe('VALIDATION_ERROR');
    }

    // Detail by params id / pathname / missing.
    const detail = await vouchersApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/vouchers/${r1.dto?.id}`), {
        id: String(r1.dto?.id),
      }),
    );
    expect(detail.status).toBe(200);
    expect((await readJson<VoucherDto>(detail)).id).toBe(r1.dto?.id);

    const missing = await vouchersApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/vouchers/999999`), { id: '999999' }),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('VOUCHER_NOT_FOUND');

    const reverseMissing = await vouchersApi.onRequestReverse(
      ctx(db, postReq(`${BASE}/api/accounting/vouchers/999999/reverse`, {}), { id: '999999' }),
    );
    expect(reverseMissing.status).toBe(404);
    expect((await errorOf(reverseMissing)).code).toBe('VOUCHER_NOT_FOUND');
  });
});

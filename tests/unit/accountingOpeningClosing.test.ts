// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as openingApi from '../../server/api/accountingOpening';
import * as closingApi from '../../server/api/accountingClosing';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import {
  createJournalEntry,
  postSource,
  reverseEntry,
  syncAccounting,
} from '../../server/accounting/posting';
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

function emptyPostReq(url: string): Request {
  return new Request(url, { method: 'POST' });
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
  const row = await db
    .prepare('SELECT id FROM accounts WHERE code = ?')
    .bind(code)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing account ${code}`);
  return Number(row.id);
}

async function insertCustomer(db: DatabaseHandle, name: string): Promise<number> {
  return insertRow(db, 'customers', { name });
}

async function insertSupplier(db: DatabaseHandle, name: string): Promise<number> {
  return insertRow(db, 'suppliers', { name, active: 1 });
}

async function insertClosedShift(db: DatabaseHandle, businessDate: string, usdFloat: number): Promise<number> {
  const shiftId = await insertRow(db, 'shifts', {
    business_date: businessDate,
    status: 'closed',
    opened_at: `${businessDate}T08:00:00Z`,
    closed_at: `${businessDate}T18:00:00Z`,
    opened_by: 'Ahmad',
    closed_by: 'Ahmad',
  });
  await insertRow(db, 'shift_currency_totals', {
    shift_id: shiftId,
    currency: 'USD',
    opening_float_minor: usdFloat,
  });
  return shiftId;
}

interface OpeningLineDto {
  id: number;
  accountId: number;
  accountCode: string;
  accountNameAr: string;
  accountNameEn: string;
  accountType: string;
  debitUsdCents: number;
  creditUsdCents: number;
  memo: string | null;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  currency: string | null;
  amountMinor: number | null;
}

interface OpeningEntryDto {
  id: number;
  entryNo: string;
  entryDate: string;
  description: string;
  note: string | null;
  lines: OpeningLineDto[];
  totalDebitUsdCents: number;
  totalCreditUsdCents: number;
  active: boolean;
  voided: boolean;
  reversed: boolean;
  sourceType: string | null;
  sourceId: number | null;
  sourceRef: string | null;
  reversesEntryId: number | null;
  voidedByEntryId: number | null;
  reversalEntryId: number | null;
  createdBy: string | null;
  createdAt: string;
}

interface ClosingPreviewLineDto {
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  amountUsdCents: number;
}

interface ClosingPreviewDto {
  revenue: ClosingPreviewLineDto[];
  expense: ClosingPreviewLineDto[];
  totalRevenueUsdCents: number;
  totalExpensesUsdCents: number;
  netIncomeUsdCents: number;
}

interface ClosingDto {
  id: number;
  fiscalYear: number;
  fromDate: string;
  toDate: string;
  entryId: number;
  entryNo: string;
  netIncomeUsdCents: number;
  revenueTotalUsdCents: number;
  expenseTotalUsdCents: number;
  status: 'active' | 'reversed';
  reversalEntryId: number | null;
  createdBy: string | null;
  createdAt: string;
  reversedBy: string | null;
  reversedAt: string | null;
}

interface ClosingPreviewResponse {
  year: number;
  from: string;
  to: string;
  active: ClosingDto | null;
  preview: ClosingPreviewDto;
  history: ClosingDto[];
}

async function activeBalance(db: DatabaseHandle, systemKey: string): Promise<number> {
  const id = await systemAccountId(db, systemKey);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS balance
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ?
          AND e.voided_by_entry_id IS NULL
          AND e.reverses_entry_id IS NULL`,
    )
    .bind(id)
    .first<{ balance: number }>();
  return Number(row?.balance ?? 0);
}

async function entryLines(db: DatabaseHandle, entryId: number) {
  const { results } = await db
    .prepare(
      `SELECT a.system_key, l.debit_usd_cents, l.credit_usd_cents, l.party_type,
              l.party_id, l.party_name
         FROM journal_lines l
         JOIN accounts a ON a.id = l.account_id
        WHERE l.entry_id = ?
        ORDER BY l.id ASC`,
    )
    .bind(entryId)
    .all<{
      system_key: string | null;
      debit_usd_cents: number;
      credit_usd_cents: number;
      party_type: string | null;
      party_id: number | null;
      party_name: string | null;
    }>();
  return results;
}

/* ------------------------------------------------------------------ */
/* Opening entry                                                       */
/* ------------------------------------------------------------------ */

describe('opening entry API', () => {
  it('creates a balanced opening entry with AR/AP party tagging and blocks a second active one', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const arId = await systemAccountId(db, 'ar');
    const apId = await systemAccountId(db, 'ap');
    const capitalId = await systemAccountId(db, 'capital');
    const customerId = await insertCustomer(db, 'Ali Customer');
    const supplierId = await insertSupplier(db, 'Acme Supplies');

    const response = await openingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: todayDate,
          lines: [
            { accountId: cashId, debitUsdCents: 10000, memo: '  drawer  ' },
            { accountId: arId, debitUsdCents: 5000, partyType: 'customer', partyId: customerId },
            {
              accountId: apId,
              creditUsdCents: 3000,
              partyType: 'supplier',
              partyId: supplierId,
              partyName: 'Free name ignored',
            },
            { accountId: capitalId, creditUsdCents: 12000 },
          ],
        }),
      ),
    );
    expect(response.status).toBe(201);
    const dto = await readJson<OpeningEntryDto>(response);
    const year = Number(todayDate.slice(0, 4));
    expect(dto.entryNo).toMatch(/^JE-\d{8}-\d{6}$/);
    expect(dto.entryDate).toBe(todayDate);
    expect(dto.description).toBe('قيد افتتاحي');
    expect(dto.note).toBeNull();
    expect(dto.active).toBe(true);
    expect(dto.voided).toBe(false);
    expect(dto.reversed).toBe(false);
    expect(dto.sourceType).toBe('opening_entry');
    expect(dto.sourceId).toBe(year);
    expect(dto.sourceRef).toBe(`OPEN-${year}`);
    expect(dto.reversesEntryId).toBeNull();
    expect(dto.voidedByEntryId).toBeNull();
    expect(dto.reversalEntryId).toBeNull();
    expect(dto.createdBy).toBe('manager1');
    expect(typeof dto.createdAt).toBe('string');
    expect(dto.totalDebitUsdCents).toBe(15000);
    expect(dto.totalCreditUsdCents).toBe(15000);
    expect(dto.lines).toHaveLength(4);

    const cashLine = dto.lines.find((line) => line.accountId === cashId);
    expect(cashLine).toMatchObject({
      accountCode: '1000',
      debitUsdCents: 10000,
      creditUsdCents: 0,
      memo: 'drawer',
    });
    const arLine = dto.lines.find((line) => line.accountId === arId);
    expect(arLine).toMatchObject({
      accountCode: '1100',
      debitUsdCents: 5000,
      creditUsdCents: 0,
      partyType: 'customer',
      partyId: customerId,
      partyName: 'Ali Customer',
    });
    const apLine = dto.lines.find((line) => line.accountId === apId);
    expect(apLine).toMatchObject({
      creditUsdCents: 3000,
      debitUsdCents: 0,
      partyType: 'supplier',
      partyId: supplierId,
      partyName: 'Acme Supplies',
    });
    const capitalLine = dto.lines.find((line) => line.accountId === capitalId);
    expect(capitalLine).toMatchObject({ creditUsdCents: 12000, partyType: null, partyName: null });

    const entryRow = await db
      .prepare(
        `SELECT entry_date, description, source_type, source_id, source_ref, created_by
           FROM journal_entries WHERE id = ?`,
      )
      .bind(dto.id)
      .first<{
        entry_date: string;
        description: string;
        source_type: string;
        source_id: number;
        source_ref: string;
        created_by: string;
      }>();
    expect(entryRow).toEqual({
      entry_date: todayDate,
      description: 'قيد افتتاحي',
      source_type: 'opening_entry',
      source_id: year,
      source_ref: `OPEN-${year}`,
      created_by: 'manager1',
    });
    expect(await activeBalance(db, 'cash')).toBe(10000);
    expect(await activeBalance(db, 'ar')).toBe(5000);
    expect(await activeBalance(db, 'ap')).toBe(-3000);
    expect(await activeBalance(db, 'capital')).toBe(-12000);

    // Only one active opening entry at a time.
    const second = await openingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: todayDate,
          description: 'Another opening',
          lines: [
            { accountId: cashId, debitUsdCents: 100 },
            { accountId: capitalId, creditUsdCents: 100 },
          ],
        }),
      ),
    );
    expect(second.status).toBe(409);
    const secondError = await errorOf(second);
    expect(secondError.code).toBe('OPENING_ENTRY_EXISTS');
    expect(secondError.details?.entryId).toBe(dto.id);

    // List returns the opening entry newest first with loaded lines/totals.
    const listResponse = await openingApi.onRequestList(
      ctx(db, getReq(`${BASE}/api/accounting/opening-entry`)),
    );
    expect(listResponse.status).toBe(200);
    const list = await readJson<OpeningEntryDto[]>(listResponse);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(dto.id);
    expect(list[0].lines).toHaveLength(4);
    expect(list[0].active).toBe(true);

    const audits = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'opening_entry.create'")
      .bind()
      .first<{ n: number }>();
    expect(Number(audits?.n ?? 0)).toBe(1);
  });

  it('validates opening entry dates, balance, accounts, group accounts and AR/AP party rules', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const arId = await systemAccountId(db, 'ar');
    const apId = await systemAccountId(db, 'ap');
    const capitalId = await systemAccountId(db, 'capital');
    const customerId = await insertCustomer(db, 'Ali Customer');

    async function expectError(
      body: Record<string, unknown>,
      status: number,
      code: string,
    ): Promise<ErrorBody['error']> {
      const response = await openingApi.onRequestCreate(
        ctx(db, postReq(`${BASE}/api/accounting/opening-entry`, body)),
      );
      expect(response.status).toBe(status);
      const error = await errorOf(response);
      expect(error.code).toBe(code);
      return error;
    }

    const baseLines = [
      { accountId: cashId, debitUsdCents: 1000 },
      { accountId: capitalId, creditUsdCents: 1000 },
    ];

    await expectError(
      { entryDate: '2026-02-30', lines: baseLines },
      422,
      'INVALID_DATE',
    );
    await expectError(
      { entryDate: addDays(todayDate, 1), lines: baseLines },
      422,
      'INVALID_DATE',
    );
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: cashId, debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 900 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      { entryDate: todayDate, lines: [{ accountId: cashId, debitUsdCents: 1000 }] },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: cashId, debitUsdCents: 1000, creditUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: 999999, debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'ACCOUNT_NOT_FOUND',
    );

    const inactiveId = await insertRow(db, 'accounts', {
      code: '9992',
      name_ar: 'غير نشط',
      name_en: 'Inactive',
      type: 'asset',
      active: 0,
      is_group: 0,
    });
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: inactiveId, debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'ACCOUNT_INACTIVE',
    );

    const group11 = await accountIdByCode(db, '11');
    const groupError = await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: group11, debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'ACCOUNT_IS_GROUP',
    );
    expect(groupError.details?.accountId).toBe(group11);

    // AR line must be customer-tagged; AP line supplier-tagged.
    const arNoParty = await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: arId, debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    expect(String(arNoParty.details?.field)).toContain('partyType');

    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: arId, debitUsdCents: 1000, partyType: 'customer', partyName: 'No id' },
          // Missing credit line -> unbalanced, but the party rule passes schema.
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: apId, creditUsdCents: 1000, partyType: 'customer', partyId: customerId },
          { accountId: capitalId, debitUsdCents: 1000 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: arId, debitUsdCents: 1000, partyType: 'customer', partyId: 999999 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      404,
      'CUSTOMER_NOT_FOUND',
    );
    await expectError(
      {
        entryDate: todayDate,
        lines: [
          { accountId: apId, creditUsdCents: 1000, partyType: 'supplier', partyId: 999999 },
          { accountId: capitalId, debitUsdCents: 1000 },
        ],
      },
      404,
      'SUPPLIER_NOT_FOUND',
    );

    // No entries were created by any invalid request.
    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries')
      .bind()
      .first<{ n: number }>();
    expect(Number(count?.n ?? 0)).toBe(0);

    // Free partyName is allowed when partyId is null; description/note honored.
    const freeParty = await openingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: todayDate,
          description: '  افتتاحي مخصص  ',
          note: '  note  ',
          lines: [
            { accountId: arId, debitUsdCents: 800, partyType: 'customer', partyName: '  Walk-in Customer  ' },
            { accountId: capitalId, creditUsdCents: 800 },
          ],
        }),
      ),
    );
    expect(freeParty.status).toBe(201);
    const freeDto = await readJson<OpeningEntryDto>(freeParty);
    expect(freeDto.description).toBe('افتتاحي مخصص');
    expect(freeDto.note).toBe('note');
    const freeArLine = freeDto.lines.find((line) => line.accountId === arId);
    expect(freeArLine).toMatchObject({
      partyType: 'customer',
      partyId: null,
      partyName: 'Walk-in Customer',
    });
  });

  it('reverses an active automatic opening_balance entry and sync skips auto-opening once an opening entry exists', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');

    // Earliest shift has a USD 5000 float -> automatic opening_balance entry.
    await insertClosedShift(db, '2026-12-01', 5000);
    const autoEntryId = await postSource(db, 'opening_balance', 1);
    expect(autoEntryId).not.toBeNull();
    expect(await activeBalance(db, 'cash')).toBe(5000);

    const response = await openingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: todayDate,
          description: 'قيد افتتاحي يدوي',
          lines: [
            { accountId: cashId, debitUsdCents: 7000 },
            { accountId: capitalId, creditUsdCents: 7000 },
          ],
        }),
      ),
    );
    expect(response.status).toBe(201);
    const dto = await readJson<OpeningEntryDto>(response);

    // Automatic opening_balance entry is voided with a reversal today.
    const autoRow = await db
      .prepare('SELECT voided_by_entry_id FROM journal_entries WHERE id = ?')
      .bind(autoEntryId as number)
      .first<{ voided_by_entry_id: number | null }>();
    expect(autoRow?.voided_by_entry_id).not.toBeNull();
    const reversalRow = await db
      .prepare(
        `SELECT entry_date, description, source_type, source_id, reverses_entry_id
           FROM journal_entries WHERE id = ?`,
      )
      .bind(autoRow?.voided_by_entry_id as number)
      .first<{
        entry_date: string;
        description: string;
        source_type: string;
        source_id: number;
        reverses_entry_id: number;
      }>();
    expect(reversalRow).toMatchObject({
      entry_date: todayDate,
      source_type: 'reversal',
      source_id: autoEntryId,
      reverses_entry_id: autoEntryId,
    });
    expect(reversalRow?.description).toContain('عكس الرصيد الافتتاحي التلقائي');

    // Cash is not double counted: auto 5000 + its reversal -5000 cancel, leaving 7000.
    expect(await activeBalance(db, 'cash')).toBe(7000);
    expect(await activeBalance(db, 'opening_equity')).toBe(0);
    expect(await activeBalance(db, 'capital')).toBe(-7000);

    expect(dto.active).toBe(true);

    // Separate DB: no automatic opening_balance posted yet, but an opening
    // entry row exists -> syncAccounting must not create the automatic entry
    // (even after the opening entry is reversed, since the row remains).
    const db2 = await freshDb();
    const today2 = await today(db2);
    const cash2 = await systemAccountId(db2, 'cash');
    const capital2 = await systemAccountId(db2, 'capital');
    await insertClosedShift(db2, '2026-12-01', 5000);
    const manualOpening = await openingApi.onRequestCreate(
      ctx(
        db2,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: today2,
          lines: [
            { accountId: cash2, debitUsdCents: 7000 },
            { accountId: capital2, creditUsdCents: 7000 },
          ],
        }),
      ),
    );
    expect(manualOpening.status).toBe(201);
    const manualDto = await readJson<OpeningEntryDto>(manualOpening);
    const autoCountBefore = await db2
      .prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'opening_balance'")
      .bind()
      .first<{ n: number }>();
    expect(Number(autoCountBefore?.n ?? 0)).toBe(0);

    expect(await syncAccounting(db2)).toEqual({ posted: 0, skipped: 0 });
    const autoCountAfter = await db2
      .prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'opening_balance'")
      .bind()
      .first<{ n: number }>();
    expect(Number(autoCountAfter?.n ?? 0)).toBe(0);

    const reversedManual = await openingApi.onRequestReverse(
      ctx(
        db2,
        postReq(`${BASE}/api/accounting/opening-entry/${manualDto.id}/reverse`, {}),
        { id: String(manualDto.id) },
      ),
    );
    expect(reversedManual.status).toBe(200);
    expect(await syncAccounting(db2)).toEqual({ posted: 0, skipped: 0 });
    const autoCountAfterReverse = await db2
      .prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'opening_balance'")
      .bind()
      .first<{ n: number }>();
    expect(Number(autoCountAfterReverse?.n ?? 0)).toBe(0);
  });

  it('reverses an opening entry with date rules and allows creating a new one afterwards', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');

    const created = await openingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: todayDate,
          lines: [
            { accountId: cashId, debitUsdCents: 2500 },
            { accountId: capitalId, creditUsdCents: 2500 },
          ],
        }),
      ),
    );
    expect(created.status).toBe(201);
    const dto = await readJson<OpeningEntryDto>(created);

    // Other journal entry id is not an opening entry.
    const manual = await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'manual entry',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: capitalId, creditUsdCents: 100 },
      ],
    });
    const notOpening = await openingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry/${manual.id}/reverse`, {}),
        { id: String(manual.id) },
      ),
    );
    expect(notOpening.status).toBe(422);
    expect((await errorOf(notOpening)).code).toBe('ENTRY_NOT_REVERSIBLE');

    const missing = await openingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry/999999/reverse`, {}),
        { id: '999999' },
      ),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('ENTRY_NOT_FOUND');

    const future = await openingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry/${dto.id}/reverse`, {
          entryDate: addDays(todayDate, 1),
        }),
        { id: String(dto.id) },
      ),
    );
    expect(future.status).toBe(422);
    expect((await errorOf(future)).code).toBe('INVALID_DATE');

    const beforeEntry = await openingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry/${dto.id}/reverse`, {
          entryDate: addDays(todayDate, -1),
        }),
        { id: String(dto.id) },
      ),
    );
    expect(beforeEntry.status).toBe(422);
    expect((await errorOf(beforeEntry)).code).toBe('INVALID_DATE');

    // Empty body defaults the reversal date to today and accepts a note.
    const reversed = await openingApi.onRequestReverse(
      ctx(db, emptyPostReq(`${BASE}/api/accounting/opening-entry/${dto.id}/reverse`), {
        id: String(dto.id),
      }),
    );
    expect(reversed.status).toBe(200);
    const reversedDto = await readJson<OpeningEntryDto>(reversed);
    expect(reversedDto.id).toBe(dto.id);
    expect(reversedDto.active).toBe(false);
    expect(reversedDto.voided).toBe(true);
    expect(reversedDto.reversed).toBe(true);
    expect(reversedDto.voidedByEntryId).not.toBeNull();
    expect(reversedDto.reversalEntryId).toBe(reversedDto.voidedByEntryId);
    expect(reversedDto.totalDebitUsdCents).toBe(2500);

    const reversalEntry = await db
      .prepare('SELECT source_type, source_id, reverses_entry_id, entry_date FROM journal_entries WHERE id = ?')
      .bind(reversedDto.reversalEntryId as number)
      .first<{ source_type: string; source_id: number; reverses_entry_id: number; entry_date: string }>();
    expect(reversalEntry).toEqual({
      source_type: 'reversal',
      source_id: dto.id,
      reverses_entry_id: dto.id,
      entry_date: todayDate,
    });

    const again = await openingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry/${dto.id}/reverse`, {}),
        { id: String(dto.id) },
      ),
    );
    expect(again.status).toBe(422);
    expect((await errorOf(again)).code).toBe('ENTRY_NOT_REVERSIBLE');

    const list = await readJson<OpeningEntryDto[]>(
      await openingApi.onRequestList(ctx(db, getReq(`${BASE}/api/accounting/opening-entry`))),
    );
    expect(list).toHaveLength(1);
    expect(list[0].active).toBe(false);
    expect(list[0].voided).toBe(true);
    expect(list[0].reversalEntryId).toBe(reversedDto.reversalEntryId);

    // A new active opening entry can be created after the reversal.
    const next = await openingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/opening-entry`, {
          entryDate: todayDate,
          lines: [
            { accountId: cashId, debitUsdCents: 900 },
            { accountId: capitalId, creditUsdCents: 900 },
          ],
        }),
      ),
    );
    expect(next.status).toBe(201);
    const nextDto = await readJson<OpeningEntryDto>(next);
    expect(nextDto.active).toBe(true);
    expect(nextDto.id).not.toBe(dto.id);
  });
});

/* ------------------------------------------------------------------ */
/* Fiscal closing                                                      */
/* ------------------------------------------------------------------ */

describe('fiscal closing API', () => {
  it('previews period nets excluding closing entries, voided/reversed entries and out-of-range dates', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const year = Number(todayDate.slice(0, 4));
    const from = `${year}-01-01`;
    const early = from < todayDate ? from : todayDate;
    const hasLateDay = early < todayDate;
    const prevYear = year - 1;

    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');
    const returnsId = await systemAccountId(db, 'sales_returns');
    const rentId = await systemAccountId(db, 'exp_rent');
    const adjustmentsId = await systemAccountId(db, 'inventory_adjustments');
    const retainedId = await systemAccountId(db, 'retained_earnings');

    // Revenue 10000 - returns 1500 = 8500; expenses 2000 - contra 300 = 1700.
    await createJournalEntry(db, {
      entryDate: early,
      description: 'cash sale',
      lines: [
        { accountId: cashId, debitUsdCents: 10000 },
        { accountId: revenueId, creditUsdCents: 10000 },
      ],
    });
    await createJournalEntry(db, {
      entryDate: early,
      description: 'sales return',
      lines: [
        { accountId: returnsId, debitUsdCents: 1500 },
        { accountId: cashId, creditUsdCents: 1500 },
      ],
    });
    await createJournalEntry(db, {
      entryDate: early,
      description: 'rent',
      lines: [
        { accountId: rentId, debitUsdCents: 2000 },
        { accountId: cashId, creditUsdCents: 2000 },
      ],
    });
    await createJournalEntry(db, {
      entryDate: early,
      description: 'inventory adjustment contra expense',
      lines: [
        { accountId: cashId, debitUsdCents: 300 },
        { accountId: adjustmentsId, creditUsdCents: 300 },
      ],
    });

    // Reversed entry (both original voided and reversal are excluded).
    const reversedSource = await createJournalEntry(db, {
      entryDate: early,
      description: 'reversed revenue',
      lines: [
        { accountId: cashId, debitUsdCents: 9999 },
        { accountId: revenueId, creditUsdCents: 9999 },
      ],
    });
    await reverseEntry(db, reversedSource.id, { date: early });

    // Active closing_entry source is excluded from the preview.
    await createJournalEntry(db, {
      entryDate: early,
      description: 'existing closing entry',
      sourceType: 'closing_entry',
      sourceId: 999999,
      sourceRef: 'CLOSE-OTHER',
      lines: [
        { accountId: revenueId, debitUsdCents: 7000 },
        { accountId: retainedId, creditUsdCents: 7000 },
      ],
    });

    // Extra current-year revenue on today (excluded when `to` is earlier).
    if (hasLateDay) {
      await createJournalEntry(db, {
        entryDate: todayDate,
        description: 'later sale',
        lines: [
          { accountId: cashId, debitUsdCents: 5000 },
          { accountId: revenueId, creditUsdCents: 5000 },
        ],
      });
    }

    // Previous-year entry (only visible in the previous year's preview).
    await createJournalEntry(db, {
      entryDate: `${prevYear}-12-31`,
      description: 'prior year sale',
      lines: [
        { accountId: cashId, debitUsdCents: 4000 },
        { accountId: revenueId, creditUsdCents: 4000 },
      ],
    });

    // Current-year preview as of today.
    const response = await closingApi.onRequestPreview(
      ctx(db, getReq(`${BASE}/api/accounting/closing?year=${year}`)),
    );
    expect(response.status).toBe(200);
    const body = await readJson<ClosingPreviewResponse>(response);
    const expectedRevenue = hasLateDay ? 13500 : 8500;
    expect(body.year).toBe(year);
    expect(body.from).toBe(from);
    expect(body.to).toBe(todayDate);
    expect(body.active).toBeNull();
    expect(body.history).toEqual([]);
    expect(body.preview.totalRevenueUsdCents).toBe(expectedRevenue);
    expect(body.preview.totalExpensesUsdCents).toBe(1700);
    expect(body.preview.netIncomeUsdCents).toBe(expectedRevenue - 1700);
    expect(body.preview.revenue.map((line) => line.code)).toEqual(['4000', '4010']);
    expect(body.preview.expense.map((line) => line.code)).toEqual(['5100', '5180']);
    expect(body.preview.revenue.find((line) => line.code === '4000')).toMatchObject({
      nameAr: 'إيرادات المبيعات',
      nameEn: 'Sales revenue',
      amountUsdCents: hasLateDay ? 15000 : 10000,
    });
    expect(body.preview.revenue.find((line) => line.code === '4010')?.amountUsdCents).toBe(-1500);
    expect(body.preview.expense.find((line) => line.code === '5100')?.amountUsdCents).toBe(2000);
    expect(body.preview.expense.find((line) => line.code === '5180')?.amountUsdCents).toBe(-300);

    // `to` bounds the period within the year.
    if (hasLateDay) {
      const narrowedResponse = await closingApi.onRequestPreview(
        ctx(db, getReq(`${BASE}/api/accounting/closing?year=${year}&to=${early}`)),
      );
      expect(narrowedResponse.status).toBe(200);
      const narrowed = await readJson<ClosingPreviewResponse>(narrowedResponse);
      expect(narrowed.to).toBe(early);
      expect(narrowed.preview.totalRevenueUsdCents).toBe(8500);
      expect(narrowed.preview.totalExpensesUsdCents).toBe(1700);
      expect(narrowed.preview.netIncomeUsdCents).toBe(6800);
    }

    // Prior year: default `to` is capped at the end of that year and only its
    // own entries are included.
    const priorResponse = await closingApi.onRequestPreview(
      ctx(db, getReq(`${BASE}/api/accounting/closing?year=${prevYear}`)),
    );
    expect(priorResponse.status).toBe(200);
    const prior = await readJson<ClosingPreviewResponse>(priorResponse);
    expect(prior.from).toBe(`${prevYear}-01-01`);
    expect(prior.to).toBe(`${prevYear}-12-31`);
    expect(prior.preview.totalRevenueUsdCents).toBe(4000);
    expect(prior.preview.totalExpensesUsdCents).toBe(0);
    expect(prior.preview.netIncomeUsdCents).toBe(4000);

    // Query validation.
    for (const query of ['', '?year=abcd', '?year=20260', `?year=${year + 2}`]) {
      const bad = await closingApi.onRequestPreview(
        ctx(db, getReq(`${BASE}/api/accounting/closing${query}`)),
      );
      expect(bad.status, query).toBe(422);
      expect((await errorOf(bad)).code, query).toBe('VALIDATION_ERROR');
    }
    const badToFormat = await closingApi.onRequestPreview(
      ctx(db, getReq(`${BASE}/api/accounting/closing?year=${year}&to=2026-02-30`)),
    );
    expect(badToFormat.status).toBe(422);
    expect((await errorOf(badToFormat)).code).toBe('INVALID_DATE');

    const outOfYear = await closingApi.onRequestPreview(
      ctx(db, getReq(`${BASE}/api/accounting/closing?year=${year}&to=${year + 1}-01-01`)),
    );
    expect(outOfYear.status).toBe(422);
    expect((await errorOf(outOfYear)).code).toBe('VALIDATION_ERROR');

    if (todayDate < `${year}-12-31`) {
      const futureTo = await closingApi.onRequestPreview(
        ctx(
          db,
          getReq(`${BASE}/api/accounting/closing?year=${year}&to=${addDays(todayDate, 1)}`),
        ),
      );
      expect(futureTo.status).toBe(422);
      expect((await errorOf(futureTo)).code).toBe('INVALID_DATE');
    }
  });

  it('creates a closing entry to retained earnings, is idempotent, guards duplicates, reverses and reopens', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const year = Number(todayDate.slice(0, 4));
    const from = `${year}-01-01`;

    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');
    const otherIncomeId = await systemAccountId(db, 'other_income');
    const rentId = await systemAccountId(db, 'exp_rent');
    const otherExpenseId = await systemAccountId(db, 'exp_other');

    await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'sales',
      lines: [
        { accountId: cashId, debitUsdCents: 10000 },
        { accountId: revenueId, creditUsdCents: 10000 },
      ],
    });
    await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'other income',
      lines: [
        { accountId: cashId, debitUsdCents: 5000 },
        { accountId: otherIncomeId, creditUsdCents: 5000 },
      ],
    });
    await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'rent',
      lines: [
        { accountId: rentId, debitUsdCents: 2000 },
        { accountId: cashId, creditUsdCents: 2000 },
      ],
    });
    await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'other expense',
      lines: [
        { accountId: otherExpenseId, debitUsdCents: 500 },
        { accountId: cashId, creditUsdCents: 500 },
      ],
    });

    const createResponse = await closingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing`, {
          year,
          to: todayDate,
          clientRequestId: 'close-1',
        }),
      ),
    );
    expect(createResponse.status).toBe(201);
    const created = await readJson<ClosingDto>(createResponse);
    expect(created.fiscalYear).toBe(year);
    expect(created.fromDate).toBe(from);
    expect(created.toDate).toBe(todayDate);
    expect(created.netIncomeUsdCents).toBe(12500);
    expect(created.revenueTotalUsdCents).toBe(15000);
    expect(created.expenseTotalUsdCents).toBe(2500);
    expect(created.status).toBe('active');
    expect(created.reversalEntryId).toBeNull();
    expect(created.createdBy).toBe('manager1');
    expect(typeof created.createdAt).toBe('string');
    expect(created.reversedBy).toBeNull();
    expect(created.reversedAt).toBeNull();
    expect(created.entryNo).toMatch(/^JE-\d{8}-\d{6}$/);

    const closingEntry = await db
      .prepare(
        `SELECT entry_date, description, source_type, source_id, source_ref
           FROM journal_entries WHERE id = ?`,
      )
      .bind(created.entryId)
      .first<{
        entry_date: string;
        description: string;
        source_type: string;
        source_id: number;
        source_ref: string;
      }>();
    expect(closingEntry).toEqual({
      entry_date: todayDate,
      description: `قيد إقفال السنة المالية ${year}`,
      source_type: 'closing_entry',
      source_id: year,
      source_ref: `CLOSE-${year}`,
    });

    const lines = await entryLines(db, created.entryId);
    const byKey = new Map(lines.map((line) => [line.system_key, line]));
    expect(byKey.get('sales_revenue')).toMatchObject({ debit_usd_cents: 10000, credit_usd_cents: 0 });
    expect(byKey.get('other_income')).toMatchObject({ debit_usd_cents: 5000, credit_usd_cents: 0 });
    expect(byKey.get('exp_rent')).toMatchObject({ debit_usd_cents: 0, credit_usd_cents: 2000 });
    expect(byKey.get('exp_other')).toMatchObject({ debit_usd_cents: 0, credit_usd_cents: 500 });
    expect(byKey.get('retained_earnings')).toMatchObject({
      debit_usd_cents: 0,
      credit_usd_cents: 12500,
    });
    expect(lines).toHaveLength(5);
    const debitTotal = lines.reduce((sum, line) => sum + line.debit_usd_cents, 0);
    const creditTotal = lines.reduce((sum, line) => sum + line.credit_usd_cents, 0);
    expect(debitTotal).toBe(15000);
    expect(creditTotal).toBe(15000);
    expect(await activeBalance(db, 'retained_earnings')).toBe(-12500); // credit balance

    // Idempotent replay returns the same closing with 200 and creates nothing.
    const replayResponse = await closingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing`, {
          year,
          to: todayDate,
          clientRequestId: 'close-1',
        }),
      ),
    );
    expect(replayResponse.status).toBe(200);
    expect((await readJson<ClosingDto>(replayResponse)).id).toBe(created.id);
    const closingCount = await db
      .prepare('SELECT COUNT(*) AS n FROM fiscal_closings')
      .bind()
      .first<{ n: number }>();
    expect(Number(closingCount?.n ?? 0)).toBe(1);

    // A second active closing for the same year is rejected.
    const duplicate = await closingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing`, { year, to: todayDate }),
      ),
    );
    expect(duplicate.status).toBe(409);
    expect((await errorOf(duplicate)).code).toBe('CLOSING_EXISTS');

    // Preview still excludes the closing entry and shows the active closing.
    const previewResponse = await closingApi.onRequestPreview(
      ctx(db, getReq(`${BASE}/api/accounting/closing?year=${year}`)),
    );
    const preview = await readJson<ClosingPreviewResponse>(previewResponse);
    expect(preview.active?.id).toBe(created.id);
    expect(preview.preview.totalRevenueUsdCents).toBe(15000);
    expect(preview.preview.totalExpensesUsdCents).toBe(2500);
    expect(preview.preview.netIncomeUsdCents).toBe(12500);
    expect(preview.history).toEqual([]);

    // Reverse validation: before closing date and future dates are rejected.
    const beforeClosing = await closingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing/${created.id}/reverse`, {
          entryDate: addDays(todayDate, -1),
        }),
        { id: String(created.id) },
      ),
    );
    expect(beforeClosing.status).toBe(422);
    expect((await errorOf(beforeClosing)).code).toBe('INVALID_DATE');

    const futureReverse = await closingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing/${created.id}/reverse`, {
          entryDate: addDays(todayDate, 1),
        }),
        { id: String(created.id) },
      ),
    );
    expect(futureReverse.status).toBe(422);
    expect((await errorOf(futureReverse)).code).toBe('INVALID_DATE');

    const missing = await closingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing/999999/reverse`, {}),
        { id: '999999' },
      ),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('CLOSING_NOT_FOUND');

    // Reverse with note; original entry voided and reversal entry created.
    const reversedResponse = await closingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing/${created.id}/reverse`, {
          note: 'إعادة فتح السنة',
        }),
        { id: String(created.id) },
      ),
    );
    expect(reversedResponse.status).toBe(200);
    const reversed = await readJson<ClosingDto>(reversedResponse);
    expect(reversed.status).toBe('reversed');
    expect(reversed.reversalEntryId).not.toBeNull();
    expect(reversed.reversedBy).toBe('manager1');
    expect(typeof reversed.reversedAt).toBe('string');

    const originalRow = await db
      .prepare('SELECT voided_by_entry_id FROM journal_entries WHERE id = ?')
      .bind(created.entryId)
      .first<{ voided_by_entry_id: number | null }>();
    expect(originalRow?.voided_by_entry_id).toBe(reversed.reversalEntryId);
    const reversalRow = await db
      .prepare(
        `SELECT entry_date, description, source_type, source_id, reverses_entry_id
           FROM journal_entries WHERE id = ?`,
      )
      .bind(reversed.reversalEntryId as number)
      .first<{
        entry_date: string;
        description: string;
        source_type: string;
        source_id: number;
        reverses_entry_id: number;
      }>();
    expect(reversalRow).toMatchObject({
      entry_date: todayDate,
      source_type: 'reversal',
      source_id: created.entryId,
      reverses_entry_id: created.entryId,
    });
    expect(reversalRow?.description).toContain('إعادة فتح السنة');
    expect(await activeBalance(db, 'retained_earnings')).toBe(0);

    // Reversing again is rejected.
    const again = await closingApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing/${created.id}/reverse`, {}),
        { id: String(created.id) },
      ),
    );
    expect(again.status).toBe(409);
    expect((await errorOf(again)).code).toBe('CLOSING_NOT_ACTIVE');

    // Preview now lists the reversed closing in history and allows a new close.
    const afterReverseResponse = await closingApi.onRequestPreview(
      ctx(db, getReq(`${BASE}/api/accounting/closing?year=${year}`)),
    );
    const afterReverse = await readJson<ClosingPreviewResponse>(afterReverseResponse);
    expect(afterReverse.active).toBeNull();
    expect(afterReverse.history).toHaveLength(1);
    expect(afterReverse.history[0].id).toBe(created.id);
    expect(afterReverse.history[0].status).toBe('reversed');
    expect(afterReverse.preview.netIncomeUsdCents).toBe(12500);

    const secondClosingResponse = await closingApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/closing`, {
          year,
          to: todayDate,
          clientRequestId: 'close-2',
        }),
      ),
    );
    expect(secondClosingResponse.status).toBe(201);
    const secondClosing = await readJson<ClosingDto>(secondClosingResponse);
    expect(secondClosing.id).not.toBe(created.id);
    expect(secondClosing.netIncomeUsdCents).toBe(12500);
    expect(secondClosing.entryId).not.toBe(created.entryId);

    const allClosings = await db
      .prepare('SELECT status FROM fiscal_closings WHERE fiscal_year = ? ORDER BY id ASC')
      .bind(year)
      .all<{ status: string }>();
    expect(allClosings.results.map((row) => row.status)).toEqual(['reversed', 'active']);
  });

  it('rejects nothing-to-close, handles loss closings to retained earnings and validates inputs', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const year = Number(todayDate.slice(0, 4));
    const from = `${year}-01-01`;
    const cashId = await systemAccountId(db, 'cash');
    const rentId = await systemAccountId(db, 'exp_rent');

    // No revenue/expense activity -> NOTHING_TO_CLOSE.
    const nothing = await closingApi.onRequestCreate(
      ctx(db, postReq(`${BASE}/api/accounting/closing`, { year })),
    );
    expect(nothing.status).toBe(422);
    expect((await errorOf(nothing)).code).toBe('NOTHING_TO_CLOSE');

    // Invalid create payloads.
    for (const body of [
      {},
      { year: 'abcd' },
      { year, to: '2026-02-30' },
      { year, to: `${year + 1}-01-01` },
      { year: year + 2 },
    ]) {
      const response = await closingApi.onRequestCreate(
        ctx(db, postReq(`${BASE}/api/accounting/closing`, body)),
      );
      expect(response.status, JSON.stringify(body)).toBe(422);
      const error = await errorOf(response);
      expect(['VALIDATION_ERROR', 'INVALID_DATE'], JSON.stringify(body)).toContain(error.code);
    }

    // Expense-only period -> loss closed with a debit to retained earnings.
    await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'rent only',
      lines: [
        { accountId: rentId, debitUsdCents: 500 },
        { accountId: cashId, creditUsdCents: 500 },
      ],
    });
    const lossResponse = await closingApi.onRequestCreate(
      ctx(db, postReq(`${BASE}/api/accounting/closing`, { year, to: todayDate })),
    );
    expect(lossResponse.status).toBe(201);
    const loss = await readJson<ClosingDto>(lossResponse);
    expect(loss.netIncomeUsdCents).toBe(-500);
    expect(loss.revenueTotalUsdCents).toBe(0);
    expect(loss.expenseTotalUsdCents).toBe(500);
    const lossLines = await entryLines(db, loss.entryId);
    const byKey = new Map(lossLines.map((line) => [line.system_key, line]));
    expect(byKey.get('exp_rent')).toMatchObject({ debit_usd_cents: 0, credit_usd_cents: 500 });
    expect(byKey.get('retained_earnings')).toMatchObject({
      debit_usd_cents: 500,
      credit_usd_cents: 0,
    });
    expect(await activeBalance(db, 'retained_earnings')).toBe(500); // debit balance

    // Net-zero period (revenue equals expenses) still posts a balanced entry
    // without a retained-earnings line.
    const db2 = await freshDb();
    const cash2 = await systemAccountId(db2, 'cash');
    const revenue2 = await systemAccountId(db2, 'sales_revenue');
    const rent2 = await systemAccountId(db2, 'exp_rent');
    await createJournalEntry(db2, {
      entryDate: todayDate,
      description: 'sale',
      lines: [
        { accountId: cash2, debitUsdCents: 1000 },
        { accountId: revenue2, creditUsdCents: 1000 },
      ],
    });
    await createJournalEntry(db2, {
      entryDate: todayDate,
      description: 'rent',
      lines: [
        { accountId: rent2, debitUsdCents: 1000 },
        { accountId: cash2, creditUsdCents: 1000 },
      ],
    });
    const zeroResponse = await closingApi.onRequestCreate(
      ctx(db2, postReq(`${BASE}/api/accounting/closing`, { year, to: todayDate })),
    );
    expect(zeroResponse.status).toBe(201);
    const zero = await readJson<ClosingDto>(zeroResponse);
    expect(zero.netIncomeUsdCents).toBe(0);
    expect(zero.revenueTotalUsdCents).toBe(1000);
    expect(zero.expenseTotalUsdCents).toBe(1000);
    const zeroLines = await entryLines(db2, zero.entryId);
    expect(zeroLines).toHaveLength(2);
    expect(zeroLines.find((line) => line.system_key === 'sales_revenue')).toMatchObject({
      debit_usd_cents: 1000,
      credit_usd_cents: 0,
    });
    expect(zeroLines.find((line) => line.system_key === 'exp_rent')).toMatchObject({
      debit_usd_cents: 0,
      credit_usd_cents: 1000,
    });
    expect(zeroLines.find((line) => line.system_key === 'retained_earnings')).toBeUndefined();
    expect(from).toBe(`${year}-01-01`);
  });
});

// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as budgetsApi from '../../server/api/budgets';
import * as journalApi from '../../server/api/accountingJournal';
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

function patchReq(url: string, body: unknown): Request {
  return jsonRequest(url, 'PATCH', body);
}

function deleteReq(url: string): Request {
  return new Request(url, { method: 'DELETE' });
}

async function today(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

async function accountIdByCode(db: DatabaseHandle, code: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE code = ?')
    .bind(code)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing account ${code}`);
  return Number(row.id);
}

interface BudgetLineDto {
  id: number;
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  type: 'revenue' | 'expense';
  amountUsdCents: number;
  actualUsdCents: number;
  varianceUsdCents: number;
  utilizationBp: number | null;
}

interface BudgetDto {
  id: number;
  fiscalYear: number;
  name: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lines: BudgetLineDto[];
  totalBudgetUsdCents: number;
  totalActualUsdCents: number;
}

async function createBudget(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ response: Response; dto: BudgetDto | null }> {
  const response = await budgetsApi.onRequestPost(
    ctx(db, postReq(`${BASE}/api/accounting/budgets`, body)),
  );
  if (response.status === 201) {
    return { response, dto: await readJson<BudgetDto>(response) };
  }
  return { response, dto: null };
}

async function createManualEntry(
  db: DatabaseHandle,
  entryDate: string,
  description: string,
  lines: Array<Record<string, unknown>>,
): Promise<Response> {
  return journalApi.onRequestPost(
    ctx(
      db,
      postReq(`${BASE}/api/accounting/journal`, {
        entryDate,
        description,
        lines,
      }),
    ),
  );
}

/* ------------------------------------------------------------------ */
/* CRUD + validation                                                   */
/* ------------------------------------------------------------------ */

describe('budgets CRUD', () => {
  it('creates, lists, updates and deletes budgets with validation guards', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const currentYear = Number(todayDate.slice(0, 4));
    const pastYear = currentYear - 1;

    const cashId = await accountIdByCode(db, '1000');
    const revenueId = await accountIdByCode(db, '4000');
    const rentId = await accountIdByCode(db, '5100');
    const groupRevenueId = await accountIdByCode(db, '4');
    const inactiveExpenseId = await insertRow(db, 'accounts', {
      code: '5991',
      name_ar: 'مصروف متوقف',
      name_en: 'Inactive expense',
      type: 'expense',
      active: 0,
      is_group: 0,
    });

    // Empty list for a year with no budgets.
    const emptyResponse = await budgetsApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/budgets?year=${pastYear}`)),
    );
    expect(emptyResponse.status).toBe(200);
    expect(await readJson<BudgetDto[]>(emptyResponse)).toEqual([]);

    // Create valid budget.
    const created = await createBudget(db, {
      year: pastYear,
      name: ' الخطة السنوية ',
      note: ' ملاحظة ',
      lines: [
        { accountId: rentId, amountUsdCents: 10000 },
        { accountId: revenueId, amountUsdCents: 20000 },
      ],
    });
    expect(created.response.status).toBe(201);
    const dto = created.dto as BudgetDto;
    expect(dto.fiscalYear).toBe(pastYear);
    expect(dto.name).toBe('الخطة السنوية');
    expect(dto.note).toBe('ملاحظة');
    expect(dto.createdBy).toBe('manager1');
    expect(typeof dto.createdAt).toBe('string');
    expect(typeof dto.updatedAt).toBe('string');
    expect(dto.totalBudgetUsdCents).toBe(30000);
    expect(dto.totalActualUsdCents).toBe(0);
    // Lines are ordered by account code (4000 then 5100).
    expect(dto.lines.map((line) => line.code)).toEqual(['4000', '5100']);
    const revenueLine = dto.lines[0];
    expect(revenueLine).toMatchObject({
      accountId: revenueId,
      code: '4000',
      nameAr: 'إيرادات المبيعات',
      nameEn: 'Sales revenue',
      type: 'revenue',
      amountUsdCents: 20000,
      actualUsdCents: 0,
      varianceUsdCents: -20000,
      utilizationBp: 0,
    });
    expect(typeof revenueLine.id).toBe('number');
    expect(dto.lines[1]).toMatchObject({
      accountId: rentId,
      type: 'expense',
      amountUsdCents: 10000,
      actualUsdCents: 0,
      varianceUsdCents: -10000,
      utilizationBp: 0,
    });

    // Duplicate (year, name) → 409 BUDGET_EXISTS.
    const duplicate = await createBudget(db, {
      year: pastYear,
      name: 'الخطة السنوية',
      lines: [],
    });
    expect(duplicate.response.status).toBe(409);
    expect((await errorOf(duplicate.response)).code).toBe('BUDGET_EXISTS');

    // Same name in another year is allowed.
    const otherYear = await createBudget(db, {
      year: currentYear,
      name: 'الخطة السنوية',
      lines: [],
    });
    expect(otherYear.response.status).toBe(201);
    expect(otherYear.dto?.fiscalYear).toBe(currentYear);
    expect(otherYear.dto?.lines).toEqual([]);

    // Invalid payloads.
    const invalidCases: Array<Record<string, unknown>> = [
      { name: 'بلا سنة', lines: [] },
      { year: 1899, name: 'سنة قديمة', lines: [] },
      { year: 10000, name: 'سنة كبيرة', lines: [] },
      { year: 'abc', name: 'سنة نصية', lines: [] },
      { year: pastYear + 0.5, name: 'سنة عشرية', lines: [] },
      { year: pastYear, name: '', lines: [] },
      { year: pastYear, name: 'x'.repeat(121), lines: [] },
      { year: pastYear, name: 'ملاحظة رقمية', note: 42, lines: [] },
      { year: pastYear, name: 'ملاحظة طويلة', note: 'x'.repeat(1001), lines: [] },
      { year: pastYear, name: 'بلا سطور' },
      { year: pastYear, name: 'سطور غير صالحة', lines: 'nope' },
      { year: pastYear, name: 'سطر غير كائن', lines: ['nope'] },
      { year: pastYear, name: 'حساب صفري', lines: [{ accountId: 0, amountUsdCents: 100 }] },
      {
        year: pastYear,
        name: 'حساب نصي',
        lines: [{ accountId: '4000', amountUsdCents: 100 }],
      },
      {
        year: pastYear,
        name: 'مبلغ سالب',
        lines: [{ accountId: revenueId, amountUsdCents: -1 }],
      },
      {
        year: pastYear,
        name: 'مبلغ عشري',
        lines: [{ accountId: revenueId, amountUsdCents: 12.5 }],
      },
      {
        year: pastYear,
        name: 'مبلغ نصي',
        lines: [{ accountId: revenueId, amountUsdCents: '100' }],
      },
      {
        year: pastYear,
        name: 'حساب مكرر',
        lines: [
          { accountId: revenueId, amountUsdCents: 100 },
          { accountId: revenueId, amountUsdCents: 200 },
        ],
      },
      {
        year: pastYear,
        name: 'حساب غير موجود',
        lines: [{ accountId: 999999, amountUsdCents: 100 }],
      },
      {
        year: pastYear,
        name: 'حساب تجميعي',
        lines: [{ accountId: groupRevenueId, amountUsdCents: 100 }],
      },
      {
        year: pastYear,
        name: 'حساب غير نشط',
        lines: [{ accountId: inactiveExpenseId, amountUsdCents: 100 }],
      },
      {
        year: pastYear,
        name: 'حساب أصول',
        lines: [{ accountId: cashId, amountUsdCents: 100 }],
      },
    ];
    for (const payload of invalidCases) {
      const response = await budgetsApi.onRequestPost(
        ctx(db, postReq(`${BASE}/api/accounting/budgets`, payload)),
      );
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }

    // Only the two valid budgets exist.
    const countRow = await db
      .prepare('SELECT COUNT(*) AS n FROM budgets')
      .bind()
      .first<{ n: number }>();
    expect(Number(countRow?.n ?? 0)).toBe(2);

    // GET list filters by year and defaults to the current store year.
    const pastListResponse = await budgetsApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/budgets?year=${pastYear}`)),
    );
    expect(pastListResponse.status).toBe(200);
    const pastList = await readJson<BudgetDto[]>(pastListResponse);
    expect(pastList.map((b) => b.id)).toEqual([dto.id]);

    const defaultListResponse = await budgetsApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/budgets`)),
    );
    expect(defaultListResponse.status).toBe(200);
    const defaultList = await readJson<BudgetDto[]>(defaultListResponse);
    expect(defaultList.map((b) => b.id)).toEqual([otherYear.dto?.id]);

    for (const query of ['year=abc', 'year=1899', 'year=10000', 'asOf=2026-02-30', 'asOf=nope']) {
      const bad = await budgetsApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/budgets?${query}`)),
      );
      expect(bad.status).toBe(422);
      expect((await errorOf(bad)).code).toBe('VALIDATION_ERROR');
    }

    // PATCH: rename + note + replace lines (including a zero amount line).
    const patchedResponse = await budgetsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/budgets/${dto.id}`, {
          name: 'الخطة المعدلة',
          note: 'ملاحظة جديدة',
          lines: [{ accountId: rentId, amountUsdCents: 0 }],
        }),
        { id: String(dto.id) },
      ),
    );
    expect(patchedResponse.status).toBe(200);
    const patched = await readJson<BudgetDto>(patchedResponse);
    expect(patched.name).toBe('الخطة المعدلة');
    expect(patched.note).toBe('ملاحظة جديدة');
    expect(patched.fiscalYear).toBe(pastYear);
    expect(patched.lines).toHaveLength(1);
    expect(patched.lines[0]).toMatchObject({
      accountId: rentId,
      amountUsdCents: 0,
      actualUsdCents: 0,
      varianceUsdCents: 0,
      utilizationBp: null,
    });
    expect(patched.totalBudgetUsdCents).toBe(0);
    const oldLineCount = await db
      .prepare('SELECT COUNT(*) AS n FROM budget_lines WHERE budget_id = ?')
      .bind(dto.id)
      .first<{ n: number }>();
    expect(Number(oldLineCount?.n ?? 0)).toBe(1);

    // PATCH partial: only note cleared to null.
    const clearNoteResponse = await budgetsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/budgets/${dto.id}`, { note: null }),
        { id: String(dto.id) },
      ),
    );
    expect(clearNoteResponse.status).toBe(200);
    const cleared = await readJson<BudgetDto>(clearNoteResponse);
    expect(cleared.note).toBeNull();
    expect(cleared.name).toBe('الخطة المعدلة');
    expect(cleared.lines).toHaveLength(1);

    // PATCH to a name already used in the same year → 409 BUDGET_EXISTS.
    const second = await createBudget(db, {
      year: pastYear,
      name: 'خطة بديلة',
      lines: [{ accountId: revenueId, amountUsdCents: 500 }],
    });
    expect(second.response.status).toBe(201);
    const secondId = (second.dto as BudgetDto).id;

    const conflictPatch = await budgetsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/budgets/${dto.id}`, { name: 'خطة بديلة' }),
        { id: String(dto.id) },
      ),
    );
    expect(conflictPatch.status).toBe(409);
    expect((await errorOf(conflictPatch)).code).toBe('BUDGET_EXISTS');

    // Re-sending its own name is allowed.
    const sameNamePatch = await budgetsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/budgets/${dto.id}`, { name: 'الخطة المعدلة' }),
        { id: String(dto.id) },
      ),
    );
    expect(sameNamePatch.status).toBe(200);

    // Invalid PATCH payloads.
    const invalidPatches: Array<Record<string, unknown>> = [
      { name: '' },
      { name: 'x'.repeat(121) },
      { note: 12 },
      { note: 'x'.repeat(1001) },
      { lines: 'nope' },
      { lines: [{ accountId: cashId, amountUsdCents: 100 }] },
      { lines: [{ accountId: revenueId, amountUsdCents: -5 }] },
      { lines: [{ accountId: groupRevenueId, amountUsdCents: 100 }] },
    ];
    for (const payload of invalidPatches) {
      const response = await budgetsApi.onRequestPatch(
        ctx(
          db,
          patchReq(`${BASE}/api/accounting/budgets/${dto.id}`, payload),
          { id: String(dto.id) },
        ),
      );
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }
    // Failed PATCH payloads did not touch the stored lines.
    const unchangedLines = await db
      .prepare('SELECT COUNT(*) AS n FROM budget_lines WHERE budget_id = ?')
      .bind(dto.id)
      .first<{ n: number }>();
    expect(Number(unchangedLines?.n ?? 0)).toBe(1);

    // Missing ids.
    const missingPatch = await budgetsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/budgets/999999`, { name: 'غير موجود' }),
        { id: '999999' },
      ),
    );
    expect(missingPatch.status).toBe(404);
    expect((await errorOf(missingPatch)).code).toBe('BUDGET_NOT_FOUND');

    const missingDelete = await budgetsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/budgets/999999`), { id: '999999' }),
    );
    expect(missingDelete.status).toBe(404);
    expect((await errorOf(missingDelete)).code).toBe('BUDGET_NOT_FOUND');

    // DELETE removes the budget and its lines.
    const deleteResponse = await budgetsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/budgets/${secondId}`), {
        id: String(secondId),
      }),
    );
    expect(deleteResponse.status).toBe(200);
    expect(await readJson<{ deleted: number }>(deleteResponse)).toEqual({ deleted: secondId });
    const remainingLines = await db
      .prepare('SELECT COUNT(*) AS n FROM budget_lines WHERE budget_id = ?')
      .bind(secondId)
      .first<{ n: number }>();
    expect(Number(remainingLines?.n ?? 0)).toBe(0);

    const deleteAgain = await budgetsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/budgets/${secondId}`), {
        id: String(secondId),
      }),
    );
    expect(deleteAgain.status).toBe(404);
    expect((await errorOf(deleteAgain)).code).toBe('BUDGET_NOT_FOUND');

    const finalList = await readJson<BudgetDto[]>(
      await budgetsApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/budgets?year=${pastYear}`)),
      ),
    );
    expect(finalList.map((b) => b.id)).toEqual([dto.id]);
  });
});

/* ------------------------------------------------------------------ */
/* Actuals, signs, closing exclusion, asOf, past/future years          */
/* ------------------------------------------------------------------ */

describe('budget actuals', () => {
  it('computes actuals from active non-closing P&L lines with net signs and date scoping', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const currentYear = Number(todayDate.slice(0, 4));
    const pastYear = currentYear - 1;
    const futureYear = currentYear + 1;

    const cashId = await accountIdByCode(db, '1000');
    const revenueId = await accountIdByCode(db, '4000');
    const returnsId = await accountIdByCode(db, '4010');
    const rentId = await accountIdByCode(db, '5100');

    // Past year: revenue 12000, expense 5000 + 7000 = 12000, returns 2000 (net -2000).
    expect(
      (
        await createManualEntry(db, `${pastYear}-03-15`, 'إيراد السنة الماضية', [
          { accountId: cashId, debitUsdCents: 12000 },
          { accountId: revenueId, creditUsdCents: 12000 },
        ])
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, `${pastYear}-03-15`, 'إيجار مارس', [
          { accountId: rentId, debitUsdCents: 5000 },
          { accountId: cashId, creditUsdCents: 5000 },
        ])
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, `${pastYear}-03-15`, 'مرتجع مبيعات', [
          { accountId: returnsId, debitUsdCents: 2000 },
          { accountId: cashId, creditUsdCents: 2000 },
        ])
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, `${pastYear}-12-31`, 'إيجار ديسمبر', [
          { accountId: rentId, debitUsdCents: 7000 },
          { accountId: cashId, creditUsdCents: 7000 },
        ])
      ).status,
    ).toBe(201);

    // Reversed entry in the past year: original + reversal must not affect actuals.
    const reversedResponse = await createManualEntry(db, `${pastYear}-06-01`, 'قيد معكوس', [
      { accountId: cashId, debitUsdCents: 4000 },
      { accountId: revenueId, creditUsdCents: 4000 },
    ]);
    expect(reversedResponse.status).toBe(201);
    const reversedEntry = await readJson<{ id: number }>(reversedResponse);
    const reverseResponse = await journalApi.onRequestPost(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/journal/${reversedEntry.id}/reverse`, {
          entryDate: `${pastYear}-06-02`,
        }),
      ),
    );
    expect(reverseResponse.status).toBe(201);

    // Closing entry in the past year: excluded by source_type.
    const closingEntryId = await insertRow(db, 'journal_entries', {
      entry_no: `JE-CLOSE-${pastYear}`,
      entry_date: `${pastYear}-12-31`,
      description: 'قيد إقفال',
      source_type: 'closing_entry',
      source_id: pastYear,
    });
    await insertRow(db, 'journal_lines', {
      entry_id: closingEntryId,
      account_id: revenueId,
      debit_usd_cents: 0,
      credit_usd_cents: 50000,
    });
    await insertRow(db, 'journal_lines', {
      entry_id: closingEntryId,
      account_id: cashId,
      debit_usd_cents: 50000,
      credit_usd_cents: 0,
    });

    // Current year entries: Jan 1 (9999 + 3000) and today (2000).
    expect(
      (
        await createManualEntry(db, `${currentYear}-01-01`, 'إيراد بداية السنة', [
          { accountId: cashId, debitUsdCents: 9999 },
          { accountId: revenueId, creditUsdCents: 9999 },
        ])
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, `${currentYear}-01-01`, 'إيراد إضافي', [
          { accountId: cashId, debitUsdCents: 3000 },
          { accountId: revenueId, creditUsdCents: 3000 },
        ])
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, todayDate, 'إيراد اليوم', [
          { accountId: cashId, debitUsdCents: 2000 },
          { accountId: revenueId, creditUsdCents: 2000 },
        ])
      ).status,
    ).toBe(201);

    // Past-year budget.
    const pastBudget = await createBudget(db, {
      year: pastYear,
      name: 'موازنة السنة الماضية',
      lines: [
        { accountId: revenueId, amountUsdCents: 20000 },
        { accountId: returnsId, amountUsdCents: 1000 },
        { accountId: rentId, amountUsdCents: 10000 },
      ],
    });
    expect(pastBudget.response.status).toBe(201);

    const getResponse = await budgetsApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/budgets?year=${pastYear}`)),
    );
    expect(getResponse.status).toBe(200);
    const list = await readJson<BudgetDto[]>(getResponse);
    expect(list).toHaveLength(1);
    const budget = list[0];
    expect(budget.lines.map((line) => line.code)).toEqual(['4000', '4010', '5100']);

    const [revLine, returnsLine, rentLine] = budget.lines;

    // Revenue: net credit − debit (closing and reversed entries excluded).
    expect(revLine).toMatchObject({
      accountId: revenueId,
      type: 'revenue',
      amountUsdCents: 20000,
      actualUsdCents: 12000,
      varianceUsdCents: -8000,
      utilizationBp: 6000,
    });
    // Revenue contra account: debit 2000 → actual -2000.
    expect(returnsLine).toMatchObject({
      accountId: returnsId,
      type: 'revenue',
      amountUsdCents: 1000,
      actualUsdCents: -2000,
      varianceUsdCents: -3000,
      utilizationBp: -20000,
    });
    // Expense: net debit − credit.
    expect(rentLine).toMatchObject({
      accountId: rentId,
      type: 'expense',
      amountUsdCents: 10000,
      actualUsdCents: 12000,
      varianceUsdCents: 2000,
      utilizationBp: 12000,
    });
    expect(budget.totalBudgetUsdCents).toBe(31000);
    expect(budget.totalActualUsdCents).toBe(22000);

    // asOf in the middle of the past year excludes the Dec 31 rent entry.
    const midYearResponse = await budgetsApi.onRequestGet(
      ctx(
        db,
        getReq(`${BASE}/api/accounting/budgets?year=${pastYear}&asOf=${pastYear}-06-30`),
      ),
    );
    expect(midYearResponse.status).toBe(200);
    const midYear = (await readJson<BudgetDto[]>(midYearResponse))[0];
    expect(midYear.lines.map((line) => line.actualUsdCents)).toEqual([12000, -2000, 5000]);
    expect(midYear.lines[2].varianceUsdCents).toBe(-5000);
    expect(midYear.lines[2].utilizationBp).toBe(5000);
    expect(midYear.totalActualUsdCents).toBe(15000);

    // asOf after year end clamps to Dec 31 of that year.
    const afterYearResponse = await budgetsApi.onRequestGet(
      ctx(
        db,
        getReq(`${BASE}/api/accounting/budgets?year=${pastYear}&asOf=${currentYear}-12-31`),
      ),
    );
    const afterYear = (await readJson<BudgetDto[]>(afterYearResponse))[0];
    expect(afterYear.lines.map((line) => line.actualUsdCents)).toEqual([12000, -2000, 12000]);

    // Current-year budget: full range includes Jan 1 + today entries.
    const currentBudget = await createBudget(db, {
      year: currentYear,
      name: 'موازنة السنة الحالية',
      lines: [{ accountId: revenueId, amountUsdCents: 15000 }],
    });
    expect(currentBudget.response.status).toBe(201);

    const currentList = await readJson<BudgetDto[]>(
      await budgetsApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/budgets?year=${currentYear}`)),
      ),
    );
    expect(currentList).toHaveLength(1);
    const currentLine = currentList[0].lines[0];
    expect(currentLine.actualUsdCents).toBe(14999);
    expect(currentLine.varianceUsdCents).toBe(-1);
    expect(currentLine.utilizationBp).toBe(Math.round((14999 / 15000) * 10000));
    expect(currentList[0].totalActualUsdCents).toBe(14999);

    // Current-year asOf = Jan 1 includes only Jan 1 entries (unless today is Jan 1).
    const jan1Response = await budgetsApi.onRequestGet(
      ctx(
        db,
        getReq(
          `${BASE}/api/accounting/budgets?year=${currentYear}&asOf=${currentYear}-01-01`,
        ),
      ),
    );
    const jan1 = (await readJson<BudgetDto[]>(jan1Response))[0];
    const expectedJan1 = todayDate === `${currentYear}-01-01` ? 14999 : 12999;
    expect(jan1.lines[0].actualUsdCents).toBe(expectedJan1);

    // Future-year budget has zero actuals (period has not started).
    const futureBudget = await createBudget(db, {
      year: futureYear,
      name: 'موازنة السنة القادمة',
      lines: [{ accountId: revenueId, amountUsdCents: 5000 }],
    });
    expect(futureBudget.response.status).toBe(201);
    const futureList = await readJson<BudgetDto[]>(
      await budgetsApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/budgets?year=${futureYear}`)),
      ),
    );
    expect(futureList[0].lines[0]).toMatchObject({
      amountUsdCents: 5000,
      actualUsdCents: 0,
      varianceUsdCents: -5000,
      utilizationBp: 0,
    });
    expect(futureList[0].totalActualUsdCents).toBe(0);
  });
});

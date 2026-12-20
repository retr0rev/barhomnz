// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as payrollApi from '../../server/api/accountingPayroll';
import * as vouchersApi from '../../server/api/accountingVouchers';
import * as shiftsApi from '../../server/api/shifts';
import { computeShiftTotals } from '../../server/api/_lib/shiftMath';
import { todayStoreDate } from '../../server/accounting/posting';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = {
  email: 'actor@example.com',
  username: 'tester',
  source: 'password' as const,
  role: 'owner',
};

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

async function freshDb(): Promise<DatabaseHandle> {
  const handle = await createMigratedDb();
  open.push(handle);
  return handle.db;
}

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

interface ApiResult<T = any> {
  status: number;
  body: T;
}

async function call(
  db: DatabaseHandle,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: unknown,
): Promise<ApiResult> {
  const init: RequestInit =
    payload === undefined
      ? { method }
      : {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        };
  const request = new Request(`http://local${path}`, init);
  const context = ctx(db, request);
  const response = await (method === 'GET'
    ? payrollApi.onRequestGet(context)
    : method === 'POST'
      ? payrollApi.onRequestPost(context)
      : method === 'PATCH'
        ? payrollApi.onRequestPatch(context)
        : payrollApi.onRequestDelete(context));
  const body = (await response.json()) as any;
  return { status: response.status, body };
}

function errorOf(result: ApiResult): { code: string; message: string; details?: any } {
  return result.body?.error ?? { code: '', message: '' };
}

function employeePayload(overrides: Record<string, unknown> = {}) {
  return {
    code: 'E-001',
    name: 'أحمد',
    position: 'Cashier',
    phone: '0999000000',
    hireDate: '2024-01-15',
    baseSalaryUsdCents: 50000,
    allowancesUsdCents: 5000,
    deductionsUsdCents: 2000,
    active: true,
    notes: 'main',
    ...overrides,
  };
}

async function createEmployee(
  db: DatabaseHandle,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const result = await call(db, 'POST', '/api/accounting/employees', employeePayload(overrides));
  expect(result.status).toBe(201);
  return result.body;
}

async function createRun(
  db: DatabaseHandle,
  payload: Record<string, unknown> = {},
): Promise<ApiResult> {
  const today = await todayStoreDate(db);
  return call(db, 'POST', '/api/accounting/payroll', {
    period: '2026-12',
    payDate: today,
    ...payload,
  });
}

async function openShift(
  db: DatabaseHandle,
  floats: { USD: number; TL: number; SYP: number } = { USD: 100000, TL: 0, SYP: 0 },
): Promise<any> {
  const res = await shiftsApi.onRequest(
    ctx(db, jsonRequest('http://127.0.0.1/api/shifts/open', 'POST', { floats })),
  );
  expect(res.status).toBe(201);
  return res.json();
}

async function closeShift(db: DatabaseHandle, shiftId: number): Promise<void> {
  const res = await shiftsApi.onRequest(
    ctx(
      db,
      jsonRequest(`http://127.0.0.1/api/shifts/${shiftId}/close`, 'POST', {
        countedCash: { USD: 0, TL: 0, SYP: 0 },
        countedShamCash: { USD: 0, TL: 0, SYP: 0 },
      }),
      { id: String(shiftId) },
    ),
  );
  expect(res.status).toBe(200);
}

async function systemAccountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return Number(row.id);
}

interface EntryRow {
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

interface LineRow {
  id: number;
  entry_id: number;
  account_id: number;
  debit_usd_cents: number;
  credit_usd_cents: number;
  memo: string | null;
}

async function getEntry(db: DatabaseHandle, id: number): Promise<EntryRow> {
  const row = await db
    .prepare('SELECT * FROM journal_entries WHERE id = ?')
    .bind(id)
    .first<EntryRow>();
  if (!row) throw new Error(`entry ${id} not found`);
  return row;
}

async function entriesForSource(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
): Promise<EntryRow[]> {
  const { results } = await db
    .prepare(
      'SELECT * FROM journal_entries WHERE source_type = ? AND source_id = ? ORDER BY id ASC',
    )
    .bind(sourceType, sourceId)
    .all<EntryRow>();
  return results;
}

async function linesForEntry(db: DatabaseHandle, entryId: number): Promise<LineRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY id ASC')
    .bind(entryId)
    .all<LineRow>();
  return results;
}

/* ------------------------------------------------------------------ */
/*  Employees                                                          */
/* ------------------------------------------------------------------ */

describe('employees API', () => {
  it('creates, lists, filters and updates employees with validation', async () => {
    const db = await freshDb();

    const initial = await call(db, 'GET', '/api/accounting/employees');
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual([]);

    // Validation failures.
    const missingName = await call(db, 'POST', '/api/accounting/employees', {
      ...employeePayload(),
      name: '   ',
    });
    expect(missingName.status).toBe(422);
    expect(errorOf(missingName).code).toBe('VALIDATION_ERROR');
    expect(errorOf(missingName).details.field).toBe('name');

    const longName = await call(db, 'POST', '/api/accounting/employees', employeePayload({ name: 'x'.repeat(161) }));
    expect(longName.status).toBe(422);
    expect(errorOf(longName).details.field).toBe('name');

    const negativeSalary = await call(
      db,
      'POST',
      '/api/accounting/employees',
      employeePayload({ baseSalaryUsdCents: -1 }),
    );
    expect(negativeSalary.status).toBe(422);
    expect(errorOf(negativeSalary).details.field).toBe('baseSalaryUsdCents');

    const fractionalAllowance = await call(
      db,
      'POST',
      '/api/accounting/employees',
      employeePayload({ allowancesUsdCents: 1.5 }),
    );
    expect(fractionalAllowance.status).toBe(422);
    expect(errorOf(fractionalAllowance).details.field).toBe('allowancesUsdCents');

    const stringSalary = await call(
      db,
      'POST',
      '/api/accounting/employees',
      employeePayload({ baseSalaryUsdCents: '50000' }),
    );
    expect(stringSalary.status).toBe(422);
    expect(errorOf(stringSalary).details.field).toBe('baseSalaryUsdCents');

    const deductionsTooHigh = await call(
      db,
      'POST',
      '/api/accounting/employees',
      employeePayload({ baseSalaryUsdCents: 50000, allowancesUsdCents: 5000, deductionsUsdCents: 60000 }),
    );
    expect(deductionsTooHigh.status).toBe(422);
    expect(errorOf(deductionsTooHigh).code).toBe('VALIDATION_ERROR');
    expect(errorOf(deductionsTooHigh).details.field).toBe('deductions');

    const badHireDate = await call(
      db,
      'POST',
      '/api/accounting/employees',
      employeePayload({ hireDate: '2025-02-30' }),
    );
    expect(badHireDate.status).toBe(422);
    expect(errorOf(badHireDate).details.field).toBe('hireDate');

    const longCode = await call(
      db,
      'POST',
      '/api/accounting/employees',
      employeePayload({ code: 'x'.repeat(41) }),
    );
    expect(longCode.status).toBe(422);
    expect(errorOf(longCode).details.field).toBe('code');

    // Valid creates.
    const emp1 = await createEmployee(db, { code: 'E-001', name: 'Ali Hassan' });
    expect(emp1).toMatchObject({
      code: 'E-001',
      name: 'Ali Hassan',
      position: 'Cashier',
      phone: '0999000000',
      hireDate: '2024-01-15',
      baseSalaryUsdCents: 50000,
      allowancesUsdCents: 5000,
      deductionsUsdCents: 2000,
      active: true,
      notes: 'main',
    });
    expect(typeof emp1.id).toBe('number');
    expect(typeof emp1.createdAt).toBe('string');
    expect(typeof emp1.updatedAt).toBe('string');

    const emp2 = await createEmployee(db, {
      code: 'E-002',
      name: 'Bara Saleh',
      position: 'Accountant',
      hireDate: null,
      baseSalaryUsdCents: 30000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 0,
    });
    expect(emp2.hireDate).toBeNull();

    const emp3 = await createEmployee(db, {
      code: 'E-003',
      name: 'Omar Archived',
      active: false,
    });
    expect(emp3.active).toBe(false);

    // List: active only by default, everything with includeInactive=1.
    const activeList = await call(db, 'GET', '/api/accounting/employees');
    expect(activeList.status).toBe(200);
    expect(activeList.body.map((e: any) => e.id)).toEqual([emp1.id, emp2.id]);

    const allList = await call(db, 'GET', '/api/accounting/employees?includeInactive=1');
    expect(allList.status).toBe(200);
    expect(allList.body).toHaveLength(3);
    expect(allList.body.map((e: any) => e.id).sort((a: number, b: number) => a - b)).toEqual(
      [emp1.id, emp2.id, emp3.id].sort((a, b) => a - b),
    );

    // Partial update + validation of the resulting gross.
    const updated = await call(db, 'PATCH', `/api/accounting/employees/${emp2.id}`, {
      name: 'Bara Updated',
      baseSalaryUsdCents: 70000,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.name).toBe('Bara Updated');
    expect(updated.body.baseSalaryUsdCents).toBe(70000);
    expect(updated.body.allowancesUsdCents).toBe(0);

    const patchDeductionTooHigh = await call(
      db,
      'PATCH',
      `/api/accounting/employees/${emp2.id}`,
      { deductionsUsdCents: 80000 },
    );
    expect(patchDeductionTooHigh.status).toBe(422);
    expect(errorOf(patchDeductionTooHigh).code).toBe('VALIDATION_ERROR');
    expect(errorOf(patchDeductionTooHigh).details.field).toBe('deductions');

    const patchBadDate = await call(
      db,
      'PATCH',
      `/api/accounting/employees/${emp2.id}`,
      { hireDate: '2025-13-01' },
    );
    expect(patchBadDate.status).toBe(422);
    expect(errorOf(patchBadDate).details.field).toBe('hireDate');

    const patchMissing = await call(db, 'PATCH', '/api/accounting/employees/99999', {
      name: 'Ghost',
    });
    expect(patchMissing.status).toBe(404);
    expect(errorOf(patchMissing).code).toBe('EMPLOYEE_NOT_FOUND');

    // Archive via active=false, then reactivate.
    const archived = await call(db, 'PATCH', `/api/accounting/employees/${emp2.id}`, {
      active: false,
    });
    expect(archived.status).toBe(200);
    expect(archived.body.active).toBe(false);
    const afterArchive = await call(db, 'GET', '/api/accounting/employees');
    expect(afterArchive.body.map((e: any) => e.id)).toEqual([emp1.id]);

    // Deleting an unused employee removes it; missing id is 404.
    const deleted = await call(db, 'DELETE', `/api/accounting/employees/${emp3.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: emp3.id });

    const deleteMissing = await call(db, 'DELETE', '/api/accounting/employees/99999');
    expect(deleteMissing.status).toBe(404);
    expect(errorOf(deleteMissing).code).toBe('EMPLOYEE_NOT_FOUND');
  });

  it('blocks deleting an employee referenced by payroll items and allows archiving instead', async () => {
    const db = await freshDb();
    const employee = await createEmployee(db, { name: 'Used Employee' });

    const created = await createRun(db);
    expect(created.status).toBe(201);
    const run = created.body;

    const blocked = await call(db, 'DELETE', `/api/accounting/employees/${employee.id}`);
    expect(blocked.status).toBe(409);
    expect(errorOf(blocked).code).toBe('EMPLOYEE_IN_USE');

    // Still present and can be archived.
    const archived = await call(db, 'PATCH', `/api/accounting/employees/${employee.id}`, {
      active: false,
    });
    expect(archived.status).toBe(200);
    expect(archived.body.active).toBe(false);
    const stillThere = await call(db, 'GET', '/api/accounting/employees?includeInactive=1');
    expect(stillThere.body.map((e: any) => e.id)).toContain(employee.id);

    // Removing the draft run frees the employee for hard delete.
    const removedRun = await call(db, 'DELETE', `/api/accounting/payroll/${run.id}`);
    expect(removedRun.status).toBe(200);
    expect(removedRun.body).toEqual({ deleted: run.id });

    const deleted = await call(db, 'DELETE', `/api/accounting/employees/${employee.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: employee.id });
  });
});

/* ------------------------------------------------------------------ */
/*  Payroll draft runs                                                 */
/* ------------------------------------------------------------------ */

describe('payroll runs API — drafts', () => {
  it('snapshots active employees, rejects duplicate periods and replays idempotently', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);

    const ali = await createEmployee(db, {
      code: 'E-001',
      name: 'Ali Hassan',
      baseSalaryUsdCents: 50000,
      allowancesUsdCents: 5000,
      deductionsUsdCents: 2000,
    });
    const bara = await createEmployee(db, {
      code: 'E-002',
      name: 'Bara Saleh',
      baseSalaryUsdCents: 30000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 1000,
    });
    await createEmployee(db, {
      code: 'E-003',
      name: 'Zaid Inactive',
      baseSalaryUsdCents: 40000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 0,
      active: false,
    });
    await createEmployee(db, {
      code: 'E-004',
      name: 'Zero Salary',
      baseSalaryUsdCents: 0,
      allowancesUsdCents: 0,
      deductionsUsdCents: 0,
      active: true,
    });

    const created = await createRun(db, { note: 'December payroll' });
    expect(created.status).toBe(201);
    const run = created.body;
    expect(run).toMatchObject({
      runNo: 'PR-202612-000001',
      period: '2026-12',
      payDate: today,
      status: 'draft',
      grossUsdCents: 85000,
      deductionsUsdCents: 3000,
      netUsdCents: 82000,
      paymentMethod: 'cash',
      shiftId: null,
      journalEntryId: null,
      reversalEntryId: null,
      note: 'December payroll',
      createdBy: 'tester',
      reversedBy: null,
      reversedAt: null,
      employeeCount: 2,
    });
    expect(typeof run.createdAt).toBe('string');

    expect(run.items).toHaveLength(2);
    expect(run.items.map((item: any) => item.employeeId)).toEqual([ali.id, bara.id]);
    expect(run.items[0]).toMatchObject({
      employeeId: ali.id,
      employeeName: 'Ali Hassan',
      position: 'Cashier',
      baseSalaryUsdCents: 50000,
      allowancesUsdCents: 5000,
      deductionsUsdCents: 2000,
      netUsdCents: 53000,
    });
    expect(run.items[1]).toMatchObject({
      employeeId: bara.id,
      employeeName: 'Bara Saleh',
      baseSalaryUsdCents: 30000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 1000,
      netUsdCents: 29000,
    });

    // Detail + list filters.
    const detail = await call(db, 'GET', `/api/accounting/payroll/${run.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.items).toHaveLength(2);
    expect(detail.body.employeeCount).toBe(2);

    const byPeriod = await call(db, 'GET', '/api/accounting/payroll?period=2026-12');
    expect(byPeriod.status).toBe(200);
    expect(byPeriod.body).toHaveLength(1);
    expect(byPeriod.body[0].id).toBe(run.id);

    const postedOnly = await call(db, 'GET', '/api/accounting/payroll?status=posted');
    expect(postedOnly.status).toBe(200);
    expect(postedOnly.body).toEqual([]);

    const badPeriod = await call(db, 'GET', '/api/accounting/payroll?period=2026-13');
    expect(badPeriod.status).toBe(422);
    expect(errorOf(badPeriod).details.field).toBe('period');

    const badStatus = await call(db, 'GET', '/api/accounting/payroll?status=nope');
    expect(badStatus.status).toBe(422);
    expect(errorOf(badStatus).details.field).toBe('status');

    // Duplicate active period is rejected.
    const duplicate = await createRun(db);
    expect(duplicate.status).toBe(409);
    expect(errorOf(duplicate).code).toBe('PAYROLL_EXISTS');

    // Input validation.
    const badMonth = await createRun(db, { period: '2026-00' });
    expect(badMonth.status).toBe(422);
    expect(errorOf(badMonth).details.field).toBe('period');

    const badDate = await createRun(db, { period: '2026-11', payDate: '2026-02-30' });
    expect(badDate.status).toBe(422);
    expect(errorOf(badDate).code).toBe('INVALID_DATE');

    const futureDate = await createRun(db, { period: '2026-11', payDate: '2999-01-01' });
    expect(futureDate.status).toBe(422);
    expect(errorOf(futureDate).code).toBe('INVALID_DATE');

    // Idempotent clientRequestId replay (201 then 200 with the same run).
    const first = await createRun(db, {
      period: '2026-11',
      clientRequestId: 'payroll-req-1',
    });
    expect(first.status).toBe(201);
    expect(first.body.runNo).toBe('PR-202611-000001');

    const replay = await createRun(db, {
      period: '2026-11',
      clientRequestId: 'payroll-req-1',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);

    const novRuns = await call(db, 'GET', '/api/accounting/payroll?period=2026-11');
    expect(novRuns.body).toHaveLength(1);

    // Newest first ordering: the 2026-11 run was created after the 2026-12 run.
    const allRuns = await call(db, 'GET', '/api/accounting/payroll');
    expect(allRuns.status).toBe(200);
    expect(allRuns.body.map((r: any) => r.id)).toEqual([first.body.id, run.id]);

    const missing = await call(db, 'GET', '/api/accounting/payroll/99999');
    expect(missing.status).toBe(404);
    expect(errorOf(missing).code).toBe('PAYROLL_NOT_FOUND');

    // Draft delete.
    const deleted = await call(db, 'DELETE', `/api/accounting/payroll/${first.body.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: first.body.id });

    const gone = await call(db, 'GET', `/api/accounting/payroll/${first.body.id}`);
    expect(gone.status).toBe(404);
    expect(errorOf(gone).code).toBe('PAYROLL_NOT_FOUND');
  });

  it('returns NO_ACTIVE_EMPLOYEES when there is nothing payable', async () => {
    const db = await freshDb();

    const empty = await createRun(db);
    expect(empty.status).toBe(422);
    expect(errorOf(empty).code).toBe('NO_ACTIVE_EMPLOYEES');

    await createEmployee(db, { name: 'Zero Gross', baseSalaryUsdCents: 0, allowancesUsdCents: 0, deductionsUsdCents: 0 });
    const zeroGross = await createRun(db);
    expect(zeroGross.status).toBe(422);
    expect(errorOf(zeroGross).code).toBe('NO_ACTIVE_EMPLOYEES');

    await createEmployee(db, { name: 'Inactive Only', active: false });
    const inactiveOnly = await createRun(db);
    expect(inactiveOnly.status).toBe(422);
    expect(errorOf(inactiveOnly).code).toBe('NO_ACTIVE_EMPLOYEES');
  });
});

/* ------------------------------------------------------------------ */
/*  Posting, reversal                                                  */
/* ------------------------------------------------------------------ */

describe('payroll posting and reversal', () => {
  it('posts with card: Dr 5110 gross, Cr bank net, Cr 2300 deductions and idempotent replay', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const ali = await createEmployee(db, { name: 'Ali Hassan' });
    const bara = await createEmployee(db, {
      name: 'Bara Saleh',
      baseSalaryUsdCents: 30000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 1000,
    });
    void ali;

    const created = await createRun(db, { period: '2026-12' });
    expect(created.status).toBe(201);
    const run = created.body;

    const posted = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'card',
    });
    expect(posted.status).toBe(200);
    expect(posted.body).toMatchObject({
      id: run.id,
      status: 'posted',
      paymentMethod: 'card',
      shiftId: null,
      reversalEntryId: null,
      grossUsdCents: 85000,
      deductionsUsdCents: 3000,
      netUsdCents: 82000,
    });
    expect(typeof posted.body.journalEntryId).toBe('number');
    expect(posted.body.items).toHaveLength(2);
    void bara;

    const entry = await getEntry(db, posted.body.journalEntryId);
    expect(entry.source_type).toBe('payroll');
    expect(entry.source_id).toBe(run.id);
    expect(entry.source_ref).toBe('PR-202612-000001');
    expect(entry.entry_date).toBe(today);
    expect(entry.description).toBe('رواتب 2026-12');
    expect(entry.created_by).toBe('tester');
    expect(entry.reverses_entry_id).toBeNull();
    expect(entry.voided_by_entry_id).toBeNull();

    const lines = await linesForEntry(db, entry.id);
    expect(lines).toHaveLength(3);
    const salariesId = await systemAccountId(db, 'exp_salaries');
    const bankId = await systemAccountId(db, 'bank');
    const accruedId = await systemAccountId(db, 'accrued_liabilities');

    const salariesLine = lines.find((line) => line.account_id === salariesId);
    expect(salariesLine).toMatchObject({ debit_usd_cents: 85000, credit_usd_cents: 0 });
    const bankLine = lines.find((line) => line.account_id === bankId);
    expect(bankLine).toMatchObject({ debit_usd_cents: 0, credit_usd_cents: 82000 });
    const accruedLine = lines.find((line) => line.account_id === accruedId);
    expect(accruedLine).toMatchObject({
      debit_usd_cents: 0,
      credit_usd_cents: 3000,
      memo: 'اقتطاعات رواتب',
    });

    const totalDebit = lines.reduce((sum, line) => sum + line.debit_usd_cents, 0);
    const totalCredit = lines.reduce((sum, line) => sum + line.credit_usd_cents, 0);
    expect(totalDebit).toBe(85000);
    expect(totalCredit).toBe(85000);

    // Replay of post on a posted run returns the existing DTO and creates no new entry.
    const replay = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'card',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.status).toBe('posted');
    expect(replay.body.journalEntryId).toBe(posted.body.journalEntryId);
    const payrollEntries = await entriesForSource(db, 'payroll', run.id);
    expect(payrollEntries).toHaveLength(1);

    // Posted runs cannot be deleted.
    const deletePosted = await call(db, 'DELETE', `/api/accounting/payroll/${run.id}`);
    expect(deletePosted.status).toBe(409);
    expect(errorOf(deletePosted).code).toBe('PAYROLL_NOT_DRAFT');

    // Validation of paymentMethod on a draft run.
    const other = await createRun(db, { period: '2027-01' });
    expect(other.status).toBe(201);
    const badMethod = await call(db, 'POST', `/api/accounting/payroll/${other.body.id}/post`, {
      paymentMethod: 'cheque',
    });
    expect(badMethod.status).toBe(422);
    expect(errorOf(badMethod).code).toBe('VALIDATION_ERROR');
    expect(errorOf(badMethod).details.field).toBe('paymentMethod');
    const stillDraft = await call(db, 'GET', `/api/accounting/payroll/${other.body.id}`);
    expect(stillDraft.body.status).toBe('draft');
  });

  it('reverses a posted run, voids its journal entry and allows a new run for the same period', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    await createEmployee(db, { name: 'Ali Hassan' });

    const created = await createRun(db, { period: '2026-12' });
    expect(created.status).toBe(201);
    const run = created.body;

    const posted = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'card',
    });
    expect(posted.status).toBe(200);
    const originalEntryId = posted.body.journalEntryId as number;

    const reversed = await call(db, 'POST', `/api/accounting/payroll/${run.id}/reverse`, {
      entryDate: today,
      note: 'Correction',
    });
    expect(reversed.status).toBe(200);
    expect(reversed.body.status).toBe('reversed');
    expect(reversed.body.reversedBy).toBe('tester');
    expect(typeof reversed.body.reversedAt).toBe('string');
    expect(typeof reversed.body.reversalEntryId).toBe('number');

    const original = await getEntry(db, originalEntryId);
    const reversal = await getEntry(db, reversed.body.reversalEntryId);
    expect(original.voided_by_entry_id).toBe(reversal.id);
    expect(reversal.source_type).toBe('reversal');
    expect(reversal.source_id).toBe(originalEntryId);
    expect(reversal.reverses_entry_id).toBe(originalEntryId);
    expect(reversal.entry_date).toBe(today);
    expect(reversal.description).toContain('Correction');

    const lines = await linesForEntry(db, reversal.id);
    const salariesId = await systemAccountId(db, 'exp_salaries');
    const bankId = await systemAccountId(db, 'bank');
    const accruedId = await systemAccountId(db, 'accrued_liabilities');
    expect(lines.find((line) => line.account_id === salariesId)).toMatchObject({
      debit_usd_cents: 0,
      credit_usd_cents: 55000,
    });
    expect(lines.find((line) => line.account_id === bankId)).toMatchObject({
      debit_usd_cents: 53000,
      credit_usd_cents: 0,
    });
    expect(lines.find((line) => line.account_id === accruedId)).toMatchObject({
      debit_usd_cents: 2000,
      credit_usd_cents: 0,
    });

    // Already reversed -> 409 PAYROLL_NOT_POSTED.
    const again = await call(db, 'POST', `/api/accounting/payroll/${run.id}/reverse`, {});
    expect(again.status).toBe(409);
    expect(errorOf(again).code).toBe('PAYROLL_NOT_POSTED');

    // A new run for the same period is now allowed and takes the next sequence.
    const fresh = await createRun(db, { period: '2026-12' });
    expect(fresh.status).toBe(201);
    expect(fresh.body.runNo).toBe('PR-202612-000002');

    // Draft runs cannot be reversed.
    const reverseDraft = await call(db, 'POST', `/api/accounting/payroll/${fresh.body.id}/reverse`, {});
    expect(reverseDraft.status).toBe(409);
    expect(errorOf(reverseDraft).code).toBe('PAYROLL_NOT_POSTED');

    // Reversal date validation.
    const novRun = await createRun(db, { period: '2026-11' });
    expect(novRun.status).toBe(201);
    const novPosted = await call(db, 'POST', `/api/accounting/payroll/${novRun.body.id}/post`, {
      paymentMethod: 'card',
    });
    expect(novPosted.status).toBe(200);

    const tooEarly = await call(db, 'POST', `/api/accounting/payroll/${novRun.body.id}/reverse`, {
      entryDate: '2000-01-01',
    });
    expect(tooEarly.status).toBe(422);
    expect(errorOf(tooEarly).code).toBe('INVALID_DATE');

    const future = await call(db, 'POST', `/api/accounting/payroll/${novRun.body.id}/reverse`, {
      entryDate: '2999-01-01',
    });
    expect(future.status).toBe(422);
    expect(errorOf(future).code).toBe('INVALID_DATE');

    const missing = await call(db, 'POST', '/api/accounting/payroll/99999/reverse', {});
    expect(missing.status).toBe(404);
    expect(errorOf(missing).code).toBe('PAYROLL_NOT_FOUND');
  });
});

/* ------------------------------------------------------------------ */
/*  Cash / ShamCash shifts                                             */
/* ------------------------------------------------------------------ */

describe('payroll cash and shamcash drawer integration', () => {
  it('requires an open shift and sufficient cash, reduces expected cash, and blocks reversal once closed', async () => {
    const db = await freshDb();
    await createEmployee(db, {
      name: 'Ali Hassan',
      baseSalaryUsdCents: 50000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 0,
    });

    const created = await createRun(db, { period: '2026-12' });
    expect(created.status).toBe(201);
    const run = created.body;

    // No open shift yet.
    const noShift = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'cash',
    });
    expect(noShift.status).toBe(422);
    expect(errorOf(noShift).code).toBe('NO_OPEN_SHIFT');
    const stillDraft = await call(db, 'GET', `/api/accounting/payroll/${run.id}`);
    expect(stillDraft.body.status).toBe('draft');
    expect(await entriesForSource(db, 'payroll', run.id)).toHaveLength(0);

    const shift = await openShift(db, { USD: 60000, TL: 0, SYP: 0 });
    const before = await computeShiftTotals(db, shift.id);
    expect(before.USD.expectedCash).toBe(60000);

    const posted = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'cash',
    });
    expect(posted.status).toBe(200);
    expect(posted.body.status).toBe('posted');
    expect(posted.body.paymentMethod).toBe('cash');
    expect(posted.body.shiftId).toBe(shift.id);

    const entry = await getEntry(db, posted.body.journalEntryId);
    const lines = await linesForEntry(db, entry.id);
    const salariesId = await systemAccountId(db, 'exp_salaries');
    const cashId = await systemAccountId(db, 'cash');
    expect(lines.find((line) => line.account_id === salariesId)).toMatchObject({
      debit_usd_cents: 50000,
      credit_usd_cents: 0,
    });
    expect(lines.find((line) => line.account_id === cashId)).toMatchObject({
      debit_usd_cents: 0,
      credit_usd_cents: 50000,
    });

    // Expected drawer cash (USD) is reduced by the net payroll.
    const after = await computeShiftTotals(db, shift.id);
    expect(after.USD.expectedCash).toBe(10000);
    expect(after.USD.expectedShamCash).toBe(0);

    const currentRes = await shiftsApi.onRequest(
      ctx(db, new Request('http://127.0.0.1/api/shifts/current')),
    );
    expect(currentRes.status).toBe(200);
    const current = (await currentRes.json()) as any;
    expect(current.summary.expectedByCurrency.USD.cash).toBe(10000);

    // A second cash payroll cannot exceed the remaining expected drawer cash.
    const second = await createRun(db, { period: '2026-11' });
    expect(second.status).toBe(201);
    const insufficient = await call(db, 'POST', `/api/accounting/payroll/${second.body.id}/post`, {
      paymentMethod: 'cash',
    });
    expect(insufficient.status).toBe(422);
    expect(errorOf(insufficient).code).toBe('INSUFFICIENT_DRAWER_CASH');
    expect(errorOf(insufficient).details.currency).toBe('USD');
    expect(errorOf(insufficient).details.expectedCashMinor).toBe(10000);
    const secondState = await call(db, 'GET', `/api/accounting/payroll/${second.body.id}`);
    expect(secondState.body.status).toBe('draft');
    expect(await entriesForSource(db, 'payroll', second.body.id)).toHaveLength(0);

    // Closing the shift blocks reversing the posted cash run.
    await closeShift(db, shift.id);
    const reverseClosed = await call(db, 'POST', `/api/accounting/payroll/${run.id}/reverse`, {});
    expect(reverseClosed.status).toBe(409);
    expect(errorOf(reverseClosed).code).toBe('SHIFT_CLOSED');
    const afterClose = await call(db, 'GET', `/api/accounting/payroll/${run.id}`);
    expect(afterClose.body.status).toBe('posted');
    const originalEntry = await getEntry(db, posted.body.journalEntryId);
    expect(originalEntry.voided_by_entry_id).toBeNull();
  });

  it('checks the ShamCash bucket and restores it when reversed on an open shift', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    await createEmployee(db, {
      name: 'Sham Employee',
      baseSalaryUsdCents: 40000,
      allowancesUsdCents: 0,
      deductionsUsdCents: 0,
    });

    const created = await createRun(db, { period: '2026-12' });
    expect(created.status).toBe(201);
    const run = created.body;

    const shift = await openShift(db, { USD: 0, TL: 0, SYP: 0 });

    const insufficient = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'shamcash',
    });
    expect(insufficient.status).toBe(422);
    expect(errorOf(insufficient).code).toBe('INSUFFICIENT_SHAMCASH');

    // Seed ShamCash into the drawer with a receipt voucher in USD.
    const contraId = await systemAccountId(db, 'owner_current');
    const voucherRes = await vouchersApi.onRequestCreate(
      ctx(
        db,
        jsonRequest('http://local/api/accounting/vouchers', 'POST', {
          kind: 'receipt',
          voucherDate: today,
          partyType: 'other',
          partyName: 'Walk-in',
          contraAccountId: contraId,
          method: 'shamcash',
          currency: 'USD',
          amountMinor: 50000,
          description: 'ShamCash float',
        }),
      ),
    );
    expect(voucherRes.status).toBe(201);
    const before = await computeShiftTotals(db, shift.id);
    expect(before.USD.expectedShamCash).toBe(50000);

    const posted = await call(db, 'POST', `/api/accounting/payroll/${run.id}/post`, {
      paymentMethod: 'shamcash',
    });
    expect(posted.status).toBe(200);
    expect(posted.body.status).toBe('posted');
    expect(posted.body.paymentMethod).toBe('shamcash');
    expect(posted.body.shiftId).toBe(shift.id);

    const entry = await getEntry(db, posted.body.journalEntryId);
    const lines = await linesForEntry(db, entry.id);
    const shamId = await systemAccountId(db, 'shamcash');
    expect(lines.find((line) => line.account_id === shamId)).toMatchObject({
      debit_usd_cents: 0,
      credit_usd_cents: 40000,
    });

    const afterPost = await computeShiftTotals(db, shift.id);
    expect(afterPost.USD.expectedShamCash).toBe(10000);

    // Reverse while the shift is still open: the bucket is restored.
    const reversed = await call(db, 'POST', `/api/accounting/payroll/${run.id}/reverse`, {});
    expect(reversed.status).toBe(200);
    expect(reversed.body.status).toBe('reversed');

    const afterReverse = await computeShiftTotals(db, shift.id);
    expect(afterReverse.USD.expectedShamCash).toBe(50000);
    expect(afterReverse.USD.expectedCash).toBe(0);
  });
});

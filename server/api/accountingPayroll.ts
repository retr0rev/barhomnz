/**
 * Accounting — Employees & payroll runs API (v5.0, advanced suite #6).
 *
 * Routes (wired in server/routes.mjs):
 * Employees:
 * - `GET    /api/accounting/employees?includeInactive=1` → EmployeeDto[]
 * - `POST   /api/accounting/employees`                   → 201 EmployeeDto
 * - `PATCH  /api/accounting/employees/:id`               → EmployeeDto
 * - `DELETE /api/accounting/employees/:id`               → `{ deleted: id }`
 * Payroll runs:
 * - `GET    /api/accounting/payroll?period=&status=&limit=` → PayrollRunDto[]
 * - `POST   /api/accounting/payroll`                     → 201 PayrollRunDetailDto
 *     (200 on idempotent clientRequestId replay; drafts a monthly run that
 *      snapshots every active employee with gross > 0)
 * - `GET    /api/accounting/payroll/:id`                 → PayrollRunDetailDto
 * - `DELETE /api/accounting/payroll/:id`                 → `{ deleted: id }` (draft only)
 * - `POST   /api/accounting/payroll/:id/post`            → PayrollRunDetailDto
 *     (creates Dr 5110 salaries gross / Cr payment account net /
 *      Cr 2300 accrued liabilities deductions; cash/shamcash need an open
 *      shift whose expected USD bucket covers the net pay)
 * - `POST   /api/accounting/payroll/:id/reverse`         → PayrollRunDetailDto
 *     (reverses the linked journal entry; cash/shamcash require the shift
 *      to still be open)
 *
 * `onRequestGet/Post/Patch/Delete` detect the resource from the URL path so
 * the module can be mounted for both resource prefixes; explicit
 * `onRequestEmployees*` / `onRequestPayroll*` exports are also provided.
 */
import {
  AccountingError,
  assertPeriodOpen,
  createJournalEntry,
  reverseEntry,
  systemAccountId,
  todayStoreDate,
  withTransaction,
  type PostingLineInput,
} from '../accounting/posting';
import { computeShiftTotals } from './_lib/shiftMath';
import {
  accountingErrorResponse,
  actorUsername,
  auditSafe,
  internalErrorResponse,
  isValidDateString,
  normalizeNullableText,
  parsePositiveInt,
  readJsonObject,
  type AccountingContext,
} from './_lib/accountingExtras';
import { fail, json } from './_lib/errors';

/* ------------------------------------------------------------------ */
/* Public DTOs                                                         */
/* ------------------------------------------------------------------ */

export type PayrollStatus = 'draft' | 'posted' | 'reversed';
export type PayrollPaymentMethod = 'cash' | 'shamcash' | 'card' | 'wallet';

export const PAYROLL_METHODS = ['cash', 'shamcash', 'card', 'wallet'] as const;
export const PAYROLL_STATUSES = ['draft', 'posted', 'reversed'] as const;

export interface EmployeeDto {
  id: number;
  code: string | null;
  name: string;
  position: string | null;
  phone: string | null;
  hireDate: string | null;
  baseSalaryUsdCents: number;
  allowancesUsdCents: number;
  deductionsUsdCents: number;
  active: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PayrollRunDto {
  id: number;
  runNo: string;
  period: string;
  payDate: string;
  status: PayrollStatus;
  grossUsdCents: number;
  deductionsUsdCents: number;
  netUsdCents: number;
  paymentMethod: PayrollPaymentMethod;
  shiftId: number | null;
  journalEntryId: number | null;
  reversalEntryId: number | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  reversedBy: string | null;
  reversedAt: string | null;
  employeeCount: number;
}

export interface PayrollItemDto {
  id: number;
  employeeId: number;
  employeeName: string;
  position: string | null;
  baseSalaryUsdCents: number;
  allowancesUsdCents: number;
  deductionsUsdCents: number;
  netUsdCents: number;
}

export interface PayrollRunDetailDto extends PayrollRunDto {
  items: PayrollItemDto[];
}

/* ------------------------------------------------------------------ */
/* Internal row shapes                                                 */
/* ------------------------------------------------------------------ */

interface EmployeeRow {
  id: number;
  code: string | null;
  name: string;
  position: string | null;
  phone: string | null;
  hire_date: string | null;
  base_salary_usd_cents: number;
  allowances_usd_cents: number;
  deductions_usd_cents: number;
  active: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface PayrollRunRow {
  id: number;
  run_no: string;
  period: string;
  pay_date: string;
  status: string;
  gross_usd_cents: number;
  deductions_usd_cents: number;
  net_usd_cents: number;
  payment_method: string;
  shift_id: number | null;
  journal_entry_id: number | null;
  reversal_entry_id: number | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
  reversed_by: string | null;
  reversed_at: string | null;
  employee_count: number;
}

interface PayrollItemRow {
  id: number;
  employee_id: number;
  employee_name: string;
  position: string | null;
  base_salary_usd_cents: number;
  allowances_usd_cents: number;
  deductions_usd_cents: number;
  net_usd_cents: number;
}

/* ------------------------------------------------------------------ */
/* Constants + small helpers                                           */
/* ------------------------------------------------------------------ */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

const TEXT_LIMITS = {
  name: 160,
  code: 40,
  position: 120,
  phone: 40,
  notes: 500,
  note: 500,
} as const;

const METHOD_ACCOUNT_KEY: Record<PayrollPaymentMethod, string> = {
  cash: 'cash',
  shamcash: 'shamcash',
  card: 'bank',
  wallet: 'wallet',
};

const EMPLOYEE_SELECT = `
  SELECT id, code, name, position, phone, hire_date, base_salary_usd_cents,
         allowances_usd_cents, deductions_usd_cents, active, notes,
         created_at, updated_at
    FROM employees`;

const RUN_SELECT = `
  SELECT r.id, r.run_no, r.period, r.pay_date, r.status,
         r.gross_usd_cents, r.deductions_usd_cents, r.net_usd_cents,
         r.payment_method, r.shift_id, r.journal_entry_id, r.reversal_entry_id,
         r.note, r.created_by, r.created_at, r.reversed_by, r.reversed_at,
         (SELECT COUNT(*) FROM payroll_items i WHERE i.run_id = r.id) AS employee_count
    FROM payroll_runs r`;

const RUN_ITEM_SELECT = `
  SELECT id, employee_id, employee_name, position, base_salary_usd_cents,
         allowances_usd_cents, deductions_usd_cents, net_usd_cents
    FROM payroll_items
   WHERE run_id = ?
   ORDER BY id ASC`;

function validationError(
  field: string,
  reason: string,
  extra: Record<string, unknown> = {},
): AccountingError {
  return new AccountingError('VALIDATION_ERROR', 422, reason, { field, ...extra });
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

function readRequiredName(value: unknown): string {
  if (typeof value !== 'string') throw validationError('name', 'name is required');
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > TEXT_LIMITS.name) {
    throw validationError('name', `name must be 1 to ${TEXT_LIMITS.name} characters`);
  }
  return trimmed;
}

function readOptionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw validationError(field, `${field} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw validationError(field, `${field} must be at most ${max} characters`);
  }
  return trimmed.length > 0 ? trimmed : null;
}

function readNonNegativeInt(value: unknown, field: string, fallback?: number): number {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw validationError(field, `${field} must be a non-negative integer`);
  }
  if (!isNonNegativeSafeInt(value)) {
    throw validationError(field, `${field} must be a non-negative safe integer`);
  }
  return value;
}

function readActiveFlag(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  throw validationError('active', 'active must be a boolean');
}

function readHireDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw validationError('hireDate', 'hireDate must be a YYYY-MM-DD date');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!DATE_PATTERN.test(trimmed) || !isValidDateString(trimmed)) {
    throw validationError('hireDate', 'hireDate must be a real YYYY-MM-DD date');
  }
  return trimmed;
}

function checkNetNonNegative(base: number, allowances: number, deductions: number): void {
  const gross = base + allowances;
  if (!Number.isSafeInteger(gross)) {
    throw validationError('baseSalaryUsdCents', 'Salary totals exceed the safe integer range');
  }
  if (deductions > gross) {
    throw validationError('deductions', 'Deductions cannot exceed base salary plus allowances', {
      deductionsUsdCents: deductions,
      grossUsdCents: gross,
    });
  }
}

function readPeriod(body: Record<string, unknown>): string {
  const raw = typeof body.period === 'string' ? body.period.trim() : '';
  if (!PERIOD_PATTERN.test(raw)) {
    throw validationError('period', 'period must be a YYYY-MM month');
  }
  return raw;
}

function readPayDate(body: Record<string, unknown>, today: string): string {
  const raw = typeof body.payDate === 'string' ? body.payDate.trim() : '';
  if (!DATE_PATTERN.test(raw) || !isValidDateString(raw)) {
    throw new AccountingError('INVALID_DATE', 422, 'payDate must be a valid YYYY-MM-DD date', {
      field: 'payDate',
      payDate: raw,
    });
  }
  if (raw > today) {
    throw new AccountingError('INVALID_DATE', 422, 'payDate cannot be in the future', {
      field: 'payDate',
      payDate: raw,
      today,
    });
  }
  return raw;
}

function readClientRequestId(body: Record<string, unknown>): string | null {
  const value = body.clientRequestId;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw validationError('clientRequestId', 'clientRequestId must be a string');
  }
  const id = normalizeNullableText(value);
  if (id !== null && id.length > 120) {
    throw validationError('clientRequestId', 'clientRequestId must be at most 120 characters');
  }
  return id;
}

/* ------------------------------------------------------------------ */
/* DTO mapping + lookups                                               */
/* ------------------------------------------------------------------ */

function toEmployeeDto(row: EmployeeRow): EmployeeDto {
  return {
    id: Number(row.id),
    code: row.code ?? null,
    name: row.name,
    position: row.position ?? null,
    phone: row.phone ?? null,
    hireDate: row.hire_date ?? null,
    baseSalaryUsdCents: Number(row.base_salary_usd_cents),
    allowancesUsdCents: Number(row.allowances_usd_cents ?? 0),
    deductionsUsdCents: Number(row.deductions_usd_cents ?? 0),
    active: Number(row.active) === 1,
    notes: row.notes ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRunDto(row: PayrollRunRow): PayrollRunDto {
  const status = (PAYROLL_STATUSES as readonly string[]).includes(row.status)
    ? (row.status as PayrollStatus)
    : 'draft';
  const method = (PAYROLL_METHODS as readonly string[]).includes(row.payment_method)
    ? (row.payment_method as PayrollPaymentMethod)
    : 'cash';
  return {
    id: Number(row.id),
    runNo: row.run_no,
    period: row.period,
    payDate: row.pay_date,
    status,
    grossUsdCents: Number(row.gross_usd_cents),
    deductionsUsdCents: Number(row.deductions_usd_cents),
    netUsdCents: Number(row.net_usd_cents),
    paymentMethod: method,
    shiftId: row.shift_id === null || row.shift_id === undefined ? null : Number(row.shift_id),
    journalEntryId:
      row.journal_entry_id === null || row.journal_entry_id === undefined
        ? null
        : Number(row.journal_entry_id),
    reversalEntryId:
      row.reversal_entry_id === null || row.reversal_entry_id === undefined
        ? null
        : Number(row.reversal_entry_id),
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    reversedBy: row.reversed_by ?? null,
    reversedAt: row.reversed_at ?? null,
    employeeCount: Number(row.employee_count ?? 0),
  };
}

function toItemDto(row: PayrollItemRow): PayrollItemDto {
  return {
    id: Number(row.id),
    employeeId: Number(row.employee_id),
    employeeName: row.employee_name,
    position: row.position ?? null,
    baseSalaryUsdCents: Number(row.base_salary_usd_cents),
    allowancesUsdCents: Number(row.allowances_usd_cents ?? 0),
    deductionsUsdCents: Number(row.deductions_usd_cents ?? 0),
    netUsdCents: Number(row.net_usd_cents),
  };
}

async function fetchEmployee(db: DatabaseHandle, id: number): Promise<EmployeeDto | null> {
  const row = await db.prepare(`${EMPLOYEE_SELECT} WHERE id = ?`).bind(id).first<EmployeeRow>();
  return row ? toEmployeeDto(row) : null;
}

async function fetchRunRow(db: DatabaseHandle, id: number): Promise<PayrollRunRow | null> {
  return db.prepare(`${RUN_SELECT} WHERE r.id = ?`).bind(id).first<PayrollRunRow>();
}

async function fetchRunByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<PayrollRunRow | null> {
  return db
    .prepare(`${RUN_SELECT} WHERE r.client_request_id = ?`)
    .bind(clientRequestId)
    .first<PayrollRunRow>();
}

async function fetchPayrollRunDetail(
  db: DatabaseHandle,
  id: number,
): Promise<PayrollRunDetailDto | null> {
  const row = await fetchRunRow(db, id);
  if (!row) return null;
  const { results } = await db.prepare(RUN_ITEM_SELECT).bind(id).all<PayrollItemRow>();
  return { ...toRunDto(row), items: results.map(toItemDto) };
}

async function nextRunNo(db: DatabaseHandle, period: string): Promise<string> {
  const head = `PR-${period.replace('-', '')}-`;
  const { results } = await db
    .prepare('SELECT run_no FROM payroll_runs WHERE run_no LIKE ?')
    .bind(`${head}%`)
    .all<{ run_no: string }>();
  let max = 0;
  for (const row of results) {
    const tail = typeof row.run_no === 'string' && row.run_no.startsWith(head)
      ? row.run_no.slice(head.length)
      : '';
    if (/^\d+$/.test(tail)) {
      const parsed = Number(tail);
      if (Number.isSafeInteger(parsed) && parsed > max) max = parsed;
    }
  }
  return `${head}${String(max + 1).padStart(6, '0')}`;
}

/* ------------------------------------------------------------------ */
/* Path parsing                                                        */
/* ------------------------------------------------------------------ */

type ResourceAnchor = 'employees' | 'payroll';

interface ResourcePath {
  id: number | null;
  hasId: boolean;
  suffix: string | null;
}

function pathSegments(context: AccountingContext): string[] {
  try {
    return new URL(context.request.url).pathname.split('/').filter((part) => part.length > 0);
  } catch {
    return [];
  }
}

function anchorOf(context: AccountingContext): ResourceAnchor | null {
  const segments = pathSegments(context);
  if (segments.includes('payroll')) return 'payroll';
  if (segments.includes('employees')) return 'employees';
  const rest =
    typeof context.params?.rest === 'string'
      ? context.params.rest.split('/').filter((part) => part.length > 0)
      : [];
  if (rest.includes('payroll')) return 'payroll';
  if (rest.includes('employees')) return 'employees';
  return null;
}

function parsePath(context: AccountingContext, anchor: ResourceAnchor): ResourcePath {
  const params = context.params ?? {};
  const segments = pathSegments(context);
  const index = segments.indexOf(anchor);
  let rest = index >= 0 ? segments.slice(index + 1) : [];
  if (rest.length === 0 && typeof params.rest === 'string' && params.rest.trim() !== '') {
    rest = params.rest.split('/').filter((part) => part.length > 0);
  }
  if (rest.length > 0) {
    return {
      id: parsePositiveInt(rest[0]),
      hasId: true,
      suffix: rest.length >= 2 ? rest[1] : null,
    };
  }
  if (params.id !== undefined) {
    return { id: parsePositiveInt(params.id), hasId: true, suffix: null };
  }
  return { id: null, hasId: false, suffix: null };
}

/* ------------------------------------------------------------------ */
/* Employees handlers                                                  */
/* ------------------------------------------------------------------ */

async function handleEmployeesList(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  let includeInactive = false;
  try {
    const raw = (new URL(context.request.url).searchParams.get('includeInactive') ?? '')
      .trim()
      .toLowerCase();
    includeInactive = raw === '1' || raw === 'true';
  } catch {
    includeInactive = false;
  }
  try {
    const where = includeInactive ? '' : ' WHERE active = 1';
    const { results } = await db
      .prepare(`${EMPLOYEE_SELECT}${where} ORDER BY name COLLATE NOCASE ASC, id ASC`)
      .bind()
      .all<EmployeeRow>();
    return json(results.map(toEmployeeDto));
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'employee.list');
  }
}

async function handleEmployeesCreate(context: AccountingContext): Promise<Response> {
  const raw = await readJsonObject(context.request);
  if (!raw.ok) return raw.response;
  const body = raw.data;
  const db = context.env.DB;
  try {
    const name = readRequiredName(body.name);
    const code = readOptionalText(body.code, 'code', TEXT_LIMITS.code);
    const position = readOptionalText(body.position, 'position', TEXT_LIMITS.position);
    const phone = readOptionalText(body.phone, 'phone', TEXT_LIMITS.phone);
    const hireDate = readHireDate(body.hireDate);
    const baseSalaryUsdCents = readNonNegativeInt(body.baseSalaryUsdCents, 'baseSalaryUsdCents');
    const allowancesUsdCents = readNonNegativeInt(body.allowancesUsdCents, 'allowancesUsdCents', 0);
    const deductionsUsdCents = readNonNegativeInt(body.deductionsUsdCents, 'deductionsUsdCents', 0);
    checkNetNonNegative(baseSalaryUsdCents, allowancesUsdCents, deductionsUsdCents);
    const active = readActiveFlag(body.active, true);
    const notes = readOptionalText(body.notes, 'notes', TEXT_LIMITS.notes);

    const insert = await db
      .prepare(
        `INSERT INTO employees
           (code, name, position, phone, hire_date, base_salary_usd_cents,
            allowances_usd_cents, deductions_usd_cents, active, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        code,
        name,
        position,
        phone,
        hireDate,
        baseSalaryUsdCents,
        allowancesUsdCents,
        deductionsUsdCents,
        active ? 1 : 0,
        notes,
      )
      .run();
    const id = Number(insert.meta.last_row_id);
    const dto = await fetchEmployee(db, id);
    if (!dto) throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load created employee');
    await auditSafe(db, context, {
      action: 'employee.create',
      entityType: 'employee',
      entityId: dto.id,
      summary: `إضافة موظف ${dto.name}`,
      after: dto,
    });
    return json(dto, 201);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'employee.create');
  }
}

async function handleEmployeesUpdate(context: AccountingContext): Promise<Response> {
  const path = parsePath(context, 'employees');
  if (path.id === null) return fail('EMPLOYEE_NOT_FOUND', 404, 'Employee not found');
  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  const id = path.id;
  const raw = await readJsonObject(context.request);
  if (!raw.ok) return raw.response;
  const body = raw.data;
  const db = context.env.DB;
  try {
    const result = await withTransaction(db, async () => {
      const existing = await fetchEmployee(db, id);
      if (!existing) {
        throw new AccountingError('EMPLOYEE_NOT_FOUND', 404, 'Employee not found', {
          employeeId: id,
        });
      }
      const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
      const name = has('name') ? readRequiredName(body.name) : existing.name;
      const code = has('code')
        ? readOptionalText(body.code, 'code', TEXT_LIMITS.code)
        : existing.code;
      const position = has('position')
        ? readOptionalText(body.position, 'position', TEXT_LIMITS.position)
        : existing.position;
      const phone = has('phone')
        ? readOptionalText(body.phone, 'phone', TEXT_LIMITS.phone)
        : existing.phone;
      const hireDate = has('hireDate') ? readHireDate(body.hireDate) : existing.hireDate;
      const baseSalaryUsdCents = has('baseSalaryUsdCents')
        ? readNonNegativeInt(body.baseSalaryUsdCents, 'baseSalaryUsdCents')
        : existing.baseSalaryUsdCents;
      const allowancesUsdCents = has('allowancesUsdCents')
        ? readNonNegativeInt(body.allowancesUsdCents, 'allowancesUsdCents')
        : existing.allowancesUsdCents;
      const deductionsUsdCents = has('deductionsUsdCents')
        ? readNonNegativeInt(body.deductionsUsdCents, 'deductionsUsdCents')
        : existing.deductionsUsdCents;
      const active = has('active') ? readActiveFlag(body.active, existing.active) : existing.active;
      const notes = has('notes')
        ? readOptionalText(body.notes, 'notes', TEXT_LIMITS.notes)
        : existing.notes;

      checkNetNonNegative(baseSalaryUsdCents, allowancesUsdCents, deductionsUsdCents);

      await db
        .prepare(
          `UPDATE employees
              SET code = ?, name = ?, position = ?, phone = ?, hire_date = ?,
                  base_salary_usd_cents = ?, allowances_usd_cents = ?,
                  deductions_usd_cents = ?, active = ?, notes = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          code,
          name,
          position,
          phone,
          hireDate,
          baseSalaryUsdCents,
          allowancesUsdCents,
          deductionsUsdCents,
          active ? 1 : 0,
          notes,
          existing.id,
        )
        .run();
      const updated = await fetchEmployee(db, existing.id);
      if (!updated) throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load updated employee');
      return { before: existing, after: updated };
    });
    await auditSafe(db, context, {
      action: 'employee.update',
      entityType: 'employee',
      entityId: result.after.id,
      summary: `تعديل الموظف ${result.after.name}`,
      before: result.before,
      after: result.after,
    });
    return json(result.after);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'employee.update');
  }
}

async function handleEmployeesDelete(context: AccountingContext): Promise<Response> {
  const path = parsePath(context, 'employees');
  if (path.id === null) return fail('EMPLOYEE_NOT_FOUND', 404, 'Employee not found');
  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  const id = path.id;
  const db = context.env.DB;
  try {
    const removed = await withTransaction(db, async () => {
      const existing = await fetchEmployee(db, id);
      if (!existing) {
        throw new AccountingError('EMPLOYEE_NOT_FOUND', 404, 'Employee not found', {
          employeeId: id,
        });
      }
      const used = await db
        .prepare('SELECT 1 AS used FROM payroll_items WHERE employee_id = ? LIMIT 1')
        .bind(id)
        .first<{ used: number }>();
      if (used) {
        throw new AccountingError(
          'EMPLOYEE_IN_USE',
          409,
          'Employee is referenced by payroll runs; archive them instead',
          { employeeId: id },
        );
      }
      await db.prepare('DELETE FROM employees WHERE id = ?').bind(id).run();
      return existing;
    });
    await auditSafe(db, context, {
      action: 'employee.delete',
      entityType: 'employee',
      entityId: id,
      summary: `حذف الموظف ${removed.name}`,
      before: removed,
    });
    return json({ deleted: id });
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'employee.delete');
  }
}

/* ------------------------------------------------------------------ */
/* Payroll runs handlers                                               */
/* ------------------------------------------------------------------ */

async function handlePayrollList(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  try {
    const params = new URL(context.request.url).searchParams;
    let period: string | null = null;
    const rawPeriod = (params.get('period') ?? '').trim();
    if (rawPeriod !== '') {
      if (!PERIOD_PATTERN.test(rawPeriod)) {
        throw validationError('period', 'period must be a YYYY-MM month');
      }
      period = rawPeriod;
    }

    let status: PayrollStatus | null = null;
    const rawStatus = (params.get('status') ?? '').trim();
    if (rawStatus !== '') {
      if (!(PAYROLL_STATUSES as readonly string[]).includes(rawStatus)) {
        throw validationError('status', 'status must be draft, posted or reversed');
      }
      status = rawStatus as PayrollStatus;
    }

    let limit = DEFAULT_LIMIT;
    const rawLimit = (params.get('limit') ?? '').trim();
    if (rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        throw validationError('limit', 'limit must be a positive integer');
      }
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw validationError('limit', 'limit must be a positive integer');
      }
      limit = Math.min(MAX_LIMIT, parsed);
    }

    const clauses: string[] = [];
    const binds: unknown[] = [];
    if (period !== null) {
      clauses.push('r.period = ?');
      binds.push(period);
    }
    if (status !== null) {
      clauses.push('r.status = ?');
      binds.push(status);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const { results } = await db
      .prepare(`${RUN_SELECT}${where} ORDER BY r.pay_date DESC, r.id DESC LIMIT ?`)
      .bind(...binds, limit)
      .all<PayrollRunRow>();
    return json(results.map(toRunDto));
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'payroll.list');
  }
}

async function handlePayrollDetail(context: AccountingContext, id: number): Promise<Response> {
  try {
    const detail = await fetchPayrollRunDetail(context.env.DB, id);
    if (!detail) {
      return fail('PAYROLL_NOT_FOUND', 404, 'Payroll run not found', { payrollId: id });
    }
    return json(detail);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'payroll.get');
  }
}

interface CreateRunBody {
  period: string;
  payDate: string;
  note: string | null;
  clientRequestId: string | null;
}

async function createPayrollRun(
  db: DatabaseHandle,
  body: Record<string, unknown>,
  opts: { createdBy: string | null; clientRequestId: string | null },
): Promise<{ run: PayrollRunDetailDto; replayed: boolean }> {
  const replay = async (): Promise<{ run: PayrollRunDetailDto; replayed: boolean } | null> => {
    if (opts.clientRequestId === null) return null;
    const row = await fetchRunByClientRequestId(db, opts.clientRequestId);
    if (!row) return null;
    const detail = await fetchPayrollRunDetail(db, Number(row.id));
    return detail ? { run: detail, replayed: true } : null;
  };

  const outsideReplay = await replay();
  if (outsideReplay) return outsideReplay;

  return withTransaction(db, async () => {
    const insideReplay = await replay();
    if (insideReplay) return insideReplay;

    const today = await todayStoreDate(db);
    const input: CreateRunBody = {
      period: readPeriod(body),
      payDate: readPayDate(body, today),
      note: readOptionalText(body.note, 'note', TEXT_LIMITS.note),
      clientRequestId: opts.clientRequestId,
    };

    const existing = await db
      .prepare("SELECT id FROM payroll_runs WHERE period = ? AND status <> 'reversed' LIMIT 1")
      .bind(input.period)
      .first<{ id: number }>();
    if (existing) {
      throw new AccountingError(
        'PAYROLL_EXISTS',
        409,
        'A payroll run already exists for this period',
        { period: input.period, payrollId: Number(existing.id) },
      );
    }

    const { results: employees } = await db
      .prepare(
        `SELECT id, name, position, base_salary_usd_cents, allowances_usd_cents,
                deductions_usd_cents
           FROM employees
          WHERE active = 1
          ORDER BY name COLLATE NOCASE ASC, id ASC`,
      )
      .bind()
      .all<{
        id: number;
        name: string;
        position: string | null;
        base_salary_usd_cents: number;
        allowances_usd_cents: number;
        deductions_usd_cents: number;
      }>();
    if (employees.length === 0) {
      throw new AccountingError('NO_ACTIVE_EMPLOYEES', 422, 'No active employees to include in payroll');
    }

    interface SnapshotItem {
      employeeId: number;
      employeeName: string;
      position: string | null;
      base: number;
      allowances: number;
      deductions: number;
      net: number;
    }
    const items: SnapshotItem[] = [];
    let grossTotal = 0;
    let deductionsTotal = 0;
    let netTotal = 0;
    for (const emp of employees) {
      const base = Number(emp.base_salary_usd_cents) || 0;
      const allowances = Number(emp.allowances_usd_cents) || 0;
      const deductions = Number(emp.deductions_usd_cents) || 0;
      const gross = base + allowances;
      if (gross === 0) continue;
      const net = gross - deductions;
      if (!Number.isSafeInteger(gross) || !Number.isSafeInteger(net) || net < 0) {
        throw new AccountingError('VALIDATION_ERROR', 422, 'Employee deductions exceed gross pay', {
          field: 'deductions',
          employeeId: Number(emp.id),
        });
      }
      grossTotal += gross;
      deductionsTotal += deductions;
      netTotal += net;
      if (
        !Number.isSafeInteger(grossTotal) ||
        !Number.isSafeInteger(deductionsTotal) ||
        !Number.isSafeInteger(netTotal)
      ) {
        throw new AccountingError(
          'VALIDATION_ERROR',
          422,
          'Payroll totals exceed the safe integer range',
        );
      }
      items.push({
        employeeId: Number(emp.id),
        employeeName: emp.name,
        position: emp.position ?? null,
        base,
        allowances,
        deductions,
        net,
      });
    }
    if (items.length === 0) {
      throw new AccountingError(
        'NO_ACTIVE_EMPLOYEES',
        422,
        'No active employees with payable salary',
      );
    }

    const runNo = await nextRunNo(db, input.period);
    let runId: number;
    try {
      const insert = await db
        .prepare(
          `INSERT INTO payroll_runs
             (run_no, period, pay_date, status, gross_usd_cents,
              deductions_usd_cents, net_usd_cents, payment_method, note,
              created_by, client_request_id)
           VALUES (?, ?, ?, 'draft', ?, ?, ?, 'cash', ?, ?, ?)`,
        )
        .bind(
          runNo,
          input.period,
          input.payDate,
          grossTotal,
          deductionsTotal,
          netTotal,
          input.note,
          opts.createdBy,
          input.clientRequestId,
        )
        .run();
      runId = Number(insert.meta.last_row_id);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (/UNIQUE constraint failed/i.test(message)) {
        const racedReplay = await replay();
        if (racedReplay) return racedReplay;
        const activeRun = await db
          .prepare("SELECT id FROM payroll_runs WHERE period = ? AND status <> 'reversed' LIMIT 1")
          .bind(input.period)
          .first<{ id: number }>();
        if (activeRun) {
          throw new AccountingError(
            'PAYROLL_EXISTS',
            409,
            'A payroll run already exists for this period',
            { period: input.period, payrollId: Number(activeRun.id) },
          );
        }
      }
      throw error;
    }

    for (const item of items) {
      await db
        .prepare(
          `INSERT INTO payroll_items
             (run_id, employee_id, employee_name, position, base_salary_usd_cents,
              allowances_usd_cents, deductions_usd_cents, net_usd_cents)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          runId,
          item.employeeId,
          item.employeeName,
          item.position,
          item.base,
          item.allowances,
          item.deductions,
          item.net,
        )
        .run();
    }

    const detail = await fetchPayrollRunDetail(db, runId);
    if (!detail) throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load created payroll run');
    return { run: detail, replayed: false };
  });
}

async function handlePayrollCreate(context: AccountingContext): Promise<Response> {
  const raw = await readJsonObject(context.request);
  if (!raw.ok) return raw.response;
  const db = context.env.DB;
  const createdBy = actorUsername(context);
  try {
    const clientRequestId = readClientRequestId(raw.data);
    const result = await createPayrollRun(db, raw.data, { createdBy, clientRequestId });
    if (!result.replayed) {
      await auditSafe(db, context, {
        action: 'payroll.create',
        entityType: 'payroll_run',
        entityId: result.run.id,
        summary: `إنشاء مسير رواتب ${result.run.runNo}`,
        after: result.run,
      });
      return json(result.run, 201);
    }
    return json(result.run, 200);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'payroll.create');
  }
}

async function handlePayrollDelete(
  context: AccountingContext,
  path: ResourcePath,
): Promise<Response> {
  if (path.id === null) return fail('PAYROLL_NOT_FOUND', 404, 'Payroll run not found');
  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  const id = path.id;
  const db = context.env.DB;
  try {
    const removed = await withTransaction(db, async () => {
      const run = await fetchRunRow(db, id);
      if (!run) {
        throw new AccountingError('PAYROLL_NOT_FOUND', 404, 'Payroll run not found', {
          payrollId: id,
        });
      }
      if (run.status !== 'draft') {
        throw new AccountingError('PAYROLL_NOT_DRAFT', 409, 'Only draft payroll runs can be deleted', {
          payrollId: id,
          status: run.status,
        });
      }
      await db.prepare('DELETE FROM payroll_items WHERE run_id = ?').bind(id).run();
      const del = await db
        .prepare("DELETE FROM payroll_runs WHERE id = ? AND status = 'draft'")
        .bind(id)
        .run();
      if (Number(del.meta.changes) !== 1) {
        throw new AccountingError('PAYROLL_NOT_DRAFT', 409, 'Only draft payroll runs can be deleted', {
          payrollId: id,
        });
      }
      return run;
    });
    await auditSafe(db, context, {
      action: 'payroll.delete',
      entityType: 'payroll_run',
      entityId: id,
      summary: `حذف مسودة مسير رواتب ${removed.run_no}`,
      before: toRunDto(removed),
    });
    return json({ deleted: id });
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'payroll.delete');
  }
}

async function postPayrollRun(
  db: DatabaseHandle,
  id: number,
  body: Record<string, unknown>,
  opts: { createdBy: string | null },
): Promise<{ run: PayrollRunDetailDto; replayed: boolean }> {
  return withTransaction(db, async () => {
    const run = await fetchRunRow(db, id);
    if (!run) {
      throw new AccountingError('PAYROLL_NOT_FOUND', 404, 'Payroll run not found', { payrollId: id });
    }
    if (run.status === 'posted') {
      const detail = await fetchPayrollRunDetail(db, id);
      if (!detail) {
        throw new AccountingError('PAYROLL_NOT_FOUND', 404, 'Payroll run not found', {
          payrollId: id,
        });
      }
      return { run: detail, replayed: true };
    }
    if (run.status !== 'draft') {
      throw new AccountingError(
        'PAYROLL_NOT_DRAFT',
        409,
        'Payroll run is not a draft and cannot be posted',
        { payrollId: id, status: run.status },
      );
    }

    const rawMethod = body.paymentMethod;
    if (!(PAYROLL_METHODS as readonly string[]).includes(String(rawMethod))) {
      throw validationError('paymentMethod', 'paymentMethod must be cash, shamcash, card or wallet');
    }
    const method = rawMethod as PayrollPaymentMethod;

    const gross = Number(run.gross_usd_cents) || 0;
    const deductions = Number(run.deductions_usd_cents) || 0;
    const net = Number(run.net_usd_cents) || 0;
    if (gross <= 0) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Payroll run has no gross amount to post', {
        field: 'grossUsdCents',
      });
    }
    if (net < 0 || deductions < 0 || net + deductions !== gross) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Payroll run totals are inconsistent', {
        grossUsdCents: gross,
        deductionsUsdCents: deductions,
        netUsdCents: net,
      });
    }

    const today = await todayStoreDate(db);
    if (run.pay_date > today) {
      throw new AccountingError('INVALID_DATE', 422, 'payDate cannot be in the future', {
        field: 'payDate',
        payDate: run.pay_date,
        today,
      });
    }
    await assertPeriodOpen(db, run.pay_date);

    let shiftId: number | null = null;
    if (method === 'cash' || method === 'shamcash') {
      const openShift = await db
        .prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1")
        .bind()
        .first<{ id: number }>();
      if (!openShift) {
        throw new AccountingError('NO_OPEN_SHIFT', 422, 'No shift is open');
      }
      shiftId = Number(openShift.id);
      // Payroll is paid in USD base. The run is still a draft at this point,
      // so computeShiftTotals counts only already-posted payroll runs.
      const buckets = await computeShiftTotals(db, shiftId);
      const bucket = buckets.USD;
      if (method === 'cash') {
        if (net > 0 && net > bucket.expectedCash) {
          throw new AccountingError(
            'INSUFFICIENT_DRAWER_CASH',
            422,
            'Net payroll exceeds expected cash in the drawer (USD)',
            { currency: 'USD', amountMinor: net, expectedCashMinor: bucket.expectedCash },
          );
        }
      } else if (net > 0 && net > bucket.expectedShamCash) {
        throw new AccountingError(
          'INSUFFICIENT_SHAMCASH',
          422,
          'Net payroll exceeds expected ShamCash balance (USD)',
          { currency: 'USD', amountMinor: net, expectedShamCashMinor: bucket.expectedShamCash },
        );
      }
    }

    const memo = `رواتب ${run.period}`;
    const lines: PostingLineInput[] = [];
    lines.push({
      accountId: await systemAccountId(db, 'exp_salaries'),
      debitUsdCents: gross,
      memo,
    });
    if (net > 0) {
      lines.push({
        accountId: await systemAccountId(db, METHOD_ACCOUNT_KEY[method]),
        creditUsdCents: net,
        memo,
      });
    }
    if (deductions > 0) {
      lines.push({
        accountId: await systemAccountId(db, 'accrued_liabilities'),
        creditUsdCents: deductions,
        memo: 'اقتطاعات رواتب',
      });
    }

    const entry = await createJournalEntry(db, {
      entryDate: run.pay_date,
      description: `رواتب ${run.period}`,
      note: run.note ?? null,
      sourceType: 'payroll',
      sourceId: Number(run.id),
      sourceRef: run.run_no,
      createdBy: opts.createdBy,
      lines,
    });

    const update = await db
      .prepare(
        `UPDATE payroll_runs
            SET status = 'posted', payment_method = ?, shift_id = ?, journal_entry_id = ?
          WHERE id = ? AND status = 'draft'`,
      )
      .bind(method, shiftId, entry.id, id)
      .run();
    if (Number(update.meta.changes) !== 1) {
      throw new AccountingError(
        'PAYROLL_NOT_DRAFT',
        409,
        'Payroll run is not a draft and cannot be posted',
        { payrollId: id },
      );
    }

    const detail = await fetchPayrollRunDetail(db, id);
    if (!detail) throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load posted payroll run');
    return { run: detail, replayed: false };
  });
}

async function handlePayrollPost(
  context: AccountingContext,
  path: ResourcePath,
): Promise<Response> {
  if (path.id === null) return fail('PAYROLL_NOT_FOUND', 404, 'Payroll run not found');
  if (path.suffix !== null && path.suffix !== 'post') return fail('NOT_FOUND', 404, 'Not found');
  const raw = await readJsonObject(context.request, { allowEmpty: true });
  if (!raw.ok) return raw.response;
  const id = path.id;
  const db = context.env.DB;
  try {
    const result = await postPayrollRun(db, id, raw.data, {
      createdBy: actorUsername(context),
    });
    if (!result.replayed) {
      await auditSafe(db, context, {
        action: 'payroll.post',
        entityType: 'payroll_run',
        entityId: result.run.id,
        summary: `ترحيل مسير رواتب ${result.run.runNo}`,
        after: result.run,
        metadata: { journalEntryId: result.run.journalEntryId },
      });
    }
    return json(result.run);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'payroll.post');
  }
}

async function reversePayrollRun(
  db: DatabaseHandle,
  id: number,
  body: Record<string, unknown>,
  opts: { createdBy: string | null },
): Promise<PayrollRunDetailDto> {
  return withTransaction(db, async () => {
    const run = await fetchRunRow(db, id);
    if (!run) {
      throw new AccountingError('PAYROLL_NOT_FOUND', 404, 'Payroll run not found', { payrollId: id });
    }
    if (run.status !== 'posted') {
      throw new AccountingError(
        'PAYROLL_NOT_POSTED',
        409,
        'Payroll run is not posted and cannot be reversed',
        { payrollId: id, status: run.status },
      );
    }

    const today = await todayStoreDate(db);
    let entryDate = today;
    const rawEntryDate = body.entryDate;
    if (rawEntryDate !== undefined && rawEntryDate !== null) {
      if (typeof rawEntryDate !== 'string') {
        throw new AccountingError('INVALID_DATE', 422, 'entryDate must be a valid YYYY-MM-DD date', {
          field: 'entryDate',
        });
      }
      const candidate = rawEntryDate.trim();
      if (candidate !== '') {
        if (!DATE_PATTERN.test(candidate) || !isValidDateString(candidate)) {
          throw new AccountingError('INVALID_DATE', 422, 'entryDate must be a valid YYYY-MM-DD date', {
            field: 'entryDate',
            entryDate: candidate,
          });
        }
        if (candidate > today) {
          throw new AccountingError('INVALID_DATE', 422, 'entryDate cannot be in the future', {
            field: 'entryDate',
            entryDate: candidate,
            today,
          });
        }
        if (candidate < run.pay_date) {
          throw new AccountingError(
            'INVALID_DATE',
            422,
            'entryDate cannot be before the payroll pay date',
            { field: 'entryDate', entryDate: candidate, payDate: run.pay_date },
          );
        }
        entryDate = candidate;
      }
    }

    // Both the original pay date and the reversal date must be open.
    await assertPeriodOpen(db, run.pay_date);
    await assertPeriodOpen(db, entryDate);

    const method = run.payment_method;
    if (method === 'cash' || method === 'shamcash') {
      const shiftId = run.shift_id === null ? null : Number(run.shift_id);
      const shift =
        shiftId === null
          ? null
          : await db
              .prepare('SELECT id, status FROM shifts WHERE id = ?')
              .bind(shiftId)
              .first<{ id: number; status: string }>();
      if (!shift || shift.status !== 'open') {
        throw new AccountingError(
          'SHIFT_CLOSED',
          409,
          'Payroll run shift is closed and cannot be reversed',
          { payrollId: id, shiftId },
        );
      }
    }

    const note = readOptionalText(body.note, 'note', TEXT_LIMITS.note);

    let entryId = run.journal_entry_id === null ? null : Number(run.journal_entry_id);
    if (entryId === null) {
      const entryRow = await db
        .prepare(
          `SELECT id FROM journal_entries
            WHERE source_type = 'payroll' AND source_id = ?
              AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL
            ORDER BY id DESC LIMIT 1`,
        )
        .bind(id)
        .first<{ id: number }>();
      entryId = entryRow ? Number(entryRow.id) : null;
    }
    if (entryId === null) {
      throw new AccountingError('ENTRY_NOT_FOUND', 422, 'Linked journal entry not found', {
        payrollId: id,
      });
    }

    const reason = note ?? `عكس رواتب ${run.period}`;
    const reversalId = await reverseEntry(db, entryId, {
      date: entryDate,
      reason,
      createdBy: opts.createdBy,
    });
    if (reversalId === null || reversalId === undefined) {
      throw new AccountingError('ENTRY_NOT_REVERSIBLE', 422, 'Linked journal entry cannot be reversed', {
        payrollId: id,
        entryId,
      });
    }

    const reversedAt = utcTimestamp(new Date());
    const update = await db
      .prepare(
        `UPDATE payroll_runs
            SET status = 'reversed', reversal_entry_id = ?, reversed_by = ?, reversed_at = ?
          WHERE id = ? AND status = 'posted'`,
      )
      .bind(reversalId, opts.createdBy, reversedAt, id)
      .run();
    if (Number(update.meta.changes) !== 1) {
      throw new AccountingError(
        'PAYROLL_NOT_POSTED',
        409,
        'Payroll run is not posted and cannot be reversed',
        { payrollId: id },
      );
    }

    const detail = await fetchPayrollRunDetail(db, id);
    if (!detail) {
      throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load reversed payroll run');
    }
    return detail;
  });
}

async function handlePayrollReverse(
  context: AccountingContext,
  path: ResourcePath,
): Promise<Response> {
  if (path.id === null) return fail('PAYROLL_NOT_FOUND', 404, 'Payroll run not found');
  if (path.suffix !== null && path.suffix !== 'reverse') {
    return fail('NOT_FOUND', 404, 'Not found');
  }
  const raw = await readJsonObject(context.request, { allowEmpty: true });
  if (!raw.ok) return raw.response;
  const id = path.id;
  const db = context.env.DB;
  try {
    const run = await reversePayrollRun(db, id, raw.data, {
      createdBy: actorUsername(context),
    });
    await auditSafe(db, context, {
      action: 'payroll.reverse',
      entityType: 'payroll_run',
      entityId: run.id,
      summary: `عكس مسير رواتب ${run.runNo}`,
      after: run,
      metadata: { reversalEntryId: run.reversalEntryId },
    });
    return json(run);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'payroll.reverse');
  }
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                             */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/employees` or `GET /api/accounting/payroll[/:id]`. */
export async function onRequestGet(context: AccountingContext): Promise<Response> {
  if (anchorOf(context) === 'payroll') return onRequestPayrollGet(context);
  const path = parsePath(context, 'employees');
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleEmployeesList(context);
}

/** `POST /api/accounting/employees` or payroll POST routes. */
export async function onRequestPost(context: AccountingContext): Promise<Response> {
  if (anchorOf(context) === 'payroll') return onRequestPayrollCreate(context);
  const path = parsePath(context, 'employees');
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleEmployeesCreate(context);
}

/** `PATCH /api/accounting/employees/:id`. */
export async function onRequestPatch(context: AccountingContext): Promise<Response> {
  if (anchorOf(context) === 'payroll') return fail('NOT_FOUND', 404, 'Not found');
  return handleEmployeesUpdate(context);
}

/** `DELETE /api/accounting/employees/:id` or `DELETE /api/accounting/payroll/:id`. */
export async function onRequestDelete(context: AccountingContext): Promise<Response> {
  if (anchorOf(context) === 'payroll') return onRequestPayrollDelete(context);
  return handleEmployeesDelete(context);
}

/** `GET /api/accounting/employees?includeInactive=1` — list employees. */
export async function onRequestEmployeesGet(context: AccountingContext): Promise<Response> {
  const path = parsePath(context, 'employees');
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleEmployeesList(context);
}

/** `POST /api/accounting/employees` — create an employee. */
export async function onRequestEmployeesCreate(context: AccountingContext): Promise<Response> {
  return handleEmployeesCreate(context);
}

/** Alias of {@link onRequestEmployeesCreate} (POST naming). */
export async function onRequestEmployeesPost(context: AccountingContext): Promise<Response> {
  return handleEmployeesCreate(context);
}

/** `PATCH /api/accounting/employees/:id` — partial update / archive. */
export async function onRequestEmployeesPatch(context: AccountingContext): Promise<Response> {
  return handleEmployeesUpdate(context);
}

/** `DELETE /api/accounting/employees/:id` — hard delete when unused. */
export async function onRequestEmployeesDelete(context: AccountingContext): Promise<Response> {
  return handleEmployeesDelete(context);
}

/** `GET /api/accounting/payroll?period=&status=&limit=` — list runs. */
export async function onRequestPayrollList(context: AccountingContext): Promise<Response> {
  return handlePayrollList(context);
}

/** `GET /api/accounting/payroll[/:id]` — run detail (or list without id). */
export async function onRequestPayrollGet(context: AccountingContext): Promise<Response> {
  const path = parsePath(context, 'payroll');
  if (path.hasId) {
    if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
    if (path.id === null) return fail('PAYROLL_NOT_FOUND', 404, 'Payroll run not found');
    return handlePayrollDetail(context, path.id);
  }
  return handlePayrollList(context);
}

/**
 * `POST /api/accounting/payroll` — create a draft run. Also dispatches
 * `/:id/post` and `/:id/reverse` when the path carries those suffixes.
 */
export async function onRequestPayrollCreate(context: AccountingContext): Promise<Response> {
  const path = parsePath(context, 'payroll');
  if (path.suffix === 'post') return handlePayrollPost(context, path);
  if (path.suffix === 'reverse') return handlePayrollReverse(context, path);
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handlePayrollCreate(context);
}

/** `DELETE /api/accounting/payroll/:id` — delete a draft run. */
export async function onRequestPayrollDelete(context: AccountingContext): Promise<Response> {
  return handlePayrollDelete(context, parsePath(context, 'payroll'));
}

/** `POST /api/accounting/payroll/:id/post` — post a draft run. */
export async function onRequestPayrollPost(context: AccountingContext): Promise<Response> {
  return handlePayrollPost(context, parsePath(context, 'payroll'));
}

/** `POST /api/accounting/payroll/:id/reverse` — reverse a posted run. */
export async function onRequestPayrollReverse(context: AccountingContext): Promise<Response> {
  return handlePayrollReverse(context, parsePath(context, 'payroll'));
}

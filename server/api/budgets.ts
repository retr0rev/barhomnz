/**
 * Accounting — Budgets API (v5.0 advanced suite, design §6).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/accounting/budgets?year=YYYY&asOf=YYYY-MM-DD` → BudgetDto[]
 * - `GET    /api/accounting/budgets/:id?asOf=YYYY-MM-DD`       → BudgetDto
 * - `POST   /api/accounting/budgets`                           → 201 BudgetDto
 * - `PATCH  /api/accounting/budgets/:id`                       → BudgetDto
 * - `DELETE /api/accounting/budgets/:id`                       → `{ deleted: id }`
 *
 * Budget actuals are computed from active journal lines
 * (`voided_by_entry_id IS NULL` AND `reverses_entry_id IS NULL`) on
 * revenue/expense accounts for `YYYY-01-01 .. min(asOf, today, YYYY-12-31)`
 * (store timezone). Closing entries (`source_type = 'closing_entry'`) are
 * excluded. Revenue actual is net credit − debit (returns/discounts reduce
 * it); expense actual is net debit − credit.
 *
 * `varianceUsdCents = actualUsdCents - amountUsdCents` for both account
 * types: for expenses a positive variance is over budget (unfavorable); for
 * revenue a positive variance is above target (favorable). The `type` field
 * lets the UI colour it. `utilizationBp` is `actual / budget * 10000`
 * rounded, or `null` when the budget amount is zero.
 *
 * Error codes:
 * - `422 VALIDATION_ERROR` (`details: {field, reason}`) malformed payload/query
 * - `409 BUDGET_EXISTS` duplicate (fiscal_year, name)
 * - `404 BUDGET_NOT_FOUND`
 */
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { isRealCalendarDate } from '../../shared/v4-accounting';
import { todayStoreDate, withTransaction } from '../accounting/posting';

export interface AccountingBudgetsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingBudgetsContext {
  request: Request;
  env: AccountingBudgetsEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface BudgetLineDto {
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

export interface BudgetDto {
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

interface BudgetRow {
  id: number;
  fiscal_year: number;
  name: string;
  note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface BudgetLineDbRow {
  id: number;
  budget_id: number;
  account_id: number;
  amount_usd_cents: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
}

interface ActualRow {
  account_id: number;
  account_type: string;
  revenue_usd_cents: number;
  expense_usd_cents: number;
}

interface ParsedBudgetLine {
  accountId: number;
  amountUsdCents: number;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BUDGET_SELECT = `
  SELECT id, fiscal_year, name, note, created_by, created_at, updated_at
    FROM budgets`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isPositiveIntNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeIntNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON'),
    };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON'),
    };
  }
}

interface ResourcePath {
  id: number | null;
  hasId: boolean;
  suffix: string | null;
}

function parseBudgetPath(context: AccountingBudgetsContext): ResourcePath {
  const params = context.params ?? {};
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const anchor = segments.indexOf('budgets');
  let rest = anchor >= 0 ? segments.slice(anchor + 1) : [];
  if (rest.length === 0 && typeof params.rest === 'string' && params.rest.trim() !== '') {
    rest = params.rest.split('/').filter((part) => part.length > 0);
  }
  let id = parsePositiveInt(params.id);
  let hasId = id !== null;
  let suffix: string | null = null;
  if (rest.length > 0) {
    hasId = true;
    if (id === null) id = parsePositiveInt(rest[0]);
    if (rest.length >= 2) suffix = rest[1];
  }
  return { id, hasId, suffix };
}

function actorUsername(context: AccountingBudgetsContext): string | null {
  const actor = context.data?.actor;
  if (!actor) return null;
  const withUsername = actor as Actor & { username?: string | null };
  const raw = withUsername.username ?? withUsername.email;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/* ------------------------------------------------------------------ */
/* Year / date parsing                                                 */
/* ------------------------------------------------------------------ */

type ParsedYear =
  | { ok: true; value: number | null }
  | { ok: false; response: Response };

function parseYearInput(value: unknown, field: string): ParsedYear {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return { ok: true, value: null };
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, response: validationError(field, `${field} must be a year between 1900 and 9999`) };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1900 || parsed > 9999) {
      return { ok: false, response: validationError(field, `${field} must be a year between 1900 and 9999`) };
    }
    return { ok: true, value: parsed };
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1900 || value > 9999) {
      return { ok: false, response: validationError(field, `${field} must be a year between 1900 and 9999`) };
    }
    return { ok: true, value };
  }
  return {
    ok: false,
    response: validationError(field, `${field} must be a year between 1900 and 9999`),
  };
}

function parseAsOfValue(
  raw: string | null,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!DATE_PATTERN.test(trimmed) || !isRealCalendarDate(trimmed)) {
    return {
      ok: false,
      response: validationError('asOf', 'asOf must be a YYYY-MM-DD calendar date'),
    };
  }
  return { ok: true, value: trimmed };
}

function actualRange(
  year: number,
  today: string,
  asOf: string | null,
): { from: string; to: string } {
  const from = `${String(year).padStart(4, '0')}-01-01`;
  const yearEnd = `${String(year).padStart(4, '0')}-12-31`;
  let to = yearEnd;
  if (today < to) to = today;
  if (asOf !== null && asOf < to) to = asOf;
  return { from, to };
}

/* ------------------------------------------------------------------ */
/* Actuals + DTO loading                                               */
/* ------------------------------------------------------------------ */

async function loadActuals(
  db: DatabaseHandle,
  from: string,
  to: string,
): Promise<Map<number, { type: 'revenue' | 'expense'; actualUsdCents: number }>> {
  const map = new Map<number, { type: 'revenue' | 'expense'; actualUsdCents: number }>();
  if (from > to) return map;
  const { results } = await db
    .prepare(
      `SELECT l.account_id AS account_id, a.type AS account_type,
              COALESCE(SUM(CASE WHEN a.type = 'revenue'
                                THEN l.credit_usd_cents - l.debit_usd_cents
                                ELSE 0 END), 0) AS revenue_usd_cents,
              COALESCE(SUM(CASE WHEN a.type = 'expense'
                                THEN l.debit_usd_cents - l.credit_usd_cents
                                ELSE 0 END), 0) AS expense_usd_cents
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL
          AND e.reverses_entry_id IS NULL
          AND COALESCE(e.source_type, '') <> 'closing_entry'
          AND e.entry_date >= ? AND e.entry_date <= ?
          AND a.type IN ('revenue', 'expense')
        GROUP BY l.account_id`,
    )
    .bind(from, to)
    .all<ActualRow>();
  for (const row of results) {
    const type: 'revenue' | 'expense' = row.account_type === 'revenue' ? 'revenue' : 'expense';
    const actualUsdCents =
      type === 'revenue'
        ? Number(row.revenue_usd_cents ?? 0)
        : Number(row.expense_usd_cents ?? 0);
    map.set(Number(row.account_id), { type, actualUsdCents });
  }
  return map;
}

function toBudgetLineDto(
  row: BudgetLineDbRow,
  actuals: Map<number, { type: 'revenue' | 'expense'; actualUsdCents: number }>,
): BudgetLineDto {
  const type: 'revenue' | 'expense' = row.type === 'revenue' ? 'revenue' : 'expense';
  const actualFromLedger = actuals.get(Number(row.account_id));
  const actualUsdCents = actualFromLedger?.actualUsdCents ?? 0;
  const amountUsdCents = Number(row.amount_usd_cents ?? 0);
  const varianceUsdCents = actualUsdCents - amountUsdCents;
  const utilizationBp =
    amountUsdCents > 0 ? Math.round((actualUsdCents / amountUsdCents) * 10000) : null;
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    code: row.code,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    type,
    amountUsdCents,
    actualUsdCents,
    varianceUsdCents,
    utilizationBp,
  };
}

async function loadLinesForBudgets(
  db: DatabaseHandle,
  budgetIds: number[],
): Promise<Map<number, BudgetLineDbRow[]>> {
  const byBudget = new Map<number, BudgetLineDbRow[]>();
  if (budgetIds.length === 0) return byBudget;
  for (let index = 0; index < budgetIds.length; index += 80) {
    const chunk = budgetIds.slice(index, index + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT bl.id, bl.budget_id, bl.account_id, bl.amount_usd_cents,
                a.code, a.name_ar, a.name_en, a.type
           FROM budget_lines bl
           JOIN accounts a ON a.id = bl.account_id
          WHERE bl.budget_id IN (${placeholders})
          ORDER BY a.code COLLATE NOCASE ASC, bl.id ASC`,
      )
      .bind(...chunk)
      .all<BudgetLineDbRow>();
    for (const row of results) {
      const budgetId = Number(row.budget_id);
      const list = byBudget.get(budgetId);
      if (list) list.push(row);
      else byBudget.set(budgetId, [row]);
    }
  }
  return byBudget;
}

async function buildBudgetDtos(
  db: DatabaseHandle,
  rows: BudgetRow[],
  actualsByYear: Map<number, Map<number, { type: 'revenue' | 'expense'; actualUsdCents: number }>>,
): Promise<BudgetDto[]> {
  const linesByBudget = await loadLinesForBudgets(
    db,
    rows.map((row) => Number(row.id)),
  );
  return rows.map((row) => {
    const year = Number(row.fiscal_year);
    const actuals = actualsByYear.get(year) ?? new Map();
    const lines = (linesByBudget.get(Number(row.id)) ?? []).map((line) =>
      toBudgetLineDto(line, actuals),
    );
    let totalBudgetUsdCents = 0;
    let totalActualUsdCents = 0;
    for (const line of lines) {
      totalBudgetUsdCents += line.amountUsdCents;
      totalActualUsdCents += line.actualUsdCents;
    }
    return {
      id: Number(row.id),
      fiscalYear: year,
      name: row.name,
      note: row.note ?? null,
      createdBy: row.created_by ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lines,
      totalBudgetUsdCents,
      totalActualUsdCents,
    };
  });
}

async function loadBudgetRow(db: DatabaseHandle, id: number): Promise<BudgetRow | null> {
  return db
    .prepare(`${BUDGET_SELECT} WHERE id = ?`)
    .bind(id)
    .first<BudgetRow>();
}

async function loadSingleBudgetDto(
  db: DatabaseHandle,
  id: number,
  asOf: string | null = null,
): Promise<BudgetDto | null> {
  const row = await loadBudgetRow(db, id);
  if (!row) return null;
  const today = await todayStoreDate(db);
  const range = actualRange(Number(row.fiscal_year), today, asOf);
  const actuals = await loadActuals(db, range.from, range.to);
  const byYear = new Map<number, Map<number, { type: 'revenue' | 'expense'; actualUsdCents: number }>>();
  byYear.set(Number(row.fiscal_year), actuals);
  const dtos = await buildBudgetDtos(db, [row], byYear);
  return dtos[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

async function budgetNameTaken(
  db: DatabaseHandle,
  year: number,
  name: string,
  excludeId?: number,
): Promise<boolean> {
  const row =
    excludeId === undefined
      ? await db
          .prepare('SELECT id FROM budgets WHERE fiscal_year = ? AND name = ?')
          .bind(year, name)
          .first<{ id: number }>()
      : await db
          .prepare('SELECT id FROM budgets WHERE fiscal_year = ? AND name = ? AND id <> ?')
          .bind(year, name, excludeId)
          .first<{ id: number }>();
  return row !== null;
}

function isUniqueBudgetNameError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message) && /budgets/i.test(message);
}

async function parseBudgetLines(
  db: DatabaseHandle,
  rawLines: unknown,
): Promise<{ ok: true; lines: ParsedBudgetLine[] } | { ok: false; response: Response }> {
  if (!Array.isArray(rawLines)) {
    return { ok: false, response: validationError('lines', 'lines must be an array') };
  }
  const seen = new Set<number>();
  const parsed: ParsedBudgetLine[] = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index];
    if (!isPlainObject(raw)) {
      return {
        ok: false,
        response: validationError(`lines[${index}]`, 'line must be an object'),
      };
    }
    if (!isPositiveIntNumber(raw.accountId)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].accountId`,
          'accountId must be a positive integer',
        ),
      };
    }
    if (seen.has(raw.accountId)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].accountId`,
          'accountId must be unique within a budget',
        ),
      };
    }
    seen.add(raw.accountId);
    if (!isNonNegativeIntNumber(raw.amountUsdCents)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].amountUsdCents`,
          'amountUsdCents must be a non-negative safe integer',
        ),
      };
    }
    parsed.push({
      accountId: raw.accountId,
      amountUsdCents: raw.amountUsdCents,
    });
  }

  for (let index = 0; index < parsed.length; index += 1) {
    const line = parsed[index];
    const account = await db
      .prepare('SELECT id, type, active, is_group FROM accounts WHERE id = ?')
      .bind(line.accountId)
      .first<{ id: number; type: string; active: number; is_group: number }>();
    if (!account) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].accountId`,
          'account does not exist',
        ),
      };
    }
    if (Number(account.is_group) === 1) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].accountId`,
          'account is a group account and cannot be budgeted',
        ),
      };
    }
    if (Number(account.active) !== 1) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].accountId`,
          'account is inactive',
        ),
      };
    }
    if (account.type !== 'revenue' && account.type !== 'expense') {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].accountId`,
          'account type must be revenue or expense',
        ),
      };
    }
  }

  return { ok: true, lines: parsed };
}

/* ------------------------------------------------------------------ */
/* GET list / detail                                                   */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingBudgetsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const yearParsed = parseYearInput(url.searchParams.get('year'), 'year');
  if (!yearParsed.ok) return yearParsed.response;
  const asOfParsed = parseAsOfValue(url.searchParams.get('asOf'));
  if (!asOfParsed.ok) return asOfParsed.response;

  const today = await todayStoreDate(db);
  const year = yearParsed.value ?? Number(today.slice(0, 4));
  const range = actualRange(year, today, asOfParsed.value);
  const actuals = await loadActuals(db, range.from, range.to);
  const byYear = new Map<number, Map<number, { type: 'revenue' | 'expense'; actualUsdCents: number }>>();
  byYear.set(year, actuals);

  const { results } = await db
    .prepare(`${BUDGET_SELECT} WHERE fiscal_year = ? ORDER BY id ASC`)
    .bind(year)
    .all<BudgetRow>();
  const dtos = await buildBudgetDtos(db, results, byYear);
  return json(dtos);
}

/* ------------------------------------------------------------------ */
/* POST create                                                         */
/* ------------------------------------------------------------------ */

async function handleCreate(context: AccountingBudgetsContext): Promise<Response> {
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;

  const yearParsed = parseYearInput(body.year, 'year');
  if (!yearParsed.ok) return yearParsed.response;
  if (yearParsed.value === null) {
    return validationError('year', 'year is required');
  }
  const year = yearParsed.value;

  if (typeof body.name !== 'string') return validationError('name', 'name is required');
  const name = body.name.trim();
  if (name.length < 1 || name.length > 120) {
    return validationError('name', 'name must be 1 to 120 characters');
  }

  let note: string | null = null;
  if (hasOwn(body, 'note') && body.note !== null && body.note !== undefined) {
    if (typeof body.note !== 'string') {
      return validationError('note', 'note must be a string or null');
    }
    const trimmed = body.note.trim();
    if (trimmed.length > 1000) {
      return validationError('note', 'note must be at most 1000 characters');
    }
    note = trimmed.length > 0 ? trimmed : null;
  }

  const db = dbFromEnv(context.env);
  const linesParsed = await parseBudgetLines(db, body.lines);
  if (!linesParsed.ok) return linesParsed.response;
  const lines = linesParsed.lines;

  if (await budgetNameTaken(db, year, name)) {
    return fail('BUDGET_EXISTS', 409, 'A budget with this name already exists for the year', {
      year,
      name,
    });
  }

  const createdBy = actorUsername(context);
  let createdId: number;
  try {
    createdId = await withTransaction(db, async () => {
      const insert = await db
        .prepare(
          `INSERT INTO budgets (fiscal_year, name, note, created_by)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(year, name, note, createdBy)
        .run();
      const id = Number(insert.meta.last_row_id);
      for (const line of lines) {
        await db
          .prepare(
            `INSERT INTO budget_lines (budget_id, account_id, amount_usd_cents)
             VALUES (?, ?, ?)`,
          )
          .bind(id, line.accountId, line.amountUsdCents)
          .run();
      }
      return id;
    });
  } catch (err) {
    if (isUniqueBudgetNameError(err)) {
      return fail('BUDGET_EXISTS', 409, 'A budget with this name already exists for the year', {
        year,
        name,
      });
    }
    console.error('budget create failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create budget');
  }

  const dto = await loadSingleBudgetDto(db, createdId);
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to load created budget');

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'budget.create',
    entityType: 'budget',
    entityId: String(dto.id),
    summary: `إنشاء موازنة ${dto.name} (${dto.fiscalYear})`,
    after: dto,
    metadata: { createdBy },
  });

  return json(dto, 201);
}

/* ------------------------------------------------------------------ */
/* PATCH update                                                        */
/* ------------------------------------------------------------------ */

async function handlePatch(context: AccountingBudgetsContext): Promise<Response> {
  const path = parseBudgetPath(context);
  if (path.id === null || path.suffix !== null) {
    return fail('BUDGET_NOT_FOUND', 404, 'Budget not found');
  }
  const id = path.id;

  const db = dbFromEnv(context.env);
  const existing = await loadBudgetRow(db, id);
  if (!existing) {
    return fail('BUDGET_NOT_FOUND', 404, 'Budget not found', { budgetId: id });
  }

  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;

  let nextName = existing.name;
  let nextNote = existing.note ?? null;
  let lines: ParsedBudgetLine[] | null = null;

  const nameRequested = hasOwn(body, 'name');
  if (nameRequested) {
    if (typeof body.name !== 'string') return validationError('name', 'name must be a string');
    const trimmed = body.name.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      return validationError('name', 'name must be 1 to 120 characters');
    }
    nextName = trimmed;
  }

  const noteRequested = hasOwn(body, 'note');
  if (noteRequested) {
    if (body.note === null || body.note === undefined) {
      nextNote = null;
    } else if (typeof body.note !== 'string') {
      return validationError('note', 'note must be a string or null');
    } else {
      const trimmed = body.note.trim();
      if (trimmed.length > 1000) {
        return validationError('note', 'note must be at most 1000 characters');
      }
      nextNote = trimmed.length > 0 ? trimmed : null;
    }
  }

  const linesRequested = hasOwn(body, 'lines');
  if (linesRequested) {
    const linesParsed = await parseBudgetLines(db, body.lines);
    if (!linesParsed.ok) return linesParsed.response;
    lines = linesParsed.lines;
  }

  const nameChanged = nextName !== existing.name;
  if (!nameChanged && !noteRequested && !linesRequested) {
    const dto = await loadSingleBudgetDto(db, id);
    if (!dto) return fail('BUDGET_NOT_FOUND', 404, 'Budget not found', { budgetId: id });
    return json(dto);
  }

  if (nameChanged) {
    if (await budgetNameTaken(db, Number(existing.fiscal_year), nextName, id)) {
      return fail('BUDGET_EXISTS', 409, 'A budget with this name already exists for the year', {
        year: Number(existing.fiscal_year),
        name: nextName,
      });
    }
  }

  try {
    await withTransaction(db, async () => {
      await db
        .prepare(
          `UPDATE budgets
              SET name = ?, note = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(nextName, nextNote, id)
        .run();
      if (lines !== null) {
        await db.prepare('DELETE FROM budget_lines WHERE budget_id = ?').bind(id).run();
        for (const line of lines) {
          await db
            .prepare(
              `INSERT INTO budget_lines (budget_id, account_id, amount_usd_cents)
               VALUES (?, ?, ?)`,
            )
            .bind(id, line.accountId, line.amountUsdCents)
            .run();
        }
      }
    });
  } catch (err) {
    if (isUniqueBudgetNameError(err)) {
      return fail('BUDGET_EXISTS', 409, 'A budget with this name already exists for the year', {
        year: Number(existing.fiscal_year),
        name: nextName,
      });
    }
    console.error('budget update failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update budget');
  }

  const updated = await loadSingleBudgetDto(db, id);
  if (!updated) return fail('BUDGET_NOT_FOUND', 404, 'Budget not found', { budgetId: id });

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'budget.update',
    entityType: 'budget',
    entityId: String(id),
    summary: `تعديل موازنة ${updated.name} (${updated.fiscalYear})`,
    before: existing,
    after: updated,
  });

  return json(updated);
}

/* ------------------------------------------------------------------ */
/* DELETE                                                              */
/* ------------------------------------------------------------------ */

async function handleDelete(context: AccountingBudgetsContext): Promise<Response> {
  const path = parseBudgetPath(context);
  if (path.id === null || path.suffix !== null) {
    return fail('BUDGET_NOT_FOUND', 404, 'Budget not found');
  }
  const id = path.id;

  const db = dbFromEnv(context.env);
  const existing = await loadBudgetRow(db, id);
  if (!existing) {
    return fail('BUDGET_NOT_FOUND', 404, 'Budget not found', { budgetId: id });
  }

  try {
    await withTransaction(db, async () => {
      await db.prepare('DELETE FROM budget_lines WHERE budget_id = ?').bind(id).run();
      await db.prepare('DELETE FROM budgets WHERE id = ?').bind(id).run();
    });
  } catch (err) {
    console.error('budget delete failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete budget');
  }

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'budget.delete',
    entityType: 'budget',
    entityId: String(id),
    summary: `حذف موازنة ${existing.name} (${existing.fiscal_year})`,
    before: existing,
    after: null,
  });

  return json({ deleted: id });
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                             */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/budgets` (list) or `/api/accounting/budgets/:id`. */
export async function onRequestGet(context: AccountingBudgetsContext): Promise<Response> {
  const path = parseBudgetPath(context);
  if (path.hasId) {
    if (path.id === null || path.suffix !== null) {
      return fail('BUDGET_NOT_FOUND', 404, 'Budget not found');
    }
    const url = new URL(context.request.url);
    const asOfParsed = parseAsOfValue(url.searchParams.get('asOf'));
    if (!asOfParsed.ok) return asOfParsed.response;
    const db = dbFromEnv(context.env);
    const dto = await loadSingleBudgetDto(db, path.id, asOfParsed.value);
    if (!dto) return fail('BUDGET_NOT_FOUND', 404, 'Budget not found', { budgetId: path.id });
    return json(dto);
  }
  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  return handleList(context);
}

/** `POST /api/accounting/budgets`. */
export async function onRequestPost(context: AccountingBudgetsContext): Promise<Response> {
  const path = parseBudgetPath(context);
  if (path.hasId || path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  return handleCreate(context);
}

/** `PATCH /api/accounting/budgets/:id`. */
export async function onRequestPatch(context: AccountingBudgetsContext): Promise<Response> {
  return handlePatch(context);
}

/** `DELETE /api/accounting/budgets/:id`. */
export async function onRequestDelete(context: AccountingBudgetsContext): Promise<Response> {
  return handleDelete(context);
}

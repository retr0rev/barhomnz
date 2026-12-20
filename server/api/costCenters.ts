/**
 * Accounting — Cost centers API (v5.0 advanced suite, design §6).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/accounting/cost-centers?includeInactive=1` → CostCenterDto[]
 * - `GET    /api/accounting/cost-centers/report?from=&to=`  → CostCenterReportDto
 * - `POST   /api/accounting/cost-centers`                  → 201 CostCenterDto
 * - `PATCH  /api/accounting/cost-centers/:id`              → CostCenterDto
 * - `DELETE /api/accounting/cost-centers/:id`              → `{ deleted: id }`
 *
 * The report sums active journal entries only (`voided_by_entry_id IS NULL`
 * AND `reverses_entry_id IS NULL`) on revenue/expense accounts within
 * `[from, to]` (defaults: month start .. today, store timezone). Rows are
 * grouped by `journal_lines.cost_center_id`; lines without a cost center are
 * reported as an unassigned row (`costCenterId: null`, code `null`,
 * `nameAr: 'غير محدد'`). Totals are the sum of every row.
 *
 * Error codes:
 * - `422 VALIDATION_ERROR` (`details: {field, reason}`) malformed payload/query
 * - `409 COST_CENTER_CODE_TAKEN` duplicate code (case-insensitive)
 * - `404 COST_CENTER_NOT_FOUND`
 * - `409 COST_CENTER_IN_USE` delete while journal lines or vouchers reference
 *   the cost center
 */
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { isRealCalendarDate } from '../../shared/v4-accounting';
import { syncAccounting, todayStoreDate } from '../accounting/posting';

export interface AccountingCostCentersEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingCostCentersContext {
  request: Request;
  env: AccountingCostCentersEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface CostCenterDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CostCenterReportRowDto {
  costCenterId: number | null;
  code: string | null;
  nameAr: string;
  nameEn: string;
  revenueUsdCents: number;
  expenseUsdCents: number;
  netUsdCents: number;
  linesCount: number;
}

export interface CostCenterReportDto {
  from: string;
  to: string;
  rows: CostCenterReportRowDto[];
  totals: {
    revenueUsdCents: number;
    expenseUsdCents: number;
    netUsdCents: number;
  };
}

interface CostCenterRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  active: number;
  created_at: string;
  updated_at: string;
}

interface CostCenterReportDbRow {
  cost_center_id: number | null;
  code: string | null;
  name_ar: string | null;
  name_en: string | null;
  revenue_usd_cents: number;
  expense_usd_cents: number;
  lines_count: number;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const COST_CENTER_SELECT = `
  SELECT id, code, name_ar, name_en, active, created_at, updated_at
    FROM cost_centers`;

const UNASSIGNED_NAME_AR = 'غير محدد';
const UNASSIGNED_NAME_EN = 'Unassigned';

function toDto(row: CostCenterRow): CostCenterDto {
  return {
    id: Number(row.id),
    code: row.code,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    active: Number(row.active) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function fetchCostCenterDto(
  db: DatabaseHandle,
  id: number,
): Promise<CostCenterDto | null> {
  const row = await db
    .prepare(`${COST_CENTER_SELECT} WHERE id = ?`)
    .bind(id)
    .first<CostCenterRow>();
  return row ? toDto(row) : null;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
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

function parseCostCenterPath(context: AccountingCostCentersContext): ResourcePath {
  const params = context.params ?? {};
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const anchor = segments.indexOf('cost-centers');
  let rest = anchor >= 0 ? segments.slice(anchor + 1) : [];
  if (rest.length === 0 && typeof params.rest === 'string' && params.rest.trim() !== '') {
    rest = params.rest.split('/').filter((part) => part.length > 0);
  }
  if (rest.length > 0 && rest[0] === 'report') {
    return { id: null, hasId: false, suffix: 'report' };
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

function actorUsername(context: AccountingCostCentersContext): string | null {
  const actor = context.data?.actor;
  if (!actor) return null;
  const withUsername = actor as Actor & { username?: string | null };
  const raw = withUsername.username ?? withUsername.email;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function codeTaken(
  db: DatabaseHandle,
  code: string,
  excludeId?: number,
): Promise<boolean> {
  const row =
    excludeId === undefined
      ? await db
          .prepare('SELECT id FROM cost_centers WHERE code = ? COLLATE NOCASE')
          .bind(code)
          .first<{ id: number }>()
      : await db
          .prepare('SELECT id FROM cost_centers WHERE code = ? COLLATE NOCASE AND id <> ?')
          .bind(code, excludeId)
          .first<{ id: number }>();
  return row !== null;
}

function isUniqueCodeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message) && /cost_centers\.code/i.test(message);
}

/* ------------------------------------------------------------------ */
/* GET list + detail                                                   */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingCostCentersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const rawInclude = (url.searchParams.get('includeInactive') ?? '').trim().toLowerCase();
  let where = ' WHERE active = 1';
  if (rawInclude === '' || rawInclude === '0' || rawInclude === 'false') {
    where = ' WHERE active = 1';
  } else if (rawInclude === '1' || rawInclude === 'true') {
    where = '';
  } else {
    return validationError('includeInactive', 'includeInactive must be 0 or 1');
  }
  const { results } = await db
    .prepare(`${COST_CENTER_SELECT}${where} ORDER BY code COLLATE NOCASE ASC, id ASC`)
    .bind()
    .all<CostCenterRow>();
  return json(results.map(toDto));
}

async function handleGetOne(
  context: AccountingCostCentersContext,
  id: number,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const dto = await fetchCostCenterDto(db, id);
  if (!dto) return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found', { costCenterId: id });
  return json(dto);
}

/* ------------------------------------------------------------------ */
/* POST create                                                         */
/* ------------------------------------------------------------------ */

async function handleCreate(context: AccountingCostCentersContext): Promise<Response> {
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;

  if (typeof body.code !== 'string') return validationError('code', 'code is required');
  const code = body.code.trim();
  if (code.length < 1 || code.length > 40) {
    return validationError('code', 'code must be 1 to 40 characters');
  }

  if (typeof body.nameAr !== 'string') return validationError('nameAr', 'nameAr is required');
  const nameAr = body.nameAr.trim();
  if (nameAr.length < 1 || nameAr.length > 120) {
    return validationError('nameAr', 'nameAr must be 1 to 120 characters');
  }

  if (typeof body.nameEn !== 'string') return validationError('nameEn', 'nameEn is required');
  const nameEn = body.nameEn.trim();
  if (nameEn.length < 1 || nameEn.length > 120) {
    return validationError('nameEn', 'nameEn must be 1 to 120 characters');
  }

  let active = true;
  if (hasOwn(body, 'active') && body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      return validationError('active', 'active must be a boolean');
    }
    active = body.active;
  }

  const db = dbFromEnv(context.env);
  if (await codeTaken(db, code)) {
    return fail('COST_CENTER_CODE_TAKEN', 409, 'Cost center code is already in use', { code });
  }

  let insertedId: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO cost_centers (code, name_ar, name_en, active)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(code, nameAr, nameEn, active ? 1 : 0)
      .run();
    insertedId = Number(result.meta.last_row_id);
  } catch (err) {
    if (isUniqueCodeError(err)) {
      return fail('COST_CENTER_CODE_TAKEN', 409, 'Cost center code is already in use', { code });
    }
    console.error('cost center create failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create cost center');
  }

  const dto = await fetchCostCenterDto(db, insertedId);
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to load created cost center');

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'cost_center.create',
    entityType: 'cost_center',
    entityId: String(dto.id),
    summary: `إنشاء مركز تكلفة ${dto.code}`,
    after: dto,
    metadata: { createdBy: actorUsername(context) },
  });

  return json(dto, 201);
}

/* ------------------------------------------------------------------ */
/* PATCH update                                                        */
/* ------------------------------------------------------------------ */

async function handlePatch(context: AccountingCostCentersContext): Promise<Response> {
  const path = parseCostCenterPath(context);
  const id = path.id;
  if (id === null || path.suffix !== null) {
    return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchCostCenterDto(db, id);
  if (!existing) {
    return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found', { costCenterId: id });
  }

  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;

  let nextCode = existing.code;
  let nextNameAr = existing.nameAr;
  let nextNameEn = existing.nameEn;
  let nextActive = existing.active;

  const codeRequested = hasOwn(body, 'code');
  if (codeRequested) {
    if (typeof body.code !== 'string') return validationError('code', 'code must be a string');
    const trimmed = body.code.trim();
    if (trimmed.length < 1 || trimmed.length > 40) {
      return validationError('code', 'code must be 1 to 40 characters');
    }
    nextCode = trimmed;
  }

  const nameArRequested = hasOwn(body, 'nameAr');
  if (nameArRequested) {
    if (typeof body.nameAr !== 'string') {
      return validationError('nameAr', 'nameAr must be a string');
    }
    const trimmed = body.nameAr.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      return validationError('nameAr', 'nameAr must be 1 to 120 characters');
    }
    nextNameAr = trimmed;
  }

  const nameEnRequested = hasOwn(body, 'nameEn');
  if (nameEnRequested) {
    if (typeof body.nameEn !== 'string') {
      return validationError('nameEn', 'nameEn must be a string');
    }
    const trimmed = body.nameEn.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      return validationError('nameEn', 'nameEn must be 1 to 120 characters');
    }
    nextNameEn = trimmed;
  }

  const activeRequested = hasOwn(body, 'active');
  if (activeRequested) {
    if (typeof body.active !== 'boolean') {
      return validationError('active', 'active must be a boolean');
    }
    nextActive = body.active;
  }

  const codeChanged = codeRequested && nextCode !== existing.code;
  if (
    !codeChanged &&
    !nameArRequested &&
    !nameEnRequested &&
    !activeRequested
  ) {
    return json(existing);
  }

  if (codeChanged && (await codeTaken(db, nextCode, id))) {
    return fail('COST_CENTER_CODE_TAKEN', 409, 'Cost center code is already in use', {
      code: nextCode,
    });
  }

  try {
    await db
      .prepare(
        `UPDATE cost_centers
            SET code = ?, name_ar = ?, name_en = ?, active = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(nextCode, nextNameAr, nextNameEn, nextActive ? 1 : 0, id)
      .run();
  } catch (err) {
    if (isUniqueCodeError(err)) {
      return fail('COST_CENTER_CODE_TAKEN', 409, 'Cost center code is already in use', {
        code: nextCode,
      });
    }
    console.error('cost center update failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update cost center');
  }

  const updated = await fetchCostCenterDto(db, id);
  if (!updated) {
    return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found', { costCenterId: id });
  }

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'cost_center.update',
    entityType: 'cost_center',
    entityId: String(id),
    summary: `تعديل مركز تكلفة ${updated.code}`,
    before: existing,
    after: updated,
  });

  return json(updated);
}

/* ------------------------------------------------------------------ */
/* DELETE                                                              */
/* ------------------------------------------------------------------ */

async function handleDelete(context: AccountingCostCentersContext): Promise<Response> {
  const path = parseCostCenterPath(context);
  const id = path.id;
  if (id === null || path.suffix !== null) {
    return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchCostCenterDto(db, id);
  if (!existing) {
    return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found', { costCenterId: id });
  }

  const counts = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM journal_lines WHERE cost_center_id = ?) AS journal_lines,
              (SELECT COUNT(*) FROM vouchers WHERE cost_center_id = ?) AS vouchers`,
    )
    .bind(id, id)
    .first<{ journal_lines: number; vouchers: number }>();
  const journalLines = Number(counts?.journal_lines ?? 0);
  const vouchers = Number(counts?.vouchers ?? 0);
  if (journalLines > 0 || vouchers > 0) {
    return fail(
      'COST_CENTER_IN_USE',
      409,
      'Cost center is referenced and cannot be deleted',
      { costCenterId: id, journalLines, vouchers },
    );
  }

  try {
    await db.prepare('DELETE FROM cost_centers WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error('cost center delete failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete cost center');
  }

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'cost_center.delete',
    entityType: 'cost_center',
    entityId: String(id),
    summary: `حذف مركز تكلفة ${existing.code}`,
    before: existing,
    after: null,
  });

  return json({ deleted: id });
}

/* ------------------------------------------------------------------ */
/* GET report                                                          */
/* ------------------------------------------------------------------ */

function parseDateQueryParam(
  raw: string | null,
  field: string,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!DATE_PATTERN.test(trimmed) || !isRealCalendarDate(trimmed)) {
    return {
      ok: false,
      response: validationError(field, `${field} must be a YYYY-MM-DD calendar date`),
    };
  }
  return { ok: true, value: trimmed };
}

async function handleReport(context: AccountingCostCentersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const today = await todayStoreDate(db);
  const fromParsed = parseDateQueryParam(url.searchParams.get('from'), 'from');
  if (!fromParsed.ok) return fromParsed.response;
  const toParsed = parseDateQueryParam(url.searchParams.get('to'), 'to');
  if (!toParsed.ok) return toParsed.response;
  const from = fromParsed.value ?? `${today.slice(0, 7)}-01`;
  const to = toParsed.value ?? today;
  if (from > to) {
    return validationError('from', 'from must not be after to');
  }

  await syncAccounting(db);

  const { results } = await db
    .prepare(
      `SELECT l.cost_center_id AS cost_center_id,
              c.code AS code, c.name_ar AS name_ar, c.name_en AS name_en,
              COALESCE(SUM(CASE WHEN a.type = 'revenue'
                                THEN l.credit_usd_cents - l.debit_usd_cents
                                ELSE 0 END), 0) AS revenue_usd_cents,
              COALESCE(SUM(CASE WHEN a.type = 'expense'
                                THEN l.debit_usd_cents - l.credit_usd_cents
                                ELSE 0 END), 0) AS expense_usd_cents,
              COUNT(*) AS lines_count
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
         LEFT JOIN cost_centers c ON c.id = l.cost_center_id
        WHERE e.voided_by_entry_id IS NULL
          AND e.reverses_entry_id IS NULL
          AND e.entry_date >= ? AND e.entry_date <= ?
          AND a.type IN ('revenue', 'expense')
        GROUP BY l.cost_center_id
        ORDER BY CASE WHEN l.cost_center_id IS NULL THEN 1 ELSE 0 END ASC,
                 c.code COLLATE NOCASE ASC,
                 l.cost_center_id ASC`,
    )
    .bind(from, to)
    .all<CostCenterReportDbRow>();

  const rows: CostCenterReportRowDto[] = results.map((row) => {
    const revenueUsdCents = Number(row.revenue_usd_cents ?? 0);
    const expenseUsdCents = Number(row.expense_usd_cents ?? 0);
    const costCenterId =
      row.cost_center_id === null || row.cost_center_id === undefined
        ? null
        : Number(row.cost_center_id);
    const isUnassigned = costCenterId === null;
    return {
      costCenterId,
      code: isUnassigned ? null : row.code ?? null,
      nameAr: isUnassigned ? UNASSIGNED_NAME_AR : row.name_ar ?? '',
      nameEn: isUnassigned ? UNASSIGNED_NAME_EN : row.name_en ?? '',
      revenueUsdCents,
      expenseUsdCents,
      netUsdCents: revenueUsdCents - expenseUsdCents,
      linesCount: Number(row.lines_count ?? 0),
    };
  });

  let totalRevenue = 0;
  let totalExpense = 0;
  for (const row of rows) {
    totalRevenue += row.revenueUsdCents;
    totalExpense += row.expenseUsdCents;
  }

  const report: CostCenterReportDto = {
    from,
    to,
    rows,
    totals: {
      revenueUsdCents: totalRevenue,
      expenseUsdCents: totalExpense,
      netUsdCents: totalRevenue - totalExpense,
    },
  };
  return json(report);
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                             */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/cost-centers` (list), `/report` or `/:id`. */
export async function onRequestGet(context: AccountingCostCentersContext): Promise<Response> {
  const path = parseCostCenterPath(context);
  if (path.suffix === 'report') return handleReport(context);
  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  if (path.hasId) {
    if (path.id === null) {
      return fail('COST_CENTER_NOT_FOUND', 404, 'Cost center not found');
    }
    return handleGetOne(context, path.id);
  }
  return handleList(context);
}

/** `GET /api/accounting/cost-centers/report?from=&to=`. */
export async function onRequestReport(context: AccountingCostCentersContext): Promise<Response> {
  return handleReport(context);
}

/** `POST /api/accounting/cost-centers`. */
export async function onRequestPost(context: AccountingCostCentersContext): Promise<Response> {
  const path = parseCostCenterPath(context);
  if (path.hasId || path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  return handleCreate(context);
}

/** `PATCH /api/accounting/cost-centers/:id`. */
export async function onRequestPatch(context: AccountingCostCentersContext): Promise<Response> {
  return handlePatch(context);
}

/** `DELETE /api/accounting/cost-centers/:id`. */
export async function onRequestDelete(context: AccountingCostCentersContext): Promise<Response> {
  return handleDelete(context);
}

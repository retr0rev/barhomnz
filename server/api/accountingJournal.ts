/**
 * Accounting — Journal API (v4, CONTRACT Part B "Journal").
 *
 * Routes (wired in server/routes.mjs):
 * - `GET  /api/accounting/journal?...`          → { total, limit, offset, entries }
 * - `GET  /api/accounting/journal/:id`          → JournalEntryDto
 * - `POST /api/accounting/journal`              → 201 JournalEntryDto (manual)
 * - `POST /api/accounting/journal/:id/reverse`  → 201 JournalEntryDto (reversal)
 *
 * GET handlers call `syncAccounting(db)` first so the auto-posting backfill
 * runs before any list/detail read. `voided` entries and reversal entries
 * stay visible in the journal (with `voidedByEntryId` / `isReversal`);
 * reports only sum entries where `voided_by_entry_id IS NULL`.
 * Creating an entry with a line on a group account surfaces the posting
 * engine's `422 ACCOUNT_IS_GROUP` error envelope.
 */
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { periodLockGuard } from './_lib/accountingExtras';
import {
  createJournalEntry,
  reverseEntry,
  syncAccounting,
  type PostingLineInput,
} from '../accounting/posting';

export interface AccountingJournalEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingJournalContext {
  request: Request;
  env: AccountingJournalEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface JournalLineDto {
  id: number;
  entryId: number;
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
  costCenterId: number | null;
  costCenterCode: string | null;
  costCenterNameAr: string | null;
  costCenterNameEn: string | null;
}

export interface JournalEntryDto {
  id: number;
  entryNo: string;
  entryDate: string;
  description: string;
  note: string | null;
  sourceType: string | null;
  sourceId: number | null;
  sourceRef: string | null;
  reversesEntryId: number | null;
  voidedByEntryId: number | null;
  voided: boolean;
  isReversal: boolean;
  createdBy: string | null;
  createdAt: string;
  totalDebitUsdCents: number;
  totalCreditUsdCents: number;
  lines: JournalLineDto[];
}

export interface JournalEntryRow {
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
  created_at: string;
}

interface JournalLineRow {
  id: number;
  entry_id: number;
  account_id: number;
  account_code: string;
  account_name_ar: string;
  account_name_en: string;
  account_type: string;
  debit_usd_cents: number;
  credit_usd_cents: number;
  memo: string | null;
  party_type: string | null;
  party_id: number | null;
  party_name: string | null;
  currency: string | null;
  amount_minor: number | null;
  cost_center_id: number | null;
  cost_center_code: string | null;
  cost_center_name_ar: string | null;
  cost_center_name_en: string | null;
}

/** Column list for `journal_entries e` selects (shared with reports). */
export const JOURNAL_ENTRY_COLUMNS = `
  e.id, e.entry_no, e.entry_date, e.description, e.note, e.source_type,
  e.source_id, e.source_ref, e.reverses_entry_id, e.voided_by_entry_id,
  e.created_by, e.created_at`;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PARTY_TYPES = ['customer', 'supplier', 'other'] as const;
const CURRENCY_CODES = ['USD', 'SYP'] as const;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

type PartyType = (typeof PARTY_TYPES)[number];
type JournalCurrency = (typeof CURRENCY_CODES)[number];

/* ------------------------------------------------------------------ */
/* DTO loading                                                        */
/* ------------------------------------------------------------------ */

function toLineDto(row: JournalLineRow): JournalLineDto {
  return {
    id: row.id,
    entryId: row.entry_id,
    accountId: row.account_id,
    accountCode: row.account_code,
    accountNameAr: row.account_name_ar,
    accountNameEn: row.account_name_en,
    accountType: row.account_type,
    debitUsdCents: Number(row.debit_usd_cents ?? 0),
    creditUsdCents: Number(row.credit_usd_cents ?? 0),
    memo: row.memo ?? null,
    partyType: row.party_type ?? null,
    partyId: row.party_id ?? null,
    partyName: row.party_name ?? null,
    currency: row.currency ?? null,
    amountMinor: row.amount_minor ?? null,
    costCenterId: row.cost_center_id ?? null,
    costCenterCode: row.cost_center_code ?? null,
    costCenterNameAr: row.cost_center_name_ar ?? null,
    costCenterNameEn: row.cost_center_name_en ?? null,
  };
}

/**
 * Build full JournalEntryDto objects for the given entry rows (loading all
 * lines in chunked IN queries). Preserves the input order.
 */
export async function loadEntryDtos(
  db: DatabaseHandle,
  rows: JournalEntryRow[],
): Promise<JournalEntryDto[]> {
  if (rows.length === 0) return [];
  const linesByEntry = new Map<number, JournalLineRow[]>();
  const ids = rows.map((row) => row.id);
  for (let index = 0; index < ids.length; index += 80) {
    const chunk = ids.slice(index, index + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT l.id, l.entry_id, l.account_id,
                a.code AS account_code, a.name_ar AS account_name_ar,
                a.name_en AS account_name_en, a.type AS account_type,
                l.debit_usd_cents, l.credit_usd_cents, l.memo,
                l.party_type, l.party_id, l.party_name, l.currency,
                l.amount_minor, l.cost_center_id,
                c.code AS cost_center_code, c.name_ar AS cost_center_name_ar,
                c.name_en AS cost_center_name_en
           FROM journal_lines l
           JOIN accounts a ON a.id = l.account_id
           LEFT JOIN cost_centers c ON c.id = l.cost_center_id
          WHERE l.entry_id IN (${placeholders})
          ORDER BY l.entry_id ASC, l.id ASC`,
      )
      .bind(...chunk)
      .all<JournalLineRow>();
    for (const line of results) {
      const list = linesByEntry.get(line.entry_id);
      if (list) list.push(line);
      else linesByEntry.set(line.entry_id, [line]);
    }
  }

  return rows.map((row) => {
    const lines = (linesByEntry.get(row.id) ?? []).map(toLineDto);
    const totalDebitUsdCents = lines.reduce((sum, line) => sum + line.debitUsdCents, 0);
    const totalCreditUsdCents = lines.reduce((sum, line) => sum + line.creditUsdCents, 0);
    return {
      id: row.id,
      entryNo: row.entry_no,
      entryDate: row.entry_date,
      description: row.description,
      note: row.note ?? null,
      sourceType: row.source_type ?? null,
      sourceId: row.source_id ?? null,
      sourceRef: row.source_ref ?? null,
      reversesEntryId: row.reverses_entry_id ?? null,
      voidedByEntryId: row.voided_by_entry_id ?? null,
      voided: row.voided_by_entry_id !== null && row.voided_by_entry_id !== undefined,
      isReversal: row.reverses_entry_id !== null && row.reverses_entry_id !== undefined,
      createdBy: row.created_by ?? null,
      createdAt: row.created_at,
      totalDebitUsdCents,
      totalCreditUsdCents,
      lines,
    };
  });
}

export async function loadEntryDto(
  db: DatabaseHandle,
  id: number,
): Promise<JournalEntryDto | null> {
  const row = await db
    .prepare(`SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries e WHERE e.id = ?`)
    .bind(id)
    .first<JournalEntryRow>();
  if (!row) return null;
  const dtos = await loadEntryDtos(db, [row]);
  return dtos[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                     */
/* ------------------------------------------------------------------ */

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

async function todayStoreDate(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

function invalidDate(reason: string): Response {
  return fail('INVALID_DATE', 422, 'Invalid date', { field: 'entryDate', reason });
}

function normalizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function actorName(context: AccountingJournalContext): string | null {
  const actor = context.data?.actor;
  if (!actor) return null;
  const withUsername = actor as Actor & { username?: string | null };
  return normalizeText(withUsername.username ?? withUsername.email ?? null);
}

function mapPostingError(err: unknown, fallbackMessage: string): Response {
  if (err && typeof err === 'object') {
    const candidate = err as {
      code?: unknown;
      status?: unknown;
      details?: unknown;
      message?: unknown;
    };
    if (typeof candidate.code === 'string' && typeof candidate.status === 'number') {
      return fail(
        candidate.code,
        candidate.status,
        typeof candidate.message === 'string' ? candidate.message : candidate.code,
        candidate.details,
      );
    }
  }
  console.error(fallbackMessage, err);
  return fail('INTERNAL_ERROR', 500, fallbackMessage);
}

interface ParsedJournalPath {
  id: number | null;
  hasIdSegment: boolean;
  suffix: string | null;
}

function parseJournalPath(context: AccountingJournalContext): ParsedJournalPath {
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const journalIndex = segments.indexOf('journal');
  const rest = journalIndex >= 0 ? segments.slice(journalIndex + 1) : [];
  const params = context.params ?? {};

  let hasIdSegment = rest.length > 0 || params.id !== undefined;
  let id = parsePositiveInt(params.id);
  if (id === null && rest.length > 0) id = parsePositiveInt(rest[0]);
  let suffix: string | null = null;
  if (rest.length >= 2) suffix = rest[1];

  if (rest.length === 0 && typeof params.rest === 'string' && params.rest.trim() !== '') {
    const parts = params.rest.split('/').filter((part) => part.length > 0);
    hasIdSegment = parts.length > 0;
    id = parts.length > 0 ? parsePositiveInt(parts[0]) : null;
    suffix = parts.length >= 2 ? parts[1] : null;
  }

  return { id, hasIdSegment, suffix };
}

/* ------------------------------------------------------------------ */
/* GET list + detail                                                  */
/* ------------------------------------------------------------------ */

interface JournalListFilters {
  from: string | null;
  to: string | null;
  accountId: number | null;
  sourceType: string | null;
  q: string | null;
  limit: number;
  offset: number;
}

function parseListQuery(
  url: URL,
): { ok: true; filters: JournalListFilters } | { ok: false; response: Response } {
  const params = url.searchParams;

  let from: string | null = null;
  const rawFrom = (params.get('from') ?? '').trim();
  if (rawFrom !== '') {
    if (!DATE_PATTERN.test(rawFrom) || !isCalendarDate(rawFrom)) {
      return {
        ok: false,
        response: validationError('from', 'from must be a YYYY-MM-DD calendar date'),
      };
    }
    from = rawFrom;
  }

  let to: string | null = null;
  const rawTo = (params.get('to') ?? '').trim();
  if (rawTo !== '') {
    if (!DATE_PATTERN.test(rawTo) || !isCalendarDate(rawTo)) {
      return {
        ok: false,
        response: validationError('to', 'to must be a YYYY-MM-DD calendar date'),
      };
    }
    to = rawTo;
  }

  if (from !== null && to !== null && from > to) {
    return {
      ok: false,
      response: validationError('from', 'from must not be after to'),
    };
  }

  let accountId: number | null = null;
  const rawAccountId = (params.get('accountId') ?? '').trim();
  if (rawAccountId !== '') {
    const parsed = parsePositiveInt(rawAccountId);
    if (parsed === null) {
      return {
        ok: false,
        response: validationError('accountId', 'accountId must be a positive integer'),
      };
    }
    accountId = parsed;
  }

  const sourceType = (params.get('sourceType') ?? '').trim();
  const q = (params.get('q') ?? '').trim();

  let limit = DEFAULT_LIMIT;
  const rawLimit = (params.get('limit') ?? '').trim();
  if (rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) {
      return {
        ok: false,
        response: validationError('limit', 'limit must be a positive integer'),
      };
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return {
        ok: false,
        response: validationError('limit', 'limit must be a positive integer'),
      };
    }
    limit = Math.min(MAX_LIMIT, parsed);
  }

  let offset = 0;
  const rawOffset = (params.get('offset') ?? '').trim();
  if (rawOffset !== '') {
    if (!/^\d+$/.test(rawOffset)) {
      return {
        ok: false,
        response: validationError('offset', 'offset must be a non-negative integer'),
      };
    }
    const parsed = Number(rawOffset);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        response: validationError('offset', 'offset must be a non-negative integer'),
      };
    }
    offset = parsed;
  }

  return {
    ok: true,
    filters: {
      from,
      to,
      accountId,
      sourceType: sourceType.length > 0 ? sourceType : null,
      q: q.length > 0 ? q : null,
      limit,
      offset,
    },
  };
}

async function handleList(db: DatabaseHandle, url: URL): Promise<Response> {
  const parsed = parseListQuery(url);
  if (!parsed.ok) return parsed.response;
  const filters = parsed.filters;

  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filters.from !== null) {
    clauses.push('e.entry_date >= ?');
    binds.push(filters.from);
  }
  if (filters.to !== null) {
    clauses.push('e.entry_date <= ?');
    binds.push(filters.to);
  }
  if (filters.accountId !== null) {
    clauses.push(
      'EXISTS (SELECT 1 FROM journal_lines al WHERE al.entry_id = e.id AND al.account_id = ?)',
    );
    binds.push(filters.accountId);
  }
  if (filters.sourceType !== null) {
    if (filters.sourceType === 'manual') {
      clauses.push('e.source_type IS NULL');
    } else {
      clauses.push('e.source_type = ?');
      binds.push(filters.sourceType);
    }
  }
  if (filters.q !== null) {
    const like = `%${escapeLike(filters.q)}%`;
    clauses.push(
      `(e.entry_no LIKE ? ESCAPE '\\'
        OR e.description LIKE ? ESCAPE '\\'
        OR COALESCE(e.source_ref, '') LIKE ? ESCAPE '\\'
        OR COALESCE(e.note, '') LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM journal_lines ql
           WHERE ql.entry_id = e.id
             AND (COALESCE(ql.memo, '') LIKE ? ESCAPE '\\'
                  OR COALESCE(ql.party_name, '') LIKE ? ESCAPE '\\')
        ))`,
    );
    binds.push(like, like, like, like, like, like);
  }
  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM journal_entries e${whereSql}`)
    .bind(...binds)
    .first<{ total: number }>();
  const { results } = await db
    .prepare(
      `SELECT ${JOURNAL_ENTRY_COLUMNS}
         FROM journal_entries e${whereSql}
        ORDER BY e.entry_date DESC, e.id DESC
        LIMIT ? OFFSET ?`,
    )
    .bind(...binds, filters.limit, filters.offset)
    .all<JournalEntryRow>();

  const entries = await loadEntryDtos(db, results);
  return json({
    total: Number(countRow?.total ?? 0),
    limit: filters.limit,
    offset: filters.offset,
    entries,
  });
}

/* ------------------------------------------------------------------ */
/* POST manual entry                                                  */
/* ------------------------------------------------------------------ */

interface NormalizedLine {
  accountId: number;
  debitUsdCents: number;
  creditUsdCents: number;
  memo: string | null;
  partyType: PartyType | null;
  partyId: number | null;
  partyName: string | null;
  currency: JournalCurrency | null;
  amountMinor: number | null;
  costCenterId: number | null;
}

type Validation<T> =
  | { ok: true; value: T }
  | { ok: false; response: Response };

function parseManualLine(
  raw: unknown,
  index: number,
): Validation<NormalizedLine> {
  if (!isPlainObject(raw)) {
    return { ok: false, response: validationError(`lines[${index}]`, 'line must be an object') };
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
  const accountId = raw.accountId;

  let debit = 0;
  if (raw.debitUsdCents !== undefined && raw.debitUsdCents !== null) {
    if (!isNonNegativeIntNumber(raw.debitUsdCents)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].debitUsdCents`,
          'debitUsdCents must be a non-negative safe integer',
        ),
      };
    }
    debit = raw.debitUsdCents;
  }
  let credit = 0;
  if (raw.creditUsdCents !== undefined && raw.creditUsdCents !== null) {
    if (!isNonNegativeIntNumber(raw.creditUsdCents)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].creditUsdCents`,
          'creditUsdCents must be a non-negative safe integer',
        ),
      };
    }
    credit = raw.creditUsdCents;
  }
  if (!((debit > 0 && credit === 0) || (credit > 0 && debit === 0))) {
    return {
      ok: false,
      response: validationError(
        `lines[${index}]`,
        'exactly one of debitUsdCents or creditUsdCents must be positive and the other zero',
      ),
    };
  }

  let memo: string | null = null;
  if (raw.memo !== undefined && raw.memo !== null) {
    if (typeof raw.memo !== 'string') {
      return {
        ok: false,
        response: validationError(`lines[${index}].memo`, 'memo must be a string or null'),
      };
    }
    const trimmed = raw.memo.trim();
    if (trimmed.length > 200) {
      return {
        ok: false,
        response: validationError(`lines[${index}].memo`, 'memo must be at most 200 characters'),
      };
    }
    memo = trimmed.length > 0 ? trimmed : null;
  }

  let partyType: PartyType | null = null;
  if (raw.partyType !== undefined && raw.partyType !== null) {
    if (
      typeof raw.partyType !== 'string' ||
      !(PARTY_TYPES as readonly string[]).includes(raw.partyType)
    ) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].partyType`,
          'partyType must be customer, supplier or other',
        ),
      };
    }
    partyType = raw.partyType as PartyType;
  }

  let partyName: string | null = null;
  if (raw.partyName !== undefined && raw.partyName !== null) {
    if (typeof raw.partyName !== 'string') {
      return {
        ok: false,
        response: validationError(`lines[${index}].partyName`, 'partyName must be a string or null'),
      };
    }
    const trimmed = raw.partyName.trim();
    if (trimmed.length > 160) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].partyName`,
          'partyName must be at most 160 characters',
        ),
      };
    }
    partyName = trimmed.length > 0 ? trimmed : null;
  }

  if (partyType !== null) {
    if (partyName === null) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].partyName`,
          'partyName is required when partyType is provided',
        ),
      };
    }
  } else if (partyName !== null) {
    partyType = 'other';
  }

  let partyId: number | null = null;
  if (raw.partyId !== undefined && raw.partyId !== null) {
    if (!isPositiveIntNumber(raw.partyId)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].partyId`,
          'partyId must be a positive integer or null',
        ),
      };
    }
    partyId = raw.partyId;
  }

  let currency: JournalCurrency | null = null;
  if (raw.currency !== undefined && raw.currency !== null) {
    if (
      typeof raw.currency !== 'string' ||
      !(CURRENCY_CODES as readonly string[]).includes(raw.currency)
    ) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].currency`,
          'currency must be USD or SYP',
        ),
      };
    }
    currency = raw.currency as JournalCurrency;
  }

  let amountMinor: number | null = null;
  if (raw.amountMinor !== undefined && raw.amountMinor !== null) {
    if (!isNonNegativeIntNumber(raw.amountMinor)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].amountMinor`,
          'amountMinor must be a non-negative safe integer or null',
        ),
      };
    }
    amountMinor = raw.amountMinor;
  }

  if ((currency === null) !== (amountMinor === null)) {
    return {
      ok: false,
      response: validationError(
        currency === null ? `lines[${index}].currency` : `lines[${index}].amountMinor`,
        'currency and amountMinor must be provided together',
      ),
    };
  }

  let costCenterId: number | null = null;
  if (raw.costCenterId !== undefined && raw.costCenterId !== null) {
    if (!isPositiveIntNumber(raw.costCenterId)) {
      return {
        ok: false,
        response: validationError(
          `lines[${index}].costCenterId`,
          'costCenterId must be a positive integer or null',
        ),
      };
    }
    costCenterId = raw.costCenterId;
  }

  return {
    ok: true,
    value: {
      accountId,
      debitUsdCents: debit,
      creditUsdCents: credit,
      memo,
      partyType,
      partyId,
      partyName,
      currency,
      amountMinor,
      costCenterId,
    },
  };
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
  if (raw.trim() === '') return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON'),
    };
  }
}

async function handleCreate(context: AccountingJournalContext): Promise<Response> {
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;
  const db = dbFromEnv(context.env);

  if (typeof body.entryDate !== 'string') {
    return invalidDate('entryDate is required');
  }
  const entryDate = body.entryDate.trim();
  if (!DATE_PATTERN.test(entryDate) || !isCalendarDate(entryDate)) {
    return invalidDate('entryDate must be a valid YYYY-MM-DD calendar date');
  }
  const today = await todayStoreDate(db);
  if (entryDate > today) {
    return invalidDate('entryDate cannot be in the future');
  }
  const locked = await periodLockGuard(db, entryDate);
  if (locked) return locked;

  if (typeof body.description !== 'string') {
    return validationError('description', 'description is required');
  }
  const description = body.description.trim();
  if (description.length < 1 || description.length > 300) {
    return validationError('description', 'description must be 1 to 300 characters');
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

  if (!Array.isArray(body.lines)) {
    return validationError('lines', 'lines must be an array with at least 2 lines');
  }
  if (body.lines.length < 2) {
    return validationError('lines', 'at least 2 lines are required');
  }

  const normalized: NormalizedLine[] = [];
  for (let index = 0; index < body.lines.length; index += 1) {
    const lineResult = parseManualLine(body.lines[index], index);
    if (!lineResult.ok) return lineResult.response;
    normalized.push(lineResult.value);
  }

  // Accounts must exist and be active.
  const uniqueAccountIds = Array.from(new Set(normalized.map((line) => line.accountId)));
  for (const accountId of uniqueAccountIds) {
    const account = await db
      .prepare('SELECT id, active FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ id: number; active: number }>();
    if (!account) {
      return fail('ACCOUNT_NOT_FOUND', 422, 'Account not found', { accountId });
    }
    if (account.active !== 1) {
      return fail('ACCOUNT_INACTIVE', 422, 'Account is inactive', { accountId });
    }
  }

  // Cost centers (when supplied) must exist and be active.
  const uniqueCostCenterIds = Array.from(
    new Set(
      normalized
        .map((line) => line.costCenterId)
        .filter((id): id is number => id !== null),
    ),
  );
  for (const costCenterId of uniqueCostCenterIds) {
    const costCenter = await db
      .prepare('SELECT id, active FROM cost_centers WHERE id = ?')
      .bind(costCenterId)
      .first<{ id: number; active: number }>();
    if (!costCenter) {
      return fail('COST_CENTER_NOT_FOUND', 422, 'Cost center not found', { costCenterId });
    }
    if (costCenter.active !== 1) {
      return fail('COST_CENTER_INACTIVE', 422, 'Cost center is inactive', { costCenterId });
    }
  }

  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of normalized) {
    totalDebit += line.debitUsdCents;
    totalCredit += line.creditUsdCents;
  }
  if (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit)) {
    return validationError('lines', 'entry totals exceed the safe integer range');
  }
  if (totalDebit !== totalCredit || totalDebit <= 0) {
    return fail('VALIDATION_ERROR', 422, 'Journal entry is not balanced', {
      field: 'lines',
      reason: 'total debit must equal total credit and be greater than zero',
      totalDebitUsdCents: totalDebit,
      totalCreditUsdCents: totalCredit,
    });
  }

  const postingLines: PostingLineInput[] = normalized.map((line) => {
    const out: PostingLineInput = {
      accountId: line.accountId,
      memo: line.memo,
      partyType: line.partyType,
      partyId: line.partyId,
      partyName: line.partyName,
      currency: line.currency,
      amountMinor: line.amountMinor,
      costCenterId: line.costCenterId,
    };
    if (line.debitUsdCents > 0) out.debitUsdCents = line.debitUsdCents;
    if (line.creditUsdCents > 0) out.creditUsdCents = line.creditUsdCents;
    return out;
  });

  const createdBy = actorName(context);
  let createdId: number;
  try {
    const created = await createJournalEntry(db, {
      entryDate,
      description,
      note,
      sourceType: null,
      sourceId: null,
      sourceRef: null,
      createdBy,
      lines: postingLines,
    });
    createdId = created.id;
  } catch (err) {
    return mapPostingError(err, 'Failed to create journal entry');
  }

  const dto = await loadEntryDto(db, createdId);
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to load created journal entry');

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'journal.create',
    entityType: 'journal_entry',
    entityId: String(dto.id),
    summary: `قيد يدوي ${dto.entryNo}`,
    after: dto,
  });

  return json(dto, 201);
}

/* ------------------------------------------------------------------ */
/* POST reverse                                                       */
/* ------------------------------------------------------------------ */

interface ReverseEntryRow {
  id: number;
  entry_no: string;
  entry_date: string;
  description: string;
  source_type: string | null;
  reverses_entry_id: number | null;
  voided_by_entry_id: number | null;
}

async function handleReverse(
  context: AccountingJournalContext,
  entryId: number | null,
): Promise<Response> {
  if (entryId === null) {
    return fail('ENTRY_NOT_FOUND', 404, 'Journal entry not found');
  }

  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;
  const db = dbFromEnv(context.env);
  const today = await todayStoreDate(db);

  let entryDate = today;
  if (hasOwn(body, 'entryDate') && body.entryDate !== null && body.entryDate !== undefined) {
    if (typeof body.entryDate !== 'string') {
      return invalidDate('entryDate must be a YYYY-MM-DD calendar date');
    }
    const trimmed = body.entryDate.trim();
    if (trimmed !== '') {
      if (!DATE_PATTERN.test(trimmed) || !isCalendarDate(trimmed)) {
        return invalidDate('entryDate must be a valid YYYY-MM-DD calendar date');
      }
      if (trimmed > today) {
        return invalidDate('entryDate cannot be in the future');
      }
      entryDate = trimmed;
    }
  }

  let reason: string | null = null;
  if (hasOwn(body, 'reason') && body.reason !== null && body.reason !== undefined) {
    if (typeof body.reason !== 'string') {
      return validationError('reason', 'reason must be a string or null');
    }
    const trimmed = body.reason.trim();
    if (trimmed.length > 300) {
      return validationError('reason', 'reason must be at most 300 characters');
    }
    reason = trimmed.length > 0 ? trimmed : null;
  }

  const entry = await db
    .prepare(
      `SELECT id, entry_no, entry_date, description, source_type,
              reverses_entry_id, voided_by_entry_id
         FROM journal_entries WHERE id = ?`,
    )
    .bind(entryId)
    .first<ReverseEntryRow>();
  if (!entry) {
    return fail('ENTRY_NOT_FOUND', 404, 'Journal entry not found', { entryId });
  }
  if (
    entry.source_type !== null ||
    entry.reverses_entry_id !== null ||
    entry.voided_by_entry_id !== null
  ) {
    return fail('ENTRY_NOT_REVERSIBLE', 422, 'Journal entry cannot be reversed', {
      entryId: entry.id,
      sourceType: entry.source_type,
      reversesEntryId: entry.reverses_entry_id,
      voidedByEntryId: entry.voided_by_entry_id,
    });
  }

  const createdBy = actorName(context);
  let reversalId: number | null;
  try {
    reversalId = await reverseEntry(db, entry.id, {
      date: entryDate,
      reason: reason ?? undefined,
      createdBy,
    });
  } catch (err) {
    return mapPostingError(err, 'Failed to reverse journal entry');
  }
  if (reversalId === null || reversalId === undefined) {
    return fail('ENTRY_NOT_REVERSIBLE', 422, 'Journal entry cannot be reversed', {
      entryId: entry.id,
    });
  }

  const dto = await loadEntryDto(db, reversalId);
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to load reversal entry');

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'journal.reverse',
    entityType: 'journal_entry',
    entityId: String(reversalId),
    summary: `عكس القيد ${entry.entry_no}`,
    before: { id: entry.id, entryNo: entry.entry_no, entryDate: entry.entry_date },
    after: dto,
    metadata: { reversedEntryId: entry.id, reason },
  });

  return json(dto, 201);
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/journal` (list) or `GET /api/accounting/journal/:id` (detail). */
export async function onRequestGet(context: AccountingJournalContext): Promise<Response> {
  const path = parseJournalPath(context);
  const db = dbFromEnv(context.env);

  if (!path.hasIdSegment) {
    if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
    await syncAccounting(db);
    return handleList(db, new URL(context.request.url));
  }

  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  if (path.id === null) return fail('ENTRY_NOT_FOUND', 404, 'Journal entry not found');
  await syncAccounting(db);
  const dto = await loadEntryDto(db, path.id);
  if (!dto) return fail('ENTRY_NOT_FOUND', 404, 'Journal entry not found', { entryId: path.id });
  return json(dto);
}

/** `POST /api/accounting/journal` (manual entry) or `/api/accounting/journal/:id/reverse`. */
export async function onRequestPost(context: AccountingJournalContext): Promise<Response> {
  const path = parseJournalPath(context);
  if (path.suffix === 'reverse') return handleReverse(context, path.id);
  if (path.hasIdSegment) return fail('NOT_FOUND', 404, 'Not found');
  return handleCreate(context);
}

/** `POST /api/accounting/journal/:id/reverse`. */
export async function onRequestReverse(context: AccountingJournalContext): Promise<Response> {
  const path = parseJournalPath(context);
  return handleReverse(context, path.id);
}

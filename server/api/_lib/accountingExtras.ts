/**
 * Shared helpers for the v4 accounting extras handlers
 * (`accountingCheques.ts`, `accountingAssets.ts`).
 *
 * Everything here is presentation/validation plumbing that sits on top of
 * A1's posting engine (`server/accounting/posting.ts`) without duplicating
 * any GL logic: date checks, body parsing, audit + error-envelope mapping,
 * and the active-journal-entry lookup used for idempotent posting.
 */
import type { Actor } from './auth';
import { writeAudit, type AuditEntry } from './audit';
import { fail } from './errors';
import { AccountingError, assertPeriodOpen } from '../../accounting/posting';

export interface AccountingActor extends Actor {
  username?: string | null;
}

export interface AccountingContext {
  request: Request;
  env: { DB: DatabaseHandle; [key: string]: unknown };
  params?: Record<string, string>;
  data?: { actor?: AccountingActor } & Record<string, unknown>;
}

/** Real calendar date in strict `YYYY-MM-DD` form (UTC roundtrip check). */
export function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

/** Accounting period in strict `YYYY-MM` form (month 01..12). */
export function isValidPeriod(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/** Last calendar day of a `YYYY-MM` period as `YYYY-MM-DD`. */
export function lastDayOfPeriod(period: string): string {
  const [year, month] = period.split('-').map(Number);
  const date = new Date(0);
  // Day 0 of monthIndex `month` (1-based month used as 0-based next month)
  // is the last day of the 1-based calendar month `month`.
  date.setUTCFullYear(year, month, 0);
  date.setUTCHours(0, 0, 0, 0);
  return date.toISOString().slice(0, 10);
}

export function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Route id from `context.params.id`, falling back to the pathname segment after `anchor`. */
export function parseIdFromContext(context: AccountingContext, anchor: string): number | null {
  const fromParams = parsePositiveInt(context.params?.id);
  if (fromParams !== null) return fromParams;
  let pathname: string;
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    return null;
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const index = segments.indexOf(anchor);
  if (index < 0) return null;
  return parsePositiveInt(segments[index + 1]);
}

function actorUsernameOrNull(context: AccountingContext): string | null {
  const actor = context.data?.actor;
  const raw = actor?.username ?? actor?.email ?? null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Actor username for posting/audit (`username` preferred, then `email`). */
export function actorUsername(context: AccountingContext): string | null {
  return actorUsernameOrNull(context);
}

export function normalizeNullableText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Escape LIKE wildcards for a user-supplied search string (use `ESCAPE '\'`). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export type JsonObjectResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; response: Response };

/** Read a JSON object body; malformed or non-object bodies become a 400 envelope. */
export async function readJsonObject(
  request: Request,
  opts?: { allowEmpty?: boolean },
): Promise<JsonObjectResult> {
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON') };
  }
  if (rawBody.trim() === '') {
    if (opts?.allowEmpty) return { ok: true, data: {} };
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON') };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON') };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object') };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

/** Semantic validation failure envelope (422 VALIDATION_ERROR). */
export function validationFail(message: string, details?: unknown): Response {
  return fail('VALIDATION_ERROR', 422, message, details);
}

function httpStatusOrFallback(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600
    ? value
    : fallback;
}

/**
 * Map a posting-engine `AccountingError` to a failure envelope, or return
 * null when the error is not an accounting error.
 */
export function accountingErrorResponse(err: unknown): Response | null {
  if (err instanceof AccountingError) {
    return fail(err.code, httpStatusOrFallback(err.status, 422), err.message, err.details);
  }
  const candidate = err as
    | { name?: unknown; code?: unknown; status?: unknown; details?: unknown; message?: unknown }
    | null
    | undefined;
  if (
    candidate &&
    typeof candidate === 'object' &&
    candidate.name === 'AccountingError' &&
    typeof candidate.code === 'string'
  ) {
    const message =
      typeof candidate.message === 'string' && candidate.message.length > 0
        ? candidate.message
        : candidate.code;
    return fail(candidate.code, httpStatusOrFallback(candidate.status, 422), message, candidate.details);
  }
  return null;
}

export function internalErrorResponse(err: unknown, scope: string): Response {
  console.error(`[accounting] ${scope} failed`, err);
  return fail('INTERNAL_ERROR', 500, 'Internal server error');
}

/**
 * Early period-lock guard for write handlers: returns a `PERIOD_LOCKED`
 * envelope (423) when `date` is locked, or null when the write may proceed.
 */
export async function periodLockGuard(
  db: DatabaseHandle,
  date: string | null | undefined,
): Promise<Response | null> {
  if (typeof date !== 'string') return null;
  try {
    await assertPeriodOpen(db, date);
    return null;
  } catch (err) {
    return (
      accountingErrorResponse(err) ??
      fail('INTERNAL_ERROR', 500, 'Failed to check accounting period lock')
    );
  }
}

export interface ActiveEntryRef {
  id: number;
  entryNo: string;
}

/** The active (non-reversal, non-voided) normal entry for a source, if any. */
export async function findActiveJournalEntry(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
): Promise<ActiveEntryRef | null> {
  const row = await db
    .prepare(
      `SELECT id, entry_no AS entryNo
         FROM journal_entries
        WHERE source_type = ? AND source_id = ?
          AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL`,
    )
    .bind(sourceType, sourceId)
    .first<ActiveEntryRef>();
  return row ?? null;
}

/** Best-effort audit write (never fails the business operation). */
export async function auditSafe(
  db: DatabaseHandle,
  context: AccountingContext,
  entry: AuditEntry,
): Promise<void> {
  try {
    await writeAudit(db, context.data?.actor ?? {}, entry);
  } catch (err) {
    console.error('[accounting] audit write failed', err);
  }
}

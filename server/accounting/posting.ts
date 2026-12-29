/**
 * Barhomnz 4.0 double-entry posting engine.
 *
 * Every journal entry is balanced in USD cents (base accounting currency):
 * the sum of debits equals the sum of credits for every active entry.
 * Automatic entries are built deterministically from their source documents
 * (sales, refunds, purchases, returns, supplier payments, expenses, cash
 * movements, inventory adjustments, cheques, fixed assets, depreciation and
 * the opening cash balance) and are idempotent per `(source_type, source_id)`
 * thanks to the partial unique index on active source entries.
 *
 * Reversals swap the original entry's debit/credit lines, link back via
 * `reverses_entry_id`, and mark the original `voided_by_entry_id` atomically;
 * reports include both rows but filter on `voided_by_entry_id IS NULL`.
 *
 * Group header accounts (`accounts.is_group = 1`) are never valid posting
 * accounts: any line referencing one is rejected with `ACCOUNT_IS_GROUP`
 * (422). Vouchers post through `createJournalEntry` with source types
 * `receipt_voucher` / `payment_voucher` and `sourceId = voucher.id`.
 */
import { netUsdCentsFromPaymentMinor } from '../../shared/money';
import type { FxRate } from '../../shared/types';
import { businessDateInTz, storeTimezone } from '../api/_lib/shiftMath';
import { getActivePeriodLock, isDateLocked } from './periodLock';

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export interface PostingLineInput {
  accountId: number;
  debitUsdCents?: number;
  creditUsdCents?: number;
  memo?: string | null;
  partyType?: 'customer' | 'supplier' | 'other' | null;
  partyId?: number | null;
  partyName?: string | null;
  currency?: 'USD' | 'TL' | 'SYP' | null;
  amountMinor?: number | null;
  costCenterId?: number | null;
}

export interface CreateJournalEntryInput {
  entryDate: string;
  description: string;
  note?: string | null;
  sourceType?: string | null;
  sourceId?: number | null;
  sourceRef?: string | null;
  reversesEntryId?: number | null;
  createdBy?: string | null;
  lines: PostingLineInput[];
}

export class AccountingError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'AccountingError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* Internal types                                                      */
/* ------------------------------------------------------------------ */

interface EntryRow {
  id: number;
  entry_no: string;
  entry_date: string;
  description: string;
  source_type: string | null;
  source_id: number | null;
  source_ref: string | null;
  reverses_entry_id: number | null;
  voided_by_entry_id: number | null;
  created_by: string | null;
}

interface LineRow {
  account_id: number;
  debit_usd_cents: number;
  credit_usd_cents: number;
  memo: string | null;
  party_type: 'customer' | 'supplier' | 'other' | null;
  party_id: number | null;
  party_name: string | null;
  currency: 'USD' | 'TL' | 'SYP' | null;
  amount_minor: number | null;
  cost_center_id: number | null;
}

interface NormalizedLine {
  accountId: number;
  debitUsdCents: number;
  creditUsdCents: number;
  memo: string | null;
  partyType: 'customer' | 'supplier' | 'other' | null;
  partyId: number | null;
  partyName: string | null;
  currency: 'USD' | 'TL' | 'SYP' | null;
  amountMinor: number | null;
  costCenterId: number | null;
}

interface NormalizedEntry {
  entryDate: string;
  description: string;
  note: string | null;
  sourceType: string | null;
  sourceId: number | null;
  sourceRef: string | null;
  reversesEntryId: number | null;
  createdBy: string | null;
  lines: NormalizedLine[];
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const DEFAULT_TIMEZONE = 'Asia/Damascus';

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return isNonNegativeSafeInt(value) && value > 0;
}

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Convert a stored timestamp to the accounting date in the store timezone.
 * Date-only business fields are returned verbatim; malformed values retain
 * the old short string so the normal date validator reports the error.
 */
async function businessDateFromTimestamp(db: DatabaseHandle, value: unknown): Promise<string> {
  const text = String(value ?? '').trim();
  if (DATE_PATTERN.test(text)) return text;
  const instant = new Date(text);
  if (Number.isNaN(instant.getTime())) return text.slice(0, 10);
  return businessDateInTz(instant, await storeTimezone(db));
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/**
 * True when the underlying connection already has an open transaction.
 * `LocalDatabase` exposes `raw` (node:sqlite `DatabaseSync.isTransaction`);
 * other handles fall back to our own depth tracking.
 */
function isInTransaction(db: DatabaseHandle): boolean {
  try {
    const raw = (db as unknown as { raw?: { isTransaction?: unknown } }).raw;
    if (raw && typeof raw.isTransaction === 'boolean') return raw.isTransaction;
  } catch {
    // Fall through to depth tracking.
  }
  return (transactionDepth.get(db as object) ?? 0) > 0;
}

const transactionDepth = new WeakMap<object, number>();

export async function withTransaction<T>(db: DatabaseHandle, fn: () => Promise<T>): Promise<T> {
  if (isInTransaction(db)) return fn();
  if (typeof db.exec === 'function') {
    await db.exec('BEGIN IMMEDIATE');
    transactionDepth.set(db as object, 1);
    try {
      const result = await fn();
      await db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        await db.exec('ROLLBACK');
      } catch {
        // A rollback failure must not mask the original error.
      }
      throw error;
    } finally {
      transactionDepth.delete(db as object);
    }
  }
  return fn();
}

/* ------------------------------------------------------------------ */
/* Today (store timezone)                                              */
/* ------------------------------------------------------------------ */

export async function todayStoreDate(
  db: DatabaseHandle,
  timeZone?: string | null,
): Promise<string> {
  let tz = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (tz.length === 0) {
    try {
      const row = await db
        .prepare("SELECT value FROM settings WHERE key = 'timezone'")
        .bind()
        .first<{ value: string }>();
      const value = typeof row?.value === 'string' ? row.value.trim() : '';
      tz = value.length > 0 ? value : DEFAULT_TIMEZONE;
    } catch {
      tz = DEFAULT_TIMEZONE;
    }
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  let year = '';
  let month = '';
  let day = '';
  for (const part of formatter.formatToParts(new Date())) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  if (year.length === 0 || month.length === 0 || day.length === 0) {
    throw new AccountingError('VALIDATION_ERROR', 500, `Could not resolve a store date in timezone "${tz}"`);
  }
  return `${year}-${month}-${day}`;
}

/* ------------------------------------------------------------------ */
/* System accounts                                                     */
/* ------------------------------------------------------------------ */

export async function systemAccountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const key = typeof systemKey === 'string' ? systemKey.trim() : '';
  if (key.length === 0) {
    throw new AccountingError('ACCOUNT_NOT_FOUND', 422, 'System account key is required', {
      systemKey,
    });
  }
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(key)
    .first<{ id: number }>();
  if (!row) {
    throw new AccountingError('ACCOUNT_NOT_FOUND', 422, `System account not found: ${key}`, {
      systemKey: key,
    });
  }
  return Number(row.id);
}

/* ------------------------------------------------------------------ */
/* Period lock                                                         */
/* ------------------------------------------------------------------ */

/**
 * Throw `PERIOD_LOCKED` (423) when `date` falls on or before the active
 * closing's locked-through date. Callers that perform system-level cleanup
 * (closing reversal, superseding the automatic opening balance) pass
 * `ignorePeriodLock: true`. Invalid dates are left to normal validation.
 */
export async function assertPeriodOpen(
  db: DatabaseHandle,
  date: string,
  opts?: { ignorePeriodLock?: boolean },
): Promise<void> {
  if (opts?.ignorePeriodLock === true) return;
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) return;
  const lock = await getActivePeriodLock(db);
  if (!lock || !isDateLocked(lock, date)) return;
  throw new AccountingError('PERIOD_LOCKED', 423, 'Accounting period is locked', {
    date,
    lockedThrough: lock.toDate,
    closingId: lock.closingId,
    fiscalYear: lock.fiscalYear,
  });
}

/* ------------------------------------------------------------------ */
/* Validation + insertion                                              */
/* ------------------------------------------------------------------ */

async function validateEntryInput(
  db: DatabaseHandle,
  input: CreateJournalEntryInput,
  opts: { requireActiveAccounts: boolean; ignorePeriodLock?: boolean },
): Promise<NormalizedEntry> {
  if (!input || typeof input !== 'object') {
    throw new AccountingError('VALIDATION_ERROR', 422, 'Journal entry payload is required');
  }

  if (!isCalendarDate(input.entryDate)) {
    throw new AccountingError('INVALID_DATE', 422, 'entryDate must be a valid YYYY-MM-DD date', {
      entryDate: input.entryDate,
    });
  }

  await assertPeriodOpen(db, input.entryDate, {
    ignorePeriodLock: opts.ignorePeriodLock === true,
  });

  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (description.length < 1 || description.length > 300) {
    throw new AccountingError(
      'VALIDATION_ERROR',
      422,
      'description must be between 1 and 300 characters',
      { field: 'description' },
    );
  }

  if (input.note !== undefined && input.note !== null && typeof input.note !== 'string') {
    throw new AccountingError('VALIDATION_ERROR', 422, 'note must be a string or null', {
      field: 'note',
    });
  }
  const note = trimmedOrNull(input.note);

  if (!Array.isArray(input.lines) || input.lines.length < 2) {
    throw new AccountingError('VALIDATION_ERROR', 422, 'A journal entry requires at least two lines', {
      field: 'lines',
    });
  }

  const lines: NormalizedLine[] = [];
  let totalDebit = 0;
  let totalCredit = 0;

  for (let index = 0; index < input.lines.length; index += 1) {
    const raw = input.lines[index];
    if (!raw || typeof raw !== 'object') {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Invalid journal line', { index });
    }
    if (!isPositiveSafeInt(raw.accountId)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'accountId must be a positive safe integer', {
        index,
        field: 'accountId',
      });
    }

    const debit = raw.debitUsdCents === undefined || raw.debitUsdCents === null ? 0 : raw.debitUsdCents;
    const credit =
      raw.creditUsdCents === undefined || raw.creditUsdCents === null ? 0 : raw.creditUsdCents;
    if (!isNonNegativeSafeInt(debit)) {
      throw new AccountingError(
        'VALIDATION_ERROR',
        422,
        'debitUsdCents must be a non-negative safe integer',
        { index, field: 'debitUsdCents' },
      );
    }
    if (!isNonNegativeSafeInt(credit)) {
      throw new AccountingError(
        'VALIDATION_ERROR',
        422,
        'creditUsdCents must be a non-negative safe integer',
        { index, field: 'creditUsdCents' },
      );
    }
    if (!((debit > 0 && credit === 0) || (credit > 0 && debit === 0))) {
      throw new AccountingError(
        'VALIDATION_ERROR',
        422,
        'Each line must carry exactly one positive debit or credit',
        { index },
      );
    }

    const partyTypeRaw = raw.partyType ?? null;
    if (partyTypeRaw !== null && partyTypeRaw !== 'customer' && partyTypeRaw !== 'supplier' && partyTypeRaw !== 'other') {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Invalid partyType', {
        index,
        field: 'partyType',
      });
    }
    if (raw.partyId !== undefined && raw.partyId !== null && !isPositiveSafeInt(raw.partyId)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'partyId must be a positive safe integer', {
        index,
        field: 'partyId',
      });
    }
    const partyName = trimmedOrNull(raw.partyName);
    let partyType: NormalizedLine['partyType'] = partyTypeRaw;
    if (partyType === null && partyName !== null) partyType = 'other';

    const currencyRaw = raw.currency ?? null;
    if (currencyRaw !== null && currencyRaw !== 'USD' && currencyRaw !== 'TL' && currencyRaw !== 'SYP') {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Invalid currency', {
        index,
        field: 'currency',
      });
    }
    if (
      raw.amountMinor !== undefined &&
      raw.amountMinor !== null &&
      !isNonNegativeSafeInt(raw.amountMinor)
    ) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'amountMinor must be a non-negative safe integer', {
        index,
        field: 'amountMinor',
      });
    }
    if (
      raw.costCenterId !== undefined &&
      raw.costCenterId !== null &&
      !isPositiveSafeInt(raw.costCenterId)
    ) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'costCenterId must be a positive safe integer', {
        index,
        field: 'costCenterId',
      });
    }

    totalDebit += debit;
    totalCredit += credit;
    if (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Entry totals exceed the safe integer range', {
        index,
      });
    }

    lines.push({
      accountId: raw.accountId,
      debitUsdCents: debit,
      creditUsdCents: credit,
      memo: trimmedOrNull(raw.memo),
      partyType,
      partyId: raw.partyId ?? null,
      partyName,
      currency: currencyRaw,
      amountMinor: raw.amountMinor ?? null,
      costCenterId: raw.costCenterId ?? null,
    });
  }

  if (totalDebit !== totalCredit || totalDebit <= 0) {
    throw new AccountingError('VALIDATION_ERROR', 422, 'Journal entry is not balanced', {
      totalDebitUsdCents: totalDebit,
      totalCreditUsdCents: totalCredit,
    });
  }

  const sourceType = trimmedOrNull(input.sourceType);
  if (input.sourceId !== undefined && input.sourceId !== null && !isPositiveSafeInt(input.sourceId)) {
    throw new AccountingError('VALIDATION_ERROR', 422, 'sourceId must be a positive safe integer', {
      field: 'sourceId',
    });
  }
  if (
    input.reversesEntryId !== undefined &&
    input.reversesEntryId !== null &&
    !isPositiveSafeInt(input.reversesEntryId)
  ) {
    throw new AccountingError('VALIDATION_ERROR', 422, 'reversesEntryId must be a positive safe integer', {
      field: 'reversesEntryId',
    });
  }

  // Verify every referenced account exists (and is active for normal posting).
  const accountIds = [...new Set(lines.map((line) => line.accountId))];
  const accountState = new Map<number, { active: number; isGroup: number }>();
  for (let offset = 0; offset < accountIds.length; offset += 90) {
    const chunk = accountIds.slice(offset, offset + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`SELECT id, active, is_group FROM accounts WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .all<{ id: number; active: number; is_group: number }>();
    for (const row of results) {
      accountState.set(Number(row.id), {
        active: Number(row.active),
        isGroup: Number(row.is_group ?? 0),
      });
    }
  }
  for (const line of lines) {
    const state = accountState.get(line.accountId);
    if (!state) {
      throw new AccountingError('ACCOUNT_NOT_FOUND', 422, `Account ${line.accountId} not found`, {
        accountId: line.accountId,
      });
    }
    if (state.isGroup === 1) {
      throw new AccountingError(
        'ACCOUNT_IS_GROUP',
        422,
        `Account ${line.accountId} is a group account and cannot receive journal lines`,
        { accountId: line.accountId },
      );
    }
    if (opts.requireActiveAccounts && state.active !== 1) {
      throw new AccountingError('ACCOUNT_INACTIVE', 422, `Account ${line.accountId} is inactive`, {
        accountId: line.accountId,
      });
    }
  }

  return {
    entryDate: input.entryDate,
    description,
    note,
    sourceType,
    sourceId: input.sourceId ?? null,
    sourceRef: trimmedOrNull(input.sourceRef),
    reversesEntryId: input.reversesEntryId ?? null,
    createdBy: trimmedOrNull(input.createdBy),
    lines,
  };
}

let tempEntryCounter = 0;

/** Insert a validated entry; the caller must own a transaction. */
async function writeEntry(
  db: DatabaseHandle,
  entry: NormalizedEntry,
): Promise<{ id: number; entryNo: string }> {
  tempEntryCounter += 1;
  const tempNo = `TMP-${Date.now()}-${tempEntryCounter}-${Math.random().toString(36).slice(2, 10)}`;
  const result = await db
    .prepare(
      `INSERT INTO journal_entries
         (entry_no, entry_date, description, note, source_type, source_id,
          source_ref, reverses_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      tempNo,
      entry.entryDate,
      entry.description,
      entry.note,
      entry.sourceType,
      entry.sourceId,
      entry.sourceRef,
      entry.reversesEntryId,
      entry.createdBy,
    )
    .run();
  const id = Number(result.meta.last_row_id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to insert journal entry');
  }

  for (const line of entry.lines) {
    await db
      .prepare(
        `INSERT INTO journal_lines
           (entry_id, account_id, debit_usd_cents, credit_usd_cents, memo,
            party_type, party_id, party_name, currency, amount_minor,
            cost_center_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        line.accountId,
        line.debitUsdCents,
        line.creditUsdCents,
        line.memo,
        line.partyType,
        line.partyId,
        line.partyName,
        line.currency,
        line.amountMinor,
        line.costCenterId,
      )
      .run();
  }

  const entryNo = `JE-${entry.entryDate.replace(/-/g, '')}-${String(id).padStart(6, '0')}`;
  await db
    .prepare(
      `UPDATE journal_entries
          SET entry_no = 'JE-' || replace(entry_date, '-', '') || '-' || printf('%06d', id)
        WHERE id = ?`,
    )
    .bind(id)
    .run();
  return { id, entryNo };
}

export async function createJournalEntry(
  db: DatabaseHandle,
  input: CreateJournalEntryInput,
  opts?: { ignorePeriodLock?: boolean },
): Promise<{ id: number; entryNo: string }> {
  return withTransaction(db, async () => {
    const normalized = await validateEntryInput(db, input, {
      requireActiveAccounts: true,
      ignorePeriodLock: opts?.ignorePeriodLock === true,
    });
    return writeEntry(db, normalized);
  });
}

/* ------------------------------------------------------------------ */
/* Reversal                                                            */
/* ------------------------------------------------------------------ */

async function findActiveSourceEntry(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
): Promise<{ id: number } | null> {
  return db
    .prepare(
      `SELECT id FROM journal_entries
        WHERE source_type = ? AND source_id = ?
          AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL
        ORDER BY id DESC LIMIT 1`,
    )
    .bind(sourceType, sourceId)
    .first<{ id: number }>();
}

export async function reverseEntry(
  db: DatabaseHandle,
  entryId: number,
  opts?: {
    date?: string;
    reason?: string;
    createdBy?: string | null;
    ignorePeriodLock?: boolean;
  },
): Promise<number | null> {
  if (!isPositiveSafeInt(entryId)) return null;
  return withTransaction(db, async () => {
    const original = await db
      .prepare(
        `SELECT id, entry_no, entry_date, description, source_type, source_id,
                source_ref, reverses_entry_id, voided_by_entry_id, created_by
           FROM journal_entries WHERE id = ?`,
      )
      .bind(entryId)
      .first<EntryRow>();
    if (!original) return null;
    if (original.voided_by_entry_id !== null) return null;

    let date = trimmedOrNull(opts?.date);
    if (date === null) date = await todayStoreDate(db);
    if (!isCalendarDate(date)) {
      throw new AccountingError('INVALID_DATE', 422, 'date must be a valid YYYY-MM-DD date', { date });
    }
    const ignorePeriodLock = opts?.ignorePeriodLock === true;
    if (!ignorePeriodLock) {
      // Both the original entry date and the reversal date must be open.
      await assertPeriodOpen(db, original.entry_date);
      await assertPeriodOpen(db, date);
    }
    const reason = trimmedOrNull(opts?.reason);
    const baseDescription = `عكس القيد ${original.entry_no}${reason ? ` — ${reason}` : ''}`;
    const description = baseDescription.length > 300 ? baseDescription.slice(0, 300) : baseDescription;

    const { results: originalLines } = await db
      .prepare(
        `SELECT account_id, debit_usd_cents, credit_usd_cents, memo, party_type,
                party_id, party_name, currency, amount_minor, cost_center_id
           FROM journal_lines WHERE entry_id = ? ORDER BY id ASC`,
      )
      .bind(original.id)
      .all<LineRow>();
    if (originalLines.length === 0) return null;

    const lines: PostingLineInput[] = originalLines.map((line) => ({
      accountId: line.account_id,
      debitUsdCents: line.credit_usd_cents,
      creditUsdCents: line.debit_usd_cents,
      memo: line.memo ? `عكس: ${line.memo}` : 'عكس',
      partyType: line.party_type,
      partyId: line.party_id,
      partyName: line.party_name,
      currency: line.currency,
      amountMinor: line.amount_minor,
      costCenterId: line.cost_center_id ?? null,
    }));

    const input: CreateJournalEntryInput = {
      entryDate: date,
      description,
      note: reason,
      sourceType: 'reversal',
      sourceId: original.id,
      sourceRef: original.entry_no,
      reversesEntryId: original.id,
      createdBy: opts?.createdBy ?? original.created_by ?? 'system',
      lines,
    };

    const normalized = await validateEntryInput(db, input, {
      requireActiveAccounts: false,
      ignorePeriodLock,
    });
    const { id: reversalId } = await writeEntry(db, normalized);
    const updated = await db
      .prepare(
        `UPDATE journal_entries
            SET voided_by_entry_id = ?
          WHERE id = ? AND voided_by_entry_id IS NULL`,
      )
      .bind(reversalId, original.id)
      .run();
    if (Number(updated.meta.changes) !== 1) {
      throw new AccountingError('ENTRY_ALREADY_VOIDED', 409, 'Entry was already voided');
    }
    return reversalId;
  });
}

export async function reverseSource(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
  opts?: {
    date?: string;
    reason?: string;
    createdBy?: string | null;
    ignorePeriodLock?: boolean;
  },
): Promise<number | null> {
  if (typeof sourceType !== 'string' || sourceType.trim().length === 0) return null;
  if (!isPositiveSafeInt(sourceId)) return null;
  const active = await findActiveSourceEntry(db, sourceType.trim(), sourceId);
  if (!active) return null;
  return reverseEntry(db, Number(active.id), opts);
}

export async function repostSource(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
  opts?: { createdBy?: string | null; ignorePeriodLock?: boolean },
): Promise<number | null> {
  return withTransaction(db, async () => {
    const active = await findActiveSourceEntry(db, sourceType, sourceId);
    if (active) {
      const reversalId = await reverseEntry(db, Number(active.id), {
        reason: 'إعادة ترحيل',
        createdBy: opts?.createdBy ?? null,
        ignorePeriodLock: opts?.ignorePeriodLock === true,
      });
      if (reversalId === null) return null;
    }
    return postSource(db, sourceType, sourceId, {
      createdBy: opts?.createdBy ?? null,
      ignorePeriodLock: opts?.ignorePeriodLock === true,
    });
  });
}

/* ------------------------------------------------------------------ */
/* Line aggregation                                                    */
/* ------------------------------------------------------------------ */

interface DraftAccumulator {
  accountId: number;
  memo: string | null;
  partyType: 'customer' | 'supplier' | 'other' | null;
  partyId: number | null;
  partyName: string | null;
  currency: 'USD' | 'TL' | 'SYP' | null;
  amountMinor: number | null;
  debit: number;
  credit: number;
}

/**
 * Combine lines that share the same account + party + memo + currency memo.
 * Zero lines are dropped; any accidental debit/credit collision on the same
 * key is netted so every output line remains single-sided.
 */
function aggregateLines(input: PostingLineInput[]): PostingLineInput[] {
  const map = new Map<string, DraftAccumulator>();
  for (const raw of input) {
    const debit = raw.debitUsdCents ?? 0;
    const credit = raw.creditUsdCents ?? 0;
    if (debit === 0 && credit === 0) continue;
    if (!isNonNegativeSafeInt(debit) || !isNonNegativeSafeInt(credit)) {
      throw new AccountingError('VALIDATION_ERROR', 500, 'Generated journal line has invalid amounts');
    }
    if (debit > 0 && credit > 0) {
      throw new AccountingError('VALIDATION_ERROR', 500, 'Generated journal line has both debit and credit');
    }
    const partyType = raw.partyType ?? null;
    const partyId = raw.partyId ?? null;
    const partyName = trimmedOrNull(raw.partyName);
    const memo = trimmedOrNull(raw.memo);
    const currency = raw.currency ?? null;
    const amountMinor = raw.amountMinor ?? null;
    const key = [
      raw.accountId,
      partyType ?? '',
      partyId ?? '',
      partyName ?? '',
      memo ?? '',
      currency ?? '',
      amountMinor ?? '',
    ].join('|');
    const existing = map.get(key);
    if (existing) {
      existing.debit += debit;
      existing.credit += credit;
    } else {
      map.set(key, {
        accountId: raw.accountId,
        memo,
        partyType,
        partyId,
        partyName,
        currency,
        amountMinor,
        debit,
        credit,
      });
    }
  }

  const out: PostingLineInput[] = [];
  for (const acc of map.values()) {
    let debit = acc.debit;
    let credit = acc.credit;
    if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit)) {
      throw new AccountingError('VALIDATION_ERROR', 500, 'Aggregated journal amounts exceed safe integers');
    }
    if (debit > 0 && credit > 0) {
      const net = debit - credit;
      if (net === 0) continue;
      if (net > 0) {
        debit = net;
        credit = 0;
      } else {
        credit = -net;
        debit = 0;
      }
    }
    if (debit === 0 && credit === 0) continue;
    const line: PostingLineInput = {
      accountId: acc.accountId,
      memo: acc.memo,
      partyType: acc.partyType,
      partyId: acc.partyId,
      partyName: acc.partyName,
      currency: acc.currency,
      amountMinor: acc.amountMinor,
    };
    if (debit > 0) line.debitUsdCents = debit;
    if (credit > 0) line.creditUsdCents = credit;
    out.push(line);
  }
  return out;
}

function sumSafe(values: number[]): number {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total)) {
      throw new AccountingError('VALIDATION_ERROR', 500, 'Journal totals exceed the safe integer range');
    }
  }
  return total;
}

/* ------------------------------------------------------------------ */
/* FX helpers                                                          */
/* ------------------------------------------------------------------ */

interface ExchangeRateRow {
  id: number;
  currency: 'TL' | 'SYP';
  effective_date: string;
  units_per_usd: string;
}

async function latestRateOnOrBefore(
  db: DatabaseHandle,
  currency: 'TL' | 'SYP',
  date: string,
): Promise<FxRate | null> {
  const row = await db
    .prepare(
      `SELECT id, currency, effective_date, units_per_usd
         FROM exchange_rates
        WHERE currency = ? AND effective_date <= ?
        ORDER BY effective_date DESC, id DESC
        LIMIT 1`,
    )
    .bind(currency, date)
    .first<ExchangeRateRow>();
  if (!row) return null;
  return {
    id: Number(row.id),
    currency: row.currency,
    effectiveDate: row.effective_date,
    unitsPerUsd: row.units_per_usd,
  };
}

async function convertMinorToUsdCents(
  db: DatabaseHandle,
  minor: number,
  currency: 'USD' | 'TL' | 'SYP',
  onDate: string,
): Promise<number | null> {
  if (!isNonNegativeSafeInt(minor)) return null;
  if (currency === 'USD') return minor;
  const rate = await latestRateOnOrBefore(db, currency, onDate);
  if (!rate) return null;
  try {
    const usd = netUsdCentsFromPaymentMinor(minor, rate, currency);
    return isNonNegativeSafeInt(usd) ? usd : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Source builders                                                     */
/* ------------------------------------------------------------------ */

type BuiltEntry = CreateJournalEntryInput;

const METHOD_ACCOUNT: Record<string, string> = {
  cash: 'cash',
  shamcash: 'shamcash',
  card: 'bank',
  wallet: 'wallet',
  credit: 'ar',
  points: 'sales_discounts',
};

const REFUND_METHOD_ACCOUNT: Record<string, string> = {
  cash: 'cash',
  shamcash: 'shamcash',
  card: 'bank',
  wallet: 'wallet',
  credit: 'store_credit',
};

const PAYMENT_ACCOUNT: Record<string, string> = {
  cash: 'cash',
  shamcash: 'shamcash',
  card: 'bank',
  wallet: 'wallet',
};

const EXPENSE_CATEGORY_KEYS = new Set([
  'rent',
  'salaries',
  'utilities',
  'transport',
  'maintenance',
  'supplies',
  'marketing',
  'other',
]);

async function buildSaleEntry(
  db: DatabaseHandle,
  saleId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const sale = await db
    .prepare(
      `SELECT id, receipt_no, business_date, net_usd_cents, subtotal_usd_cents,
              discount_usd_cents, tax_usd_cents, payment_method, actor, customer_id,
              customer_name
         FROM sales WHERE id = ?`,
    )
    .bind(saleId)
    .first<{
      id: number;
      receipt_no: string;
      business_date: string;
      net_usd_cents: number;
      subtotal_usd_cents: number;
      discount_usd_cents: number;
      tax_usd_cents: number;
      payment_method: string;
      actor: string | null;
      customer_id: number | null;
      customer_name: string | null;
    }>();
  if (!sale) return null;

  const { results: items } = await db
    .prepare(
      `SELECT base_qty, unit_cost_usd_cents, net_ex_tax_usd_cents, net_line_total_usd_cents
         FROM sale_items WHERE sale_id = ? ORDER BY id ASC`,
    )
    .bind(saleId)
    .all<{
      base_qty: number;
      unit_cost_usd_cents: number;
      net_ex_tax_usd_cents: number | null;
      net_line_total_usd_cents: number;
    }>();

  const cogs = sumSafe(
    items.map(
      (item) =>
        (Number(item.base_qty) || 0) * (Number(item.unit_cost_usd_cents) || 0),
    ),
  );
  const netExTaxSum = sumSafe(
    items.map((item) => {
      const value = item.net_ex_tax_usd_cents ?? item.net_line_total_usd_cents ?? 0;
      return Number(value) || 0;
    }),
  );

  const discount = Number(sale.discount_usd_cents) || 0;
  const tax = Number(sale.tax_usd_cents) || 0;
  const net = Number(sale.net_usd_cents) || 0;
  const revenueGrossExTax = netExTaxSum + discount;

  const { results: paymentRows } = await db
    .prepare(
      `SELECT method, SUM(usd_cents) AS usd_cents
         FROM sale_payments WHERE sale_id = ? GROUP BY method ORDER BY method ASC`,
    )
    .bind(saleId)
    .all<{ method: string; usd_cents: number }>();

  let payments: { method: string; usdCents: number }[];
  if (paymentRows.length > 0) {
    payments = paymentRows.map((row) => ({
      method: row.method,
      usdCents: Number(row.usd_cents) || 0,
    }));
  } else {
    payments = [{ method: sale.payment_method, usdCents: net }];
  }

  const customerName = trimmedOrNull(sale.customer_name);
  const lines: PostingLineInput[] = [];
  for (const payment of payments) {
    if (!isPositiveSafeInt(payment.usdCents)) continue;
    const accountKey = METHOD_ACCOUNT[payment.method];
    if (!accountKey) continue;
    // Credit (store account / آجل) posts to AR and must carry the customer
    // party tag so party statements include the invoice.
    const partyFields: Partial<PostingLineInput> =
      payment.method === 'credit'
        ? {
            partyType: 'customer',
            partyId: sale.customer_id ?? null,
            partyName: customerName,
          }
        : {};
    lines.push({
      accountId: await systemAccountId(db, accountKey),
      debitUsdCents: payment.usdCents,
      ...partyFields,
    });
  }

  if (discount > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'sales_discounts'),
      debitUsdCents: discount,
    });
  }

  if (cogs > 0) {
    lines.push({ accountId: await systemAccountId(db, 'cogs'), debitUsdCents: cogs });
    lines.push({ accountId: await systemAccountId(db, 'inventory'), creditUsdCents: cogs });
  }

  if (revenueGrossExTax > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'sales_revenue'),
      creditUsdCents: revenueGrossExTax,
    });
  }
  if (tax > 0) {
    lines.push({ accountId: await systemAccountId(db, 'tax_payable'), creditUsdCents: tax });
  }

  // Balance plug: normally equals paymentTotal - net (cash over/short).
  const totalDebit = sumSafe(lines.map((line) => line.debitUsdCents ?? 0));
  const totalCredit = sumSafe(lines.map((line) => line.creditUsdCents ?? 0));
  const residual = totalDebit - totalCredit;
  if (residual > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'cash_over_short'),
      creditUsdCents: residual,
    });
  } else if (residual < 0) {
    lines.push({
      accountId: await systemAccountId(db, 'cash_over_short'),
      debitUsdCents: -residual,
    });
  }

  const finalLines = aggregateLines(lines);
  if (finalLines.length === 0) return null;
  return {
    entryDate: sale.business_date,
    description: `فاتورة بيع ${sale.receipt_no}`,
    sourceType: 'sale',
    sourceId: sale.id,
    sourceRef: sale.receipt_no,
    createdBy: createdByOpt ?? trimmedOrNull(sale.actor) ?? 'system',
    lines: finalLines,
  };
}

async function buildRefundEntry(
  db: DatabaseHandle,
  refundId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const refund = await db
    .prepare(
      `SELECT r.id, r.sale_id, r.business_date, r.net_usd_cents, r.tax_usd_cents,
              COALESCE(r.refund_method, r.payment_method) AS effective_method,
              r.actor, s.receipt_no AS sale_receipt_no, s.customer_name, s.customer_id
         FROM refunds r
         JOIN sales s ON s.id = r.sale_id
        WHERE r.id = ?`,
    )
    .bind(refundId)
    .first<{
      id: number;
      sale_id: number;
      business_date: string;
      net_usd_cents: number;
      tax_usd_cents: number;
      effective_method: string;
      actor: string | null;
      sale_receipt_no: string | null;
      customer_name: string | null;
      customer_id: number | null;
    }>();
  if (!refund) return null;

  const { results: items } = await db
    .prepare('SELECT cost_usd_cents, restock FROM refund_items WHERE refund_id = ? ORDER BY id ASC')
    .bind(refundId)
    .all<{ cost_usd_cents: number; restock: number }>();
  const restockCost = sumSafe(
    items
      .filter((item) => Number(item.restock) === 1)
      .map((item) => Number(item.cost_usd_cents) || 0),
  );

  const net = Number(refund.net_usd_cents) || 0;
  const tax = Number(refund.tax_usd_cents) || 0;
  const revenueContra = net - tax;

  const method = String(refund.effective_method || 'cash');
  const accountKey = REFUND_METHOD_ACCOUNT[method] ?? 'cash';
  const paymentAccountId = await systemAccountId(db, accountKey);

  const customerName = trimmedOrNull(refund.customer_name);
  const party =
    method === 'credit' && customerName !== null
      ? {
          partyType: 'customer' as const,
          partyId: refund.customer_id ?? null,
          partyName: customerName,
        }
      : {};

  const lines: PostingLineInput[] = [];
  if (revenueContra > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'sales_returns'),
      debitUsdCents: revenueContra,
    });
  }
  if (tax > 0) {
    lines.push({ accountId: await systemAccountId(db, 'tax_payable'), debitUsdCents: tax });
  }
  if (net > 0) {
    lines.push({ accountId: paymentAccountId, creditUsdCents: net, ...party });
  }
  if (restockCost > 0) {
    lines.push({ accountId: await systemAccountId(db, 'inventory'), debitUsdCents: restockCost });
    lines.push({ accountId: await systemAccountId(db, 'cogs'), creditUsdCents: restockCost });
  }

  const finalLines = aggregateLines(lines);
  if (finalLines.length === 0) return null;
  const receiptNo = trimmedOrNull(refund.sale_receipt_no);
  return {
    entryDate: refund.business_date,
    description: `مرتجع بيع — فاتورة ${receiptNo ?? refund.id}`,
    sourceType: 'refund',
    sourceId: refund.id,
    sourceRef: receiptNo ?? String(refund.id),
    createdBy: createdByOpt ?? trimmedOrNull(refund.actor) ?? 'system',
    lines: finalLines,
  };
}

async function buildPurchaseEntry(
  db: DatabaseHandle,
  purchaseId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const purchase = await db
    .prepare(
      `SELECT p.id, p.supplier_id, s.name AS supplier_name, p.invoice_ref,
              p.received_at, p.total_cost_usd_cents, p.landed_cost_usd_cents,
              p.tax_usd_cents, p.actor
         FROM purchases p
         JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.id = ?`,
    )
    .bind(purchaseId)
    .first<{
      id: number;
      supplier_id: number;
      supplier_name: string;
      invoice_ref: string | null;
      received_at: string;
      total_cost_usd_cents: number;
      landed_cost_usd_cents: number;
      tax_usd_cents: number;
      actor: string | null;
    }>();
  if (!purchase) return null;

  const total = Number(purchase.total_cost_usd_cents) || 0;
  const landed = Number(purchase.landed_cost_usd_cents) || 0;
  const tax = Number(purchase.tax_usd_cents) || 0;
  const inventoryTotal = sumSafe([total, landed]);
  if (inventoryTotal <= 0 && tax <= 0) return null;

  const supplierName = trimmedOrNull(purchase.supplier_name) ?? `#${purchase.supplier_id}`;
  const invoiceRef = trimmedOrNull(purchase.invoice_ref);
  // Dr inventory (items + landed), Dr input VAT (tax_receivable),
  // Cr AP (items + input VAT, supplier party), Cr accrued liabilities (landed).
  const payableTotal = sumSafe([total, tax]);

  const lines: PostingLineInput[] = [];
  if (inventoryTotal > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'inventory'),
      debitUsdCents: inventoryTotal,
    });
  }
  if (tax > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'tax_receivable'),
      debitUsdCents: tax,
    });
  }
  if (payableTotal > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'ap'),
      creditUsdCents: payableTotal,
      partyType: 'supplier',
      partyId: purchase.supplier_id,
      partyName: supplierName,
    });
  }
  if (landed > 0) {
    lines.push({
      accountId: await systemAccountId(db, 'accrued_liabilities'),
      creditUsdCents: landed,
    });
  }

  const finalLines = aggregateLines(lines);
  if (finalLines.length === 0) return null;
  // `received_at` is an ISO instant, while the purchase's accounting date is
  // the store-local receipt date. Slicing the ISO string used the UTC date and
  // moved late-evening Damascus receipts into the previous accounting day.
  const date = await businessDateFromTimestamp(db, purchase.received_at);
  return {
    entryDate: date,
    description: `فاتورة شراء ${invoiceRef ?? purchase.id} — ${supplierName}`,
    sourceType: 'purchase',
    sourceId: purchase.id,
    sourceRef: invoiceRef ?? String(purchase.id),
    createdBy: createdByOpt ?? trimmedOrNull(purchase.actor) ?? 'system',
    lines: finalLines,
  };
}

/**
 * Purchase returns (debit notes) stay pre-tax in v5.0: the purchase_returns
 * schema has no tax columns, so there is no input-VAT reversal here.
 */
async function buildPurchaseReturnEntry(
  db: DatabaseHandle,
  returnId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT r.id, r.return_no, r.supplier_id, s.name AS supplier_name,
              r.business_date, r.total_usd_cents, r.actor
         FROM purchase_returns r
         JOIN suppliers s ON s.id = r.supplier_id
        WHERE r.id = ?`,
    )
    .bind(returnId)
    .first<{
      id: number;
      return_no: string;
      supplier_id: number;
      supplier_name: string;
      business_date: string;
      total_usd_cents: number;
      actor: string | null;
    }>();
  if (!row) return null;

  const total = Number(row.total_usd_cents) || 0;
  if (total <= 0) return null;
  const supplierName = trimmedOrNull(row.supplier_name) ?? `#${row.supplier_id}`;
  const lines = aggregateLines([
    {
      accountId: await systemAccountId(db, 'ap'),
      debitUsdCents: total,
      partyType: 'supplier',
      partyId: row.supplier_id,
      partyName: supplierName,
    },
    { accountId: await systemAccountId(db, 'inventory'), creditUsdCents: total },
  ]);
  if (lines.length === 0) return null;
  return {
    entryDate: row.business_date,
    description: `مرتجع مشتريات ${row.return_no}`,
    sourceType: 'purchase_return',
    sourceId: row.id,
    sourceRef: row.return_no,
    createdBy: createdByOpt ?? trimmedOrNull(row.actor) ?? 'system',
    lines,
  };
}

async function buildSupplierPaymentEntry(
  db: DatabaseHandle,
  paymentId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  let hasOffsetCol = false;
  try {
    const { results: cols } = await db
      .prepare('PRAGMA table_info(supplier_payments)')
      .bind()
      .all<{ name: string }>();
    hasOffsetCol = cols.some((col) => col.name === 'offset_sale_id');
  } catch {
    hasOffsetCol = false;
  }

  const row = await db
    .prepare(
      hasOffsetCol
        ? `SELECT sp.id, sp.supplier_id, s.name AS supplier_name, sp.amount_usd_cents,
                  sp.method, sp.reference, sp.paid_at, sp.actor, sp.voided_at,
                  sp.offset_sale_id, os.customer_id AS offset_customer_id,
                  os.customer_name AS offset_customer_name,
                  os.receipt_no AS offset_receipt_no
             FROM supplier_payments sp
             JOIN suppliers s ON s.id = sp.supplier_id
             LEFT JOIN sales os ON os.id = sp.offset_sale_id
            WHERE sp.id = ?`
        : `SELECT sp.id, sp.supplier_id, s.name AS supplier_name, sp.amount_usd_cents,
                  sp.method, sp.reference, sp.paid_at, sp.actor, sp.voided_at,
                  NULL AS offset_sale_id, NULL AS offset_customer_id,
                  NULL AS offset_customer_name, NULL AS offset_receipt_no
             FROM supplier_payments sp
             JOIN suppliers s ON s.id = sp.supplier_id
            WHERE sp.id = ?`,
    )
    .bind(paymentId)
    .first<{
      id: number;
      supplier_id: number;
      supplier_name: string;
      amount_usd_cents: number;
      method: string;
      reference: string | null;
      paid_at: string;
      actor: string | null;
      voided_at: string | null;
      offset_sale_id: number | null;
      offset_customer_id: number | null;
      offset_customer_name: string | null;
      offset_receipt_no: string | null;
    }>();
  if (!row || row.voided_at !== null) return null;

  const amount = Number(row.amount_usd_cents) || 0;
  if (amount <= 0) return null;
  const supplierName = trimmedOrNull(row.supplier_name) ?? `#${row.supplier_id}`;
  const reference = trimmedOrNull(row.reference);
  const isSaleOffset = row.offset_sale_id !== null && row.offset_sale_id !== undefined;

  const creditLine: PostingLineInput = isSaleOffset
    ? {
        accountId: await systemAccountId(db, 'ar'),
        creditUsdCents: amount,
        partyType: 'customer',
        partyId: row.offset_customer_id ?? null,
        partyName: trimmedOrNull(row.offset_customer_name) ?? supplierName,
      }
    : {
        accountId: await systemAccountId(db, PAYMENT_ACCOUNT[row.method] ?? 'cash'),
        creditUsdCents: amount,
      };

  const lines = aggregateLines([
    {
      accountId: await systemAccountId(db, 'ap'),
      debitUsdCents: amount,
      partyType: 'supplier',
      partyId: row.supplier_id,
      partyName: supplierName,
    },
    creditLine,
  ]);
  if (lines.length === 0) return null;
  const offsetRef = trimmedOrNull(row.offset_receipt_no) ?? reference ?? String(row.id);
  return {
    entryDate: String(row.paid_at ?? '').slice(0, 10),
    description: isSaleOffset
      ? `مقاصة فاتورة بيع ${offsetRef} — ${supplierName}`
      : `سند دفع مورد ${reference ?? row.id} — ${supplierName}`,
    sourceType: 'supplier_payment',
    sourceId: row.id,
    sourceRef: isSaleOffset ? offsetRef : (reference ?? String(row.id)),
    createdBy: createdByOpt ?? trimmedOrNull(row.actor) ?? 'system',
    lines,
  };
}

async function buildExpenseEntry(
  db: DatabaseHandle,
  expenseId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT id, business_date, category, amount_usd_cents, payment_method,
              actor, voided_at
         FROM expenses WHERE id = ?`,
    )
    .bind(expenseId)
    .first<{
      id: number;
      business_date: string;
      category: string;
      amount_usd_cents: number;
      payment_method: string;
      actor: string | null;
      voided_at: string | null;
    }>();
  if (!row || row.voided_at !== null) return null;

  const amount = Number(row.amount_usd_cents) || 0;
  if (amount <= 0) return null;
  const category = String(row.category ?? '');
  const expenseKey = EXPENSE_CATEGORY_KEYS.has(category) ? `exp_${category}` : 'exp_other';
  const paymentAccountKey = PAYMENT_ACCOUNT[row.payment_method] ?? 'cash';

  const lines = aggregateLines([
    { accountId: await systemAccountId(db, expenseKey), debitUsdCents: amount },
    { accountId: await systemAccountId(db, paymentAccountKey), creditUsdCents: amount },
  ]);
  if (lines.length === 0) return null;
  return {
    entryDate: row.business_date,
    description: `مصروف ${category}`,
    sourceType: 'expense',
    sourceId: row.id,
    sourceRef: String(row.id),
    createdBy: createdByOpt ?? trimmedOrNull(row.actor) ?? 'system',
    lines,
  };
}

async function buildCashMovementEntry(
  db: DatabaseHandle,
  movementId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT id, business_date, kind, currency, amount_minor, reason, note, actor
         FROM cash_movements WHERE id = ?`,
    )
    .bind(movementId)
    .first<{
      id: number;
      business_date: string;
      kind: string;
      currency: 'USD' | 'TL' | 'SYP';
      amount_minor: number;
      reason: string;
      note: string | null;
      actor: string | null;
    }>();
  if (!row) return null;
  if (row.kind !== 'pay_in' && row.kind !== 'pay_out' && row.kind !== 'drop') return null;

  const minor = Number(row.amount_minor) || 0;
  if (minor <= 0) return null;
  const amountUsd = await convertMinorToUsdCents(db, minor, row.currency, row.business_date);
  if (amountUsd === null || amountUsd <= 0) return null;

  const reason = trimmedOrNull(row.reason) ?? String(row.id);
  const memo = reason;
  let debitKey: string;
  let creditKey: string;
  if (row.kind === 'pay_in') {
    debitKey = 'cash';
    creditKey = 'owner_current';
  } else if (row.kind === 'pay_out') {
    debitKey = 'owner_current';
    creditKey = 'cash';
  } else {
    debitKey = 'safe';
    creditKey = 'cash';
  }

  const lines = aggregateLines([
    {
      accountId: await systemAccountId(db, debitKey),
      debitUsdCents: amountUsd,
      memo,
      currency: row.currency,
      amountMinor: minor,
    },
    {
      accountId: await systemAccountId(db, creditKey),
      creditUsdCents: amountUsd,
      memo,
      currency: row.currency,
      amountMinor: minor,
    },
  ]);
  if (lines.length === 0) return null;
  return {
    entryDate: row.business_date,
    description: `حركة نقدية — ${row.kind} (${reason})`,
    sourceType: 'cash_movement',
    sourceId: row.id,
    sourceRef: reason,
    createdBy: createdByOpt ?? trimmedOrNull(row.actor) ?? 'system',
    lines,
  };
}

async function buildInventoryAdjustmentEntry(
  db: DatabaseHandle,
  movementId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT m.id, m.product_id, m.qty_delta, m.type, m.reason, m.note,
              m.reference_type, m.actor, m.created_at,
              p.cost_usd_cents, p.name_ar, p.name_en
         FROM inventory_movements m
         JOIN products p ON p.id = m.product_id
        WHERE m.id = ?`,
    )
    .bind(movementId)
    .first<{
      id: number;
      product_id: number;
      qty_delta: number;
      type: string;
      reason: string | null;
      note: string | null;
      reference_type: string | null;
      actor: string | null;
      created_at: string;
      cost_usd_cents: number;
      name_ar: string | null;
      name_en: string | null;
    }>();
  if (!row) return null;
  if (row.type !== 'adjustment') return null;
  const qtyDelta = Number(row.qty_delta) || 0;
  if (qtyDelta === 0) return null;
  if (trimmedOrNull(row.reason) === 'return_to_supplier') return null;
  if (trimmedOrNull(row.reference_type) === 'purchase_return') return null;

  const unitCost = Number(row.cost_usd_cents) || 0;
  const cost = Math.abs(qtyDelta) * unitCost;
  if (!Number.isSafeInteger(cost) || cost <= 0) return null;

  const reason = trimmedOrNull(row.reason);
  const note = trimmedOrNull(row.note);
  const isOpening = reason === 'opening' || note === 'opening stock';
  const counterKey = isOpening ? 'opening_equity' : 'inventory_adjustments';
  const inventoryId = await systemAccountId(db, 'inventory');
  const counterId = await systemAccountId(db, counterKey);

  const lines: PostingLineInput[] =
    qtyDelta > 0
      ? [
          { accountId: inventoryId, debitUsdCents: cost },
          { accountId: counterId, creditUsdCents: cost },
        ]
      : [
          { accountId: counterId, debitUsdCents: cost },
          { accountId: inventoryId, creditUsdCents: cost },
        ];

  const productName =
    trimmedOrNull(row.name_ar) ?? trimmedOrNull(row.name_en) ?? `#${row.product_id}`;
  const finalLines = aggregateLines(lines);
  if (finalLines.length === 0) return null;
  return {
    entryDate: String(row.created_at ?? '').slice(0, 10),
    description: `تسوية مخزون — ${productName} #${row.id}`,
    sourceType: 'inventory_adjustment',
    sourceId: row.id,
    sourceRef: String(row.id),
    createdBy: createdByOpt ?? trimmedOrNull(row.actor) ?? 'system',
    lines: finalLines,
  };
}

async function buildChequeClearedEntry(
  db: DatabaseHandle,
  chequeId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT id, cheque_no, direction, party_type, party_name, amount_usd_cents,
              status, cleared_at, created_by
         FROM cheques WHERE id = ?`,
    )
    .bind(chequeId)
    .first<{
      id: number;
      cheque_no: string;
      direction: 'incoming' | 'outgoing';
      party_type: 'customer' | 'supplier' | 'other';
      party_name: string;
      amount_usd_cents: number;
      status: string;
      cleared_at: string | null;
      created_by: string | null;
    }>();
  if (!row || row.status !== 'cleared') return null;
  const amount = Number(row.amount_usd_cents) || 0;
  if (amount <= 0) return null;

  let date = String(row.cleared_at ?? '').trim().slice(0, 10);
  if (!isCalendarDate(date)) date = await todayStoreDate(db);

  const partyName = trimmedOrNull(row.party_name) ?? '';
  const partyType = row.party_type;
  const bankId = await systemAccountId(db, 'bank');

  const lines: PostingLineInput[] = [];
  let description: string;
  if (row.direction === 'incoming') {
    lines.push({ accountId: bankId, debitUsdCents: amount });
    lines.push({
      accountId: await systemAccountId(db, 'ar'),
      creditUsdCents: amount,
      partyType,
      partyName,
    });
    description = `تحصيل شيك وارد رقم ${row.cheque_no} — ${partyName}`;
  } else {
    lines.push({
      accountId: await systemAccountId(db, 'ap'),
      debitUsdCents: amount,
      partyType,
      partyName,
    });
    lines.push({ accountId: bankId, creditUsdCents: amount });
    description = `صرف شيك صادر رقم ${row.cheque_no} — ${partyName}`;
  }

  const finalLines = aggregateLines(lines);
  if (finalLines.length === 0) return null;
  return {
    entryDate: date,
    description,
    sourceType: 'cheque_cleared',
    sourceId: row.id,
    sourceRef: row.cheque_no,
    createdBy: createdByOpt ?? trimmedOrNull(row.created_by) ?? 'system',
    lines: finalLines,
  };
}

async function buildFixedAssetEntry(
  db: DatabaseHandle,
  assetId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT fa.id, fa.code, fa.name_ar, fa.name_en, fa.purchase_date,
              fa.cost_usd_cents, fa.funding_account_id, fa.created_by,
              a.active AS funding_active, a.type AS funding_type
         FROM fixed_assets fa
         LEFT JOIN accounts a ON a.id = fa.funding_account_id
        WHERE fa.id = ?`,
    )
    .bind(assetId)
    .first<{
      id: number;
      code: string | null;
      name_ar: string;
      name_en: string;
      purchase_date: string;
      cost_usd_cents: number;
      funding_account_id: number;
      created_by: string | null;
      funding_active: number | null;
      funding_type: string | null;
    }>();
  if (!row) return null;

  const cost = Number(row.cost_usd_cents) || 0;
  if (cost <= 0) return null;
  const fundingType = row.funding_type;
  if (
    row.funding_active === null ||
    Number(row.funding_active) !== 1 ||
    (fundingType !== 'asset' && fundingType !== 'liability' && fundingType !== 'equity')
  ) {
    throw new AccountingError(
      'INVALID_FUNDING_ACCOUNT',
      422,
      'Funding account must be an active asset, liability, or equity account',
      { fundingAccountId: row.funding_account_id },
    );
  }

  const lines = aggregateLines([
    { accountId: await systemAccountId(db, 'fixed_assets'), debitUsdCents: cost },
    { accountId: row.funding_account_id, creditUsdCents: cost },
  ]);
  if (lines.length === 0) return null;
  const name = trimmedOrNull(row.name_ar) ?? trimmedOrNull(row.name_en) ?? `#${row.id}`;
  const code = trimmedOrNull(row.code);
  return {
    entryDate: row.purchase_date,
    description: `شراء أصل ثابت — ${name}`,
    sourceType: 'fixed_asset',
    sourceId: row.id,
    sourceRef: code ?? String(row.id),
    createdBy: createdByOpt ?? trimmedOrNull(row.created_by) ?? 'system',
    lines,
  };
}

function lastDayOfPeriod(period: string): string {
  const match = PERIOD_PATTERN.exec(period);
  if (!match) {
    throw new AccountingError('VALIDATION_ERROR', 422, 'Depreciation period must be YYYY-MM', {
      period,
    });
  }
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${period}-${String(lastDay).padStart(2, '0')}`;
}

async function buildDepreciationEntry(
  db: DatabaseHandle,
  depreciationId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const row = await db
    .prepare(
      `SELECT d.id, d.asset_id, d.period, d.amount_usd_cents, d.created_by,
              fa.code AS asset_code, fa.name_ar, fa.name_en
         FROM fixed_asset_depreciations d
         JOIN fixed_assets fa ON fa.id = d.asset_id
        WHERE d.id = ?`,
    )
    .bind(depreciationId)
    .first<{
      id: number;
      asset_id: number;
      period: string;
      amount_usd_cents: number;
      created_by: string | null;
      asset_code: string | null;
      name_ar: string | null;
      name_en: string | null;
    }>();
  if (!row) return null;

  const amount = Number(row.amount_usd_cents) || 0;
  if (amount <= 0) return null;
  const entryDate = lastDayOfPeriod(row.period);

  const lines = aggregateLines([
    { accountId: await systemAccountId(db, 'depreciation_expense'), debitUsdCents: amount },
    { accountId: await systemAccountId(db, 'accum_depreciation'), creditUsdCents: amount },
  ]);
  if (lines.length === 0) return null;

  const assetName =
    trimmedOrNull(row.name_ar) ?? trimmedOrNull(row.name_en) ?? `#${row.asset_id}`;
  const assetRef = trimmedOrNull(row.asset_code) ?? String(row.asset_id);
  const sourceRef = `${assetRef}/${row.period}`;
  return {
    entryDate,
    description: `إهلاك ${row.period} — ${assetName}`,
    sourceType: 'fixed_asset_depreciation',
    sourceId: row.id,
    sourceRef,
    createdBy: createdByOpt ?? trimmedOrNull(row.created_by) ?? 'system',
    lines,
  };
}

async function earliestShift(
  db: DatabaseHandle,
): Promise<{ id: number; business_date: string } | null> {
  return db
    .prepare('SELECT id, business_date FROM shifts ORDER BY business_date ASC, id ASC LIMIT 1')
    .bind()
    .first<{ id: number; business_date: string }>();
}

async function buildOpeningBalanceEntry(
  db: DatabaseHandle,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  const shift = await earliestShift(db);
  if (!shift) return null;
  const { results: rows } = await db
    .prepare(
      `SELECT currency, opening_float_minor
         FROM shift_currency_totals
        WHERE shift_id = ?
        ORDER BY currency ASC`,
    )
    .bind(shift.id)
    .all<{ currency: 'USD' | 'TL' | 'SYP'; opening_float_minor: number }>();

  const usdParts: number[] = [];
  for (const row of rows) {
    const minor = Number(row.opening_float_minor) || 0;
    if (minor <= 0) continue;
    const usd = await convertMinorToUsdCents(db, minor, row.currency, shift.business_date);
    if (usd === null || usd <= 0) continue;
    usdParts.push(usd);
  }
  const total = sumSafe(usdParts);
  if (total <= 0) return null;

  const lines = aggregateLines([
    { accountId: await systemAccountId(db, 'cash'), debitUsdCents: total },
    { accountId: await systemAccountId(db, 'opening_equity'), creditUsdCents: total },
  ]);
  if (lines.length === 0) return null;
  return {
    entryDate: shift.business_date,
    description: 'الرصيد الافتتاحي للنقدية',
    sourceType: 'opening_balance',
    sourceId: 1,
    sourceRef: 'OPENING',
    createdBy: createdByOpt ?? 'system',
    lines,
  };
}

async function buildSourceEntry(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
  createdByOpt: string | null,
): Promise<BuiltEntry | null> {
  switch (sourceType) {
    case 'sale':
      return buildSaleEntry(db, sourceId, createdByOpt);
    case 'refund':
      return buildRefundEntry(db, sourceId, createdByOpt);
    case 'purchase':
      return buildPurchaseEntry(db, sourceId, createdByOpt);
    case 'purchase_return':
      return buildPurchaseReturnEntry(db, sourceId, createdByOpt);
    case 'supplier_payment':
      return buildSupplierPaymentEntry(db, sourceId, createdByOpt);
    case 'expense':
      return buildExpenseEntry(db, sourceId, createdByOpt);
    case 'cash_movement':
      return buildCashMovementEntry(db, sourceId, createdByOpt);
    case 'inventory_adjustment':
      return buildInventoryAdjustmentEntry(db, sourceId, createdByOpt);
    case 'cheque_cleared':
      return buildChequeClearedEntry(db, sourceId, createdByOpt);
    case 'fixed_asset':
      return buildFixedAssetEntry(db, sourceId, createdByOpt);
    case 'fixed_asset_depreciation':
      return buildDepreciationEntry(db, sourceId, createdByOpt);
    case 'opening_balance':
      return buildOpeningBalanceEntry(db, createdByOpt);
    default:
      return null;
  }
}

export async function postSource(
  db: DatabaseHandle,
  sourceType: string,
  sourceId: number,
  opts?: { createdBy?: string | null; ignorePeriodLock?: boolean },
): Promise<number | null> {
  if (typeof sourceType !== 'string' || sourceType.trim().length === 0) return null;
  if (!isPositiveSafeInt(sourceId)) return null;
  const type = sourceType.trim();
  // The opening balance is a single logical source keyed as (opening_balance, 1).
  const effectiveId = type === 'opening_balance' ? 1 : sourceId;

  const existing = await findActiveSourceEntry(db, type, effectiveId);
  if (existing) return Number(existing.id);

  const built = await buildSourceEntry(db, type, effectiveId, trimmedOrNull(opts?.createdBy));
  if (!built) return null;
  const lines = aggregateLines(
    built.lines.filter((line) => {
      const debit = line.debitUsdCents ?? 0;
      const credit = line.creditUsdCents ?? 0;
      return debit > 0 || credit > 0;
    }),
  );
  if (lines.length === 0) return null;

  try {
    const { id } = await createJournalEntry(db, { ...built, lines }, {
      ignorePeriodLock: opts?.ignorePeriodLock === true,
    });
    return id;
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const raced = await findActiveSourceEntry(db, type, effectiveId);
      if (raced) return Number(raced.id);
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Sync (backfill)                                                     */
/* ------------------------------------------------------------------ */

const SYNC_SOURCE_TYPES = [
  'purchase',
  'purchase_return',
  'sale',
  'refund',
  'supplier_payment',
  'expense',
  'cash_movement',
  'inventory_adjustment',
  'cheque_cleared',
  'fixed_asset',
  'fixed_asset_depreciation',
] as const;

async function listMissingSourceIds(
  db: DatabaseHandle,
  sourceType: (typeof SYNC_SOURCE_TYPES)[number],
): Promise<number[]> {
  const active = (alias: string, columns: string) =>
    `NOT EXISTS (
       SELECT 1 FROM journal_entries e
        WHERE e.source_type = '${sourceType}'
          AND e.source_id = ${alias}.${columns}
          AND e.reverses_entry_id IS NULL
          AND e.voided_by_entry_id IS NULL
     )`;

  let sql: string;
  switch (sourceType) {
    case 'purchase':
      sql = `SELECT p.id AS id FROM purchases p
              WHERE ${active('p', 'id')}
              ORDER BY substr(p.received_at, 1, 10) ASC, p.id ASC`;
      break;
    case 'purchase_return':
      sql = `SELECT r.id AS id FROM purchase_returns r
              WHERE ${active('r', 'id')}
              ORDER BY r.business_date ASC, r.id ASC`;
      break;
    case 'sale':
      sql = `SELECT s.id AS id FROM sales s
              WHERE ${active('s', 'id')}
              ORDER BY s.business_date ASC, s.id ASC`;
      break;
    case 'refund':
      sql = `SELECT r.id AS id FROM refunds r
              WHERE ${active('r', 'id')}
              ORDER BY r.business_date ASC, r.id ASC`;
      break;
    case 'supplier_payment':
      sql = `SELECT sp.id AS id FROM supplier_payments sp
              WHERE sp.voided_at IS NULL AND ${active('sp', 'id')}
              ORDER BY substr(sp.paid_at, 1, 10) ASC, sp.id ASC`;
      break;
    case 'expense':
      sql = `SELECT x.id AS id FROM expenses x
              WHERE x.voided_at IS NULL AND ${active('x', 'id')}
              ORDER BY x.business_date ASC, x.id ASC`;
      break;
    case 'cash_movement':
      sql = `SELECT cm.id AS id FROM cash_movements cm
              WHERE cm.kind IN ('pay_in', 'pay_out', 'drop') AND ${active('cm', 'id')}
              ORDER BY cm.business_date ASC, cm.id ASC`;
      break;
    case 'inventory_adjustment':
      sql = `SELECT m.id AS id FROM inventory_movements m
              WHERE m.type = 'adjustment'
                AND m.qty_delta <> 0
                AND COALESCE(m.reason, '') <> 'return_to_supplier'
                AND COALESCE(m.reference_type, '') <> 'purchase_return'
                AND ${active('m', 'id')}
              ORDER BY substr(m.created_at, 1, 10) ASC, m.id ASC`;
      break;
    case 'cheque_cleared':
      sql = `SELECT c.id AS id FROM cheques c
              WHERE c.status = 'cleared' AND ${active('c', 'id')}
              ORDER BY COALESCE(c.cleared_at, '') ASC, c.id ASC`;
      break;
    case 'fixed_asset':
      sql = `SELECT fa.id AS id FROM fixed_assets fa
              WHERE ${active('fa', 'id')}
              ORDER BY fa.purchase_date ASC, fa.id ASC`;
      break;
    case 'fixed_asset_depreciation':
      sql = `SELECT d.id AS id FROM fixed_asset_depreciations d
              WHERE ${active('d', 'id')}
              ORDER BY d.period ASC, d.id ASC`;
      break;
  }
  const { results } = await db.prepare(sql).bind().all<{ id: number }>();
  return results.map((row) => Number(row.id));
}

export async function syncAccounting(
  db: DatabaseHandle,
  opts?: { createdBy?: string | null },
): Promise<{ posted: number; skipped: number }> {
  const createdBy = trimmedOrNull(opts?.createdBy);
  let posted = 0;
  let skipped = 0;

  // Opening cash balance: posted once (no entry of any kind for this source),
  // and skipped entirely once the owner has posted an opening entry.
  const openingRow = await db
    .prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'opening_balance'")
    .bind()
    .first<{ n: number }>();
  const openingEntryRow = await db
    .prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'opening_entry'")
    .bind()
    .first<{ n: number }>();
  if (Number(openingRow?.n ?? 0) === 0 && Number(openingEntryRow?.n ?? 0) === 0) {
    try {
      const openingId = await postSource(db, 'opening_balance', 1, { createdBy });
      if (openingId !== null) {
        posted += 1;
      } else {
        const shift = await earliestShift(db);
        if (shift) {
          const floatRow = await db
            .prepare(
              `SELECT COALESCE(SUM(opening_float_minor), 0) AS total
                 FROM shift_currency_totals WHERE shift_id = ?`,
            )
            .bind(shift.id)
            .first<{ total: number }>();
          if (Number(floatRow?.total ?? 0) > 0) skipped += 1;
        }
      }
    } catch {
      skipped += 1;
    }
  }

  for (const sourceType of SYNC_SOURCE_TYPES) {
    const ids = await listMissingSourceIds(db, sourceType);
    for (const id of ids) {
      try {
        const entryId = await postSource(db, sourceType, id, { createdBy });
        if (entryId !== null) posted += 1;
        else skipped += 1;
      } catch {
        // An unpostable legacy row is skipped, never fatal to the backfill.
        skipped += 1;
      }
    }
  }

  return { posted, skipped };
}

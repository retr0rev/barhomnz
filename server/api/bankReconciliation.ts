/**
 * Accounting — Bank reconciliation API (v5, advanced suite).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/accounting/bank-reconciliations?accountId=&asOf=` → draft DTO
 * - `POST   /api/accounting/bank-reconciliations`                  → 201 ReconciliationDto
 * - `GET    /api/accounting/bank-reconciliations/:id`              → ReconciliationDto
 * - `DELETE /api/accounting/bank-reconciliations/:id`              → { deleted: id }
 *
 * Snapshot model: each saved reconciliation stores the complete set of
 * cleared journal lines as of its statement date. The draft view for an
 * `asOf` date takes the latest reconciliation with `statement_date <= asOf`
 * as the cleared snapshot; lines after it default uncleared. Book balance
 * and running balances always come from the active journal lines
 * (`voided_by_entry_id IS NULL AND reverses_entry_id IS NULL`) for the
 * account up to `asOf`. Difference is `statement - cleared`.
 */
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { syncAccounting } from '../accounting/posting';

export interface BankReconciliationEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface BankReconciliationContext {
  request: Request;
  env: BankReconciliationEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface BankReconciliationAccountDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  systemKey: string | null;
}

export interface BankReconciliationLineDto {
  journalLineId: number;
  entryId: number;
  entryNo: string;
  entryDate: string;
  description: string;
  memo: string | null;
  partyName: string | null;
  sourceType: string | null;
  sourceRef: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
  runningBalanceUsdCents: number;
  cleared: boolean;
  reconciliationId: number | null;
}

export interface BankReconciliationDto {
  id: number;
  accountId: number;
  accountCode: string;
  accountNameAr: string;
  accountNameEn: string;
  statementDate: string;
  statementBalanceUsdCents: number;
  bookBalanceUsdCents: number;
  clearedBalanceUsdCents: number;
  differenceUsdCents: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  clearedLineIds: number[];
}

export interface BankReconciliationDraftDto {
  account: BankReconciliationAccountDto;
  asOf: string;
  bookBalanceUsdCents: number;
  clearedBalanceUsdCents: number;
  statementBalanceUsdCents: number | null;
  differenceUsdCents: number | null;
  lines: BankReconciliationLineDto[];
  lastReconciliation: BankReconciliationDto | null;
  history: BankReconciliationDto[];
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CASH_KEYS = ['cash', 'shamcash', 'bank', 'wallet', 'safe'] as const;
const CASH_KEY_SET: ReadonlySet<string> = new Set(CASH_KEYS);
const MAX_NOTE_LENGTH = 1000;
const MAX_CLIENT_REQUEST_ID_LENGTH = 200;

/* ------------------------------------------------------------------ */
/* Shared validation helpers                                          */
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

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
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

function isSafeIntNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function actorName(context: BankReconciliationContext): string | null {
  const actor = context.data?.actor as (Actor & { username?: string | null }) | undefined;
  if (!actor) return null;
  return normalizeText(actor.email ?? actor.username ?? null);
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

/* ------------------------------------------------------------------ */
/* SQL row shapes + loaders                                           */
/* ------------------------------------------------------------------ */

interface AccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  system_key: string | null;
  is_group: number;
}

interface ActiveLineRow {
  journal_line_id: number;
  entry_id: number;
  entry_no: string;
  entry_date: string;
  description: string;
  memo: string | null;
  party_name: string | null;
  source_type: string | null;
  source_ref: string | null;
  debit_usd_cents: number;
  credit_usd_cents: number;
}

interface ReconciliationRow {
  id: number;
  account_id: number;
  account_code: string;
  account_name_ar: string;
  account_name_en: string;
  statement_date: string;
  statement_balance_usd_cents: number;
  book_balance_usd_cents: number;
  cleared_balance_usd_cents: number;
  difference_usd_cents: number;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

const RECONCILIATION_SELECT = `
  SELECT r.id, r.account_id, a.code AS account_code,
         a.name_ar AS account_name_ar, a.name_en AS account_name_en,
         r.statement_date, r.statement_balance_usd_cents,
         r.book_balance_usd_cents, r.cleared_balance_usd_cents,
         r.difference_usd_cents, r.note, r.created_by, r.created_at
    FROM bank_reconciliations r
    JOIN accounts a ON a.id = r.account_id`;

function toReconciliationDto(
  row: ReconciliationRow,
  clearedLineIds: number[],
): BankReconciliationDto {
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    accountCode: row.account_code,
    accountNameAr: row.account_name_ar,
    accountNameEn: row.account_name_en,
    statementDate: row.statement_date,
    statementBalanceUsdCents: Number(row.statement_balance_usd_cents ?? 0),
    bookBalanceUsdCents: Number(row.book_balance_usd_cents ?? 0),
    clearedBalanceUsdCents: Number(row.cleared_balance_usd_cents ?? 0),
    differenceUsdCents: Number(row.difference_usd_cents ?? 0),
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    clearedLineIds,
  };
}

async function loadReconciliationDto(
  db: DatabaseHandle,
  id: number,
): Promise<BankReconciliationDto | null> {
  const row = await db
    .prepare(`${RECONCILIATION_SELECT} WHERE r.id = ?`)
    .bind(id)
    .first<ReconciliationRow>();
  if (!row) return null;
  const { results: lineRows } = await db
    .prepare(
      `SELECT journal_line_id FROM bank_reconciliation_lines
        WHERE reconciliation_id = ?
        ORDER BY journal_line_id ASC`,
    )
    .bind(id)
    .all<{ journal_line_id: number }>();
  return toReconciliationDto(
    row,
    lineRows.map((line) => Number(line.journal_line_id)),
  );
}

async function loadReconciliationsForAccount(
  db: DatabaseHandle,
  accountId: number,
): Promise<BankReconciliationDto[]> {
  const { results: rows } = await db
    .prepare(
      `${RECONCILIATION_SELECT}
        WHERE r.account_id = ?
        ORDER BY r.statement_date DESC, r.id DESC`,
    )
    .bind(accountId)
    .all<ReconciliationRow>();
  if (rows.length === 0) return [];

  const { results: lineRows } = await db
    .prepare(
      `SELECT rl.reconciliation_id, rl.journal_line_id
         FROM bank_reconciliation_lines rl
         JOIN bank_reconciliations r ON r.id = rl.reconciliation_id
        WHERE r.account_id = ?
        ORDER BY rl.reconciliation_id ASC, rl.journal_line_id ASC`,
    )
    .bind(accountId)
    .all<{ reconciliation_id: number; journal_line_id: number }>();
  const clearedByReconciliation = new Map<number, number[]>();
  for (const line of lineRows) {
    const list = clearedByReconciliation.get(line.reconciliation_id);
    if (list) list.push(Number(line.journal_line_id));
    else clearedByReconciliation.set(line.reconciliation_id, [Number(line.journal_line_id)]);
  }
  return rows.map((row) =>
    toReconciliationDto(row, clearedByReconciliation.get(row.id) ?? []),
  );
}

async function loadAccount(
  db: DatabaseHandle,
  accountId: number,
): Promise<AccountRow | null> {
  return db
    .prepare(
      `SELECT id, code, name_ar, name_en, type, system_key, is_group
         FROM accounts WHERE id = ?`,
    )
    .bind(accountId)
    .first<AccountRow>();
}

function accountValidationError(account: AccountRow): Response | null {
  if (
    account.is_group === 1 ||
    account.system_key === null ||
    !CASH_KEY_SET.has(account.system_key)
  ) {
    return validationError(
      'accountId',
      'account must be a cash, shamcash, bank, wallet or safe account',
    );
  }
  return null;
}

async function fetchActiveLines(
  db: DatabaseHandle,
  accountId: number,
  asOf: string,
): Promise<ActiveLineRow[]> {
  const { results } = await db
    .prepare(
      `SELECT l.id AS journal_line_id, l.entry_id, e.entry_no, e.entry_date,
              e.description, l.memo, l.party_name, e.source_type, e.source_ref,
              l.debit_usd_cents, l.credit_usd_cents
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ?
          AND e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND e.entry_date <= ?
        ORDER BY e.entry_date ASC, e.id ASC, l.id ASC`,
    )
    .bind(accountId, asOf)
    .all<ActiveLineRow>();
  return results;
}

/* ------------------------------------------------------------------ */
/* GET list (draft) + detail                                          */
/* ------------------------------------------------------------------ */

async function handleList(db: DatabaseHandle, url: URL): Promise<Response> {
  const rawAccountId = url.searchParams.get('accountId');
  const accountId = parsePositiveInt(rawAccountId);
  if (accountId === null) {
    return validationError(
      'accountId',
      rawAccountId === null || rawAccountId.trim() === ''
        ? 'accountId is required'
        : 'accountId must be a positive integer',
    );
  }

  const today = await todayStoreDate(db);
  let asOf = today;
  const rawAsOf = (url.searchParams.get('asOf') ?? '').trim();
  if (rawAsOf !== '') {
    if (!DATE_PATTERN.test(rawAsOf) || !isCalendarDate(rawAsOf)) {
      return validationError('asOf', 'asOf must be a YYYY-MM-DD calendar date');
    }
    asOf = rawAsOf;
  }

  const account = await loadAccount(db, accountId);
  if (!account) {
    return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found', { accountId });
  }
  const accountError = accountValidationError(account);
  if (accountError) return accountError;

  const lineRows = await fetchActiveLines(db, accountId, asOf);
  const history = await loadReconciliationsForAccount(db, accountId);
  const lastReconciliation =
    history.find((entry) => entry.statementDate <= asOf) ?? null;
  const clearedSet = new Set<number>(
    lastReconciliation ? lastReconciliation.clearedLineIds : [],
  );

  let running = 0;
  let clearedBalance = 0;
  const lines: BankReconciliationLineDto[] = lineRows.map((row) => {
    const debit = Number(row.debit_usd_cents ?? 0);
    const credit = Number(row.credit_usd_cents ?? 0);
    const net = debit - credit;
    running += net;
    const cleared = clearedSet.has(Number(row.journal_line_id));
    if (cleared) clearedBalance += net;
    return {
      journalLineId: Number(row.journal_line_id),
      entryId: Number(row.entry_id),
      entryNo: row.entry_no,
      entryDate: row.entry_date,
      description: row.description,
      memo: row.memo ?? null,
      partyName: row.party_name ?? null,
      sourceType: row.source_type ?? null,
      sourceRef: row.source_ref ?? null,
      debitUsdCents: debit,
      creditUsdCents: credit,
      runningBalanceUsdCents: running,
      cleared,
      reconciliationId: cleared && lastReconciliation ? lastReconciliation.id : null,
    };
  });

  const statementBalanceUsdCents = lastReconciliation
    ? lastReconciliation.statementBalanceUsdCents
    : null;
  const differenceUsdCents =
    statementBalanceUsdCents === null
      ? null
      : statementBalanceUsdCents - clearedBalance;

  const draft: BankReconciliationDraftDto = {
    account: {
      id: account.id,
      code: account.code,
      nameAr: account.name_ar,
      nameEn: account.name_en,
      systemKey: account.system_key,
    },
    asOf,
    bookBalanceUsdCents: running,
    clearedBalanceUsdCents: clearedBalance,
    statementBalanceUsdCents,
    differenceUsdCents,
    lines,
    lastReconciliation,
    history,
  };
  return json(draft);
}

/* ------------------------------------------------------------------ */
/* POST create                                                        */
/* ------------------------------------------------------------------ */

interface ParsedReconciliationInput {
  accountId: number;
  statementDate: string;
  statementBalanceUsdCents: number;
  clearedLineIds: number[];
  note: string | null;
  clientRequestId: string | null;
}

async function parseCreateInput(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ ok: true; value: ParsedReconciliationInput } | { ok: false; response: Response }> {
  if (!isPositiveIntNumber(body.accountId)) {
    return {
      ok: false,
      response: validationError('accountId', 'accountId must be a positive integer'),
    };
  }
  const accountId = body.accountId;

  if (typeof body.statementDate !== 'string') {
    return {
      ok: false,
      response: validationError('statementDate', 'statementDate is required'),
    };
  }
  const statementDate = body.statementDate.trim();
  if (!DATE_PATTERN.test(statementDate) || !isCalendarDate(statementDate)) {
    return {
      ok: false,
      response: validationError(
        'statementDate',
        'statementDate must be a valid YYYY-MM-DD calendar date',
      ),
    };
  }
  const today = await todayStoreDate(db);
  if (statementDate > today) {
    return {
      ok: false,
      response: validationError('statementDate', 'statementDate cannot be in the future'),
    };
  }

  if (!isSafeIntNumber(body.statementBalanceUsdCents)) {
    return {
      ok: false,
      response: validationError(
        'statementBalanceUsdCents',
        'statementBalanceUsdCents must be a safe integer',
      ),
    };
  }
  const statementBalanceUsdCents = body.statementBalanceUsdCents;

  if (!Array.isArray(body.clearedLineIds)) {
    return {
      ok: false,
      response: validationError('clearedLineIds', 'clearedLineIds must be an array'),
    };
  }
  const clearedLineIds: number[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < body.clearedLineIds.length; index += 1) {
    const raw = body.clearedLineIds[index];
    if (!isPositiveIntNumber(raw)) {
      return {
        ok: false,
        response: validationError(
          `clearedLineIds[${index}]`,
          'clearedLineIds must contain positive integers',
        ),
      };
    }
    if (seen.has(raw)) {
      return {
        ok: false,
        response: validationError('clearedLineIds', 'clearedLineIds must be unique'),
      };
    }
    seen.add(raw);
    clearedLineIds.push(raw);
  }

  let note: string | null = null;
  if (hasOwn(body, 'note') && body.note !== null && body.note !== undefined) {
    if (typeof body.note !== 'string') {
      return {
        ok: false,
        response: validationError('note', 'note must be a string or null'),
      };
    }
    const trimmed = body.note.trim();
    if (trimmed.length > MAX_NOTE_LENGTH) {
      return {
        ok: false,
        response: validationError(
          'note',
          `note must be at most ${MAX_NOTE_LENGTH} characters`,
        ),
      };
    }
    note = trimmed.length > 0 ? trimmed : null;
  }

  let clientRequestId: string | null = null;
  if (
    hasOwn(body, 'clientRequestId') &&
    body.clientRequestId !== null &&
    body.clientRequestId !== undefined
  ) {
    if (typeof body.clientRequestId !== 'string') {
      return {
        ok: false,
        response: validationError('clientRequestId', 'clientRequestId must be a string or null'),
      };
    }
    const trimmed = body.clientRequestId.trim();
    if (trimmed.length > MAX_CLIENT_REQUEST_ID_LENGTH) {
      return {
        ok: false,
        response: validationError(
          'clientRequestId',
          `clientRequestId must be at most ${MAX_CLIENT_REQUEST_ID_LENGTH} characters`,
        ),
      };
    }
    clientRequestId = trimmed.length > 0 ? trimmed : null;
  }

  return {
    ok: true,
    value: {
      accountId,
      statementDate,
      statementBalanceUsdCents,
      clearedLineIds,
      note,
      clientRequestId,
    },
  };
}

async function findIdByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<number | null> {
  const row = await db
    .prepare('SELECT id FROM bank_reconciliations WHERE client_request_id = ?')
    .bind(clientRequestId)
    .first<{ id: number }>();
  return row ? Number(row.id) : null;
}

async function handleCreate(context: BankReconciliationContext): Promise<Response> {
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const db = dbFromEnv(context.env);

  const inputResult = await parseCreateInput(db, parsed.value);
  if (!inputResult.ok) return inputResult.response;
  const input = inputResult.value;

  const account = await loadAccount(db, input.accountId);
  if (!account) {
    return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found', { accountId: input.accountId });
  }
  const accountError = accountValidationError(account);
  if (accountError) return accountError;

  // Idempotent replay: return the existing reconciliation when this request
  // id was already committed.
  if (input.clientRequestId !== null) {
    const existingId = await findIdByClientRequestId(db, input.clientRequestId);
    if (existingId !== null) {
      const existingDto = await loadReconciliationDto(db, existingId);
      if (existingDto) return json(existingDto, 200);
    }
  }

  const lineRows = await fetchActiveLines(db, input.accountId, input.statementDate);
  const activeLineIds = new Set<number>(lineRows.map((row) => Number(row.journal_line_id)));
  for (const lineId of input.clearedLineIds) {
    if (!activeLineIds.has(lineId)) {
      return fail('VALIDATION_ERROR', 422, 'Validation failed', {
        field: 'clearedLineIds',
        reason:
          'cleared lines must be active lines on this account on or before the statement date',
        lineId,
      });
    }
  }

  let bookBalance = 0;
  const netByLine = new Map<number, number>();
  for (const row of lineRows) {
    const debit = Number(row.debit_usd_cents ?? 0);
    const credit = Number(row.credit_usd_cents ?? 0);
    const net = debit - credit;
    netByLine.set(Number(row.journal_line_id), net);
    bookBalance += net;
  }
  let clearedBalance = 0;
  for (const lineId of input.clearedLineIds) {
    clearedBalance += netByLine.get(lineId) ?? 0;
  }
  const difference = input.statementBalanceUsdCents - clearedBalance;

  const createdBy = actorName(context);

  const statements = [
    db
      .prepare(
        `INSERT INTO bank_reconciliations
           (account_id, statement_date, statement_balance_usd_cents,
            book_balance_usd_cents, cleared_balance_usd_cents,
            difference_usd_cents, note, created_by, client_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.accountId,
        input.statementDate,
        input.statementBalanceUsdCents,
        bookBalance,
        clearedBalance,
        difference,
        input.note,
        createdBy,
        input.clientRequestId,
      ),
  ];
  for (const lineId of input.clearedLineIds) {
    statements.push(
      db
        .prepare(
          `INSERT INTO bank_reconciliation_lines (reconciliation_id, journal_line_id)
           SELECT MAX(id), ? FROM bank_reconciliations`,
        )
        .bind(lineId),
    );
  }

  let createdId: number;
  try {
    const results = await db.batch(statements);
    createdId = Number(results[0]?.meta.last_row_id ?? 0);
  } catch (err) {
    if (input.clientRequestId !== null) {
      const replayId = await findIdByClientRequestId(db, input.clientRequestId);
      if (replayId !== null) {
        const replayDto = await loadReconciliationDto(db, replayId);
        if (replayDto) return json(replayDto, 200);
      }
    }
    console.error('bank reconciliation create failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create bank reconciliation');
  }

  if (!Number.isSafeInteger(createdId) || createdId <= 0) {
    const fallbackRow = await db
      .prepare(
        `SELECT id FROM bank_reconciliations
          WHERE account_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .bind(input.accountId)
      .first<{ id: number }>();
    createdId = fallbackRow ? Number(fallbackRow.id) : 0;
  }
  const dto = createdId > 0 ? await loadReconciliationDto(db, createdId) : null;
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to load created bank reconciliation');

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'bank_reconciliation.create',
    entityType: 'bank_reconciliation',
    entityId: String(dto.id),
    summary: `مصالحة بنكية ${dto.accountCode} — ${dto.statementDate}`,
    after: dto,
  });

  return json(dto, 201);
}

/* ------------------------------------------------------------------ */
/* DELETE                                                             */
/* ------------------------------------------------------------------ */

async function handleDelete(
  context: BankReconciliationContext,
  id: number | null,
): Promise<Response> {
  if (id === null) {
    return fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
  }
  const db = dbFromEnv(context.env);
  const existing = await loadReconciliationDto(db, id);
  if (!existing) {
    return fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found', {
      reconciliationId: id,
    });
  }

  await db.batch([
    db
      .prepare('DELETE FROM bank_reconciliation_lines WHERE reconciliation_id = ?')
      .bind(id),
    db.prepare('DELETE FROM bank_reconciliations WHERE id = ?').bind(id),
  ]);

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'bank_reconciliation.delete',
    entityType: 'bank_reconciliation',
    entityId: String(id),
    summary: `حذف مصالحة بنكية ${existing.accountCode} — ${existing.statementDate}`,
    before: existing,
  });

  return json({ deleted: id });
}

/* ------------------------------------------------------------------ */
/* Path parsing + exported route handlers                             */
/* ------------------------------------------------------------------ */

interface ParsedReconciliationPath {
  id: number | null;
  hasIdSegment: boolean;
  suffix: string | null;
}

function parseReconciliationPath(
  context: BankReconciliationContext,
): ParsedReconciliationPath {
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const baseIndex = segments.indexOf('bank-reconciliations');
  const rest = baseIndex >= 0 ? segments.slice(baseIndex + 1) : [];
  const params = context.params ?? {};

  let hasIdSegment = rest.length > 0 || params.id !== undefined;
  let id = parsePositiveInt(params.id);
  if (id === null && rest.length > 0) id = parsePositiveInt(rest[0]);
  let suffix: string | null = null;
  if (rest.length >= 2) suffix = rest[1];

  if (
    rest.length === 0 &&
    typeof params.rest === 'string' &&
    params.rest.trim() !== ''
  ) {
    const parts = params.rest.split('/').filter((part) => part.length > 0);
    hasIdSegment = parts.length > 0;
    id = parts.length > 0 ? parsePositiveInt(parts[0]) : null;
    suffix = parts.length >= 2 ? parts[1] : null;
  }

  return { id, hasIdSegment, suffix };
}

/** `GET /api/accounting/bank-reconciliations` (draft) or `/:id` (one DTO). */
export async function onRequestGet(
  context: BankReconciliationContext,
): Promise<Response> {
  const path = parseReconciliationPath(context);
  const db = dbFromEnv(context.env);

  if (!path.hasIdSegment) {
    if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
    await syncAccounting(db);
    return handleList(db, new URL(context.request.url));
  }

  if (path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  if (path.id === null) {
    return fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found');
  }
  await syncAccounting(db);
  const dto = await loadReconciliationDto(db, path.id);
  if (!dto) {
    return fail('RECONCILIATION_NOT_FOUND', 404, 'Reconciliation not found', {
      reconciliationId: path.id,
    });
  }
  return json(dto);
}

/** `POST /api/accounting/bank-reconciliations` — save a reconciliation. */
export async function onRequestPost(
  context: BankReconciliationContext,
): Promise<Response> {
  const path = parseReconciliationPath(context);
  if (path.hasIdSegment || path.suffix !== null) {
    return fail('NOT_FOUND', 404, 'Not found');
  }
  return handleCreate(context);
}

/** `DELETE /api/accounting/bank-reconciliations/:id` — remove + reopen. */
export async function onRequestDelete(
  context: BankReconciliationContext,
): Promise<Response> {
  const path = parseReconciliationPath(context);
  if (!path.hasIdSegment || path.suffix !== null) {
    return fail('NOT_FOUND', 404, 'Not found');
  }
  return handleDelete(context, path.id);
}

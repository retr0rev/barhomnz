/**
 * Accounting — Fiscal-year closing accounts API (v4.1, design Part 6).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET  /api/accounting/closing?year=YYYY&to=YYYY-MM-DD`
 *     → `{ year, from, to, active: ClosingDto|null, preview: ClosingPreviewDto,
 *          history: ClosingDto[] }`
 * - `POST /api/accounting/closing` body `{ year, to?, clientRequestId? }`
 *     → 201 ClosingDto (200 on idempotent replay)
 * - `POST /api/accounting/closing/:id/reverse` body `{ entryDate?, note? }`
 *     → 200 updated ClosingDto
 *
 * Preview uses active journal lines (`voided_by_entry_id IS NULL AND
 * reverses_entry_id IS NULL`) on revenue/expense accounts within
 * `[YYYY-01-01, to]`, excluding `source_type = 'closing_entry'` entries:
 * revenue net = credit − debit, expense net = debit − credit. Creating a
 * closing entry zeroes each account's period net and offsets the difference to
 * retained earnings (`3200`, system key `retained_earnings`).
 */
import type { z } from 'zod';
import {
  closingCreate,
  closingReverse,
} from '../../shared/v4-accounting';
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
import { fail, json } from './_lib/errors';
import {
  accountingErrorResponse,
  actorUsername,
  auditSafe,
  internalErrorResponse,
  isValidDateString,
  parsePositiveInt,
  readJsonObject,
  type AccountingContext,
} from './_lib/accountingExtras';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface ClosingPreviewLineDto {
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  amountUsdCents: number;
}

export interface ClosingPreviewDto {
  revenue: ClosingPreviewLineDto[];
  expense: ClosingPreviewLineDto[];
  totalRevenueUsdCents: number;
  totalExpensesUsdCents: number;
  netIncomeUsdCents: number;
}

export interface ClosingDto {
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

interface ClosingRow {
  id: number;
  fiscal_year: number;
  from_date: string;
  to_date: string;
  entry_id: number;
  entry_no: string;
  net_income_usd_cents: number;
  revenue_total_usd_cents: number;
  expense_total_usd_cents: number;
  status: string;
  reversal_entry_id: number | null;
  reversed_by: string | null;
  reversed_at: string | null;
  created_by: string | null;
  created_at: string;
  client_request_id: string | null;
}

interface PreviewAccountRow {
  account_id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  debit_total: number;
  credit_total: number;
}

const CLOSING_SELECT = `
  SELECT fc.id, fc.fiscal_year, fc.from_date, fc.to_date, fc.entry_id,
         e.entry_no, fc.net_income_usd_cents, fc.revenue_total_usd_cents,
         fc.expense_total_usd_cents, fc.status, fc.reversal_entry_id,
         fc.reversed_by, fc.reversed_at, fc.created_by, fc.created_at,
         fc.client_request_id
    FROM fiscal_closings fc
    JOIN journal_entries e ON e.id = fc.entry_id`;

function normalizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toClosingDto(row: ClosingRow): ClosingDto {
  return {
    id: Number(row.id),
    fiscalYear: Number(row.fiscal_year),
    fromDate: row.from_date,
    toDate: row.to_date,
    entryId: Number(row.entry_id),
    entryNo: row.entry_no,
    netIncomeUsdCents: Number(row.net_income_usd_cents),
    revenueTotalUsdCents: Number(row.revenue_total_usd_cents),
    expenseTotalUsdCents: Number(row.expense_total_usd_cents),
    status: row.status === 'reversed' ? 'reversed' : 'active',
    reversalEntryId:
      row.reversal_entry_id === null || row.reversal_entry_id === undefined
        ? null
        : Number(row.reversal_entry_id),
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    reversedBy: row.reversed_by ?? null,
    reversedAt: row.reversed_at ?? null,
  };
}

async function fetchClosingById(db: DatabaseHandle, id: number): Promise<ClosingRow | null> {
  return db.prepare(`${CLOSING_SELECT} WHERE fc.id = ?`).bind(id).first<ClosingRow>();
}

async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<ClosingRow | null> {
  return db
    .prepare(`${CLOSING_SELECT} WHERE fc.client_request_id = ?`)
    .bind(clientRequestId)
    .first<ClosingRow>();
}

function parseYearQuery(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d{4}$/.test(trimmed)) return null;
  const year = Number(trimmed);
  if (!Number.isSafeInteger(year) || year < 1900 || year > 9999) return null;
  return year;
}

interface ResolvedPeriod {
  from: string;
  to: string;
  today: string;
}

async function resolvePeriod(
  db: DatabaseHandle,
  year: number,
  rawTo: string | null | undefined,
): Promise<{ ok: true; value: ResolvedPeriod } | { ok: false; response: Response }> {
  const today = await todayStoreDate(db);
  const from = `${String(year).padStart(4, '0')}-01-01`;
  const yearEnd = `${String(year).padStart(4, '0')}-12-31`;
  if (from > today) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 422, 'year cannot be in the future', {
        field: 'year',
        year,
        today,
      }),
    };
  }

  let to: string;
  const candidate = typeof rawTo === 'string' ? rawTo.trim() : '';
  if (candidate === '') {
    to = today < yearEnd ? today : yearEnd;
  } else {
    if (!DATE_PATTERN.test(candidate) || !isValidDateString(candidate)) {
      return {
        ok: false,
        response: fail('INVALID_DATE', 422, 'to must be a valid YYYY-MM-DD date', {
          field: 'to',
          to: candidate,
        }),
      };
    }
    if (candidate < from || candidate > yearEnd) {
      return {
        ok: false,
        response: fail('VALIDATION_ERROR', 422, 'to must fall within the fiscal year', {
          field: 'to',
          to: candidate,
          from,
          yearEnd,
        }),
      };
    }
    if (candidate > today) {
      return {
        ok: false,
        response: fail('INVALID_DATE', 422, 'to cannot be in the future', {
          field: 'to',
          to: candidate,
          today,
        }),
      };
    }
    to = candidate;
  }
  return { ok: true, value: { from, to, today } };
}

/** Period net balances for revenue/expense accounts (closing entries excluded). */
export async function computeClosingPreview(
  db: DatabaseHandle,
  from: string,
  to: string,
): Promise<ClosingPreviewDto> {
  const { results } = await db
    .prepare(
      `SELECT a.id AS account_id, a.code, a.name_ar, a.name_en, a.type,
              COALESCE(SUM(l.debit_usd_cents), 0) AS debit_total,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit_total
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.entry_date >= ? AND e.entry_date <= ?
          AND e.voided_by_entry_id IS NULL
          AND e.reverses_entry_id IS NULL
          AND COALESCE(e.source_type, '') <> 'closing_entry'
          AND a.type IN ('revenue', 'expense')
        GROUP BY a.id
        ORDER BY a.code COLLATE NOCASE ASC, a.id ASC`,
    )
    .bind(from, to)
    .all<PreviewAccountRow>();

  const revenue: ClosingPreviewLineDto[] = [];
  const expense: ClosingPreviewLineDto[] = [];
  let totalRevenue = 0;
  let totalExpenses = 0;

  for (const row of results) {
    const debit = Number(row.debit_total ?? 0) || 0;
    const credit = Number(row.credit_total ?? 0) || 0;
    const isRevenue = row.type === 'revenue';
    const net = isRevenue ? credit - debit : debit - credit;
    if (!Number.isSafeInteger(net) || net === 0) continue;
    const line: ClosingPreviewLineDto = {
      accountId: Number(row.account_id),
      code: row.code,
      nameAr: row.name_ar,
      nameEn: row.name_en,
      amountUsdCents: net,
    };
    if (isRevenue) {
      revenue.push(line);
      totalRevenue += net;
      if (!Number.isSafeInteger(totalRevenue)) {
        throw new AccountingError('VALIDATION_ERROR', 500, 'Revenue totals exceed the safe integer range');
      }
    } else {
      expense.push(line);
      totalExpenses += net;
      if (!Number.isSafeInteger(totalExpenses)) {
        throw new AccountingError('VALIDATION_ERROR', 500, 'Expense totals exceed the safe integer range');
      }
    }
  }

  const netIncomeUsdCents = totalRevenue - totalExpenses;
  if (!Number.isSafeInteger(netIncomeUsdCents)) {
    throw new AccountingError('VALIDATION_ERROR', 500, 'Net income exceeds the safe integer range');
  }

  return {
    revenue,
    expense,
    totalRevenueUsdCents: totalRevenue,
    totalExpensesUsdCents: totalExpenses,
    netIncomeUsdCents,
  };
}

function buildClosingLines(
  preview: ClosingPreviewDto,
  retainedEarningsAccountId: number,
  year: number,
): { lines: PostingLineInput[]; totalDebit: number; totalCredit: number } {
  const lines: PostingLineInput[] = [];
  let totalDebit = 0;
  let totalCredit = 0;
  const memo = `إقفال ${year}`;

  const addLine = (accountId: number, debit: number, credit: number): void => {
    const line: PostingLineInput = { accountId, memo };
    if (debit > 0) {
      line.debitUsdCents = debit;
      totalDebit += debit;
    } else if (credit > 0) {
      line.creditUsdCents = credit;
      totalCredit += credit;
    }
    if (debit > 0 || credit > 0) lines.push(line);
  };

  for (const line of preview.revenue) {
    // Revenue net = credit - debit: positive net is closed with a debit,
    // negative net (contra revenue) with a credit.
    if (line.amountUsdCents > 0) addLine(line.accountId, line.amountUsdCents, 0);
    else if (line.amountUsdCents < 0) addLine(line.accountId, 0, -line.amountUsdCents);
  }
  for (const line of preview.expense) {
    // Expense net = debit - credit: positive net is closed with a credit,
    // negative net (contra expense) with a debit.
    if (line.amountUsdCents > 0) addLine(line.accountId, 0, line.amountUsdCents);
    else if (line.amountUsdCents < 0) addLine(line.accountId, -line.amountUsdCents, 0);
  }
  if (preview.netIncomeUsdCents > 0) {
    addLine(retainedEarningsAccountId, 0, preview.netIncomeUsdCents);
  } else if (preview.netIncomeUsdCents < 0) {
    addLine(retainedEarningsAccountId, -preview.netIncomeUsdCents, 0);
  }

  if (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit)) {
    throw new AccountingError('VALIDATION_ERROR', 500, 'Closing totals exceed the safe integer range');
  }
  return { lines, totalDebit, totalCredit };
}

interface ResourcePath {
  id: number | null;
  hasId: boolean;
  suffix: string | null;
}

function parseClosingPath(context: AccountingContext): ResourcePath {
  const params = context.params ?? {};
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const anchor = segments.indexOf('closing');
  let rest = anchor >= 0 ? segments.slice(anchor + 1) : [];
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

async function parsePayload<Schema extends z.ZodTypeAny>(
  request: Request,
  schema: Schema,
  opts?: { allowEmpty?: boolean; dateFields?: readonly string[] },
): Promise<{ ok: true; data: z.infer<Schema> } | { ok: false; response: Response }> {
  const raw = await readJsonObject(request, opts);
  if (!raw.ok) return raw;
  const parsed = schema.safeParse(raw.data);
  if (!parsed.success) {
    const dateFields = opts?.dateFields ?? ['to', 'entryDate'];
    const dateIssue = parsed.error.issues.some(
      (issue) => typeof issue.path[0] === 'string' && dateFields.includes(issue.path[0] as string),
    );
    if (dateIssue) {
      return {
        ok: false,
        response: fail('INVALID_DATE', 422, 'Invalid date', { issues: parsed.error.issues }),
      };
    }
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 422, 'Validation failed', {
        issues: parsed.error.issues,
      }),
    };
  }
  return { ok: true, data: parsed.data };
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handlePreview(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  const url = new URL(context.request.url);
  const year = parseYearQuery(url.searchParams.get('year'));
  if (year === null) {
    return fail('VALIDATION_ERROR', 422, 'year must be a 4-digit fiscal year', {
      field: 'year',
      year: url.searchParams.get('year'),
    });
  }
  try {
    const period = await resolvePeriod(db, year, url.searchParams.get('to'));
    if (!period.ok) return period.response;
    const preview = await computeClosingPreview(db, period.value.from, period.value.to);
    const activeRow = await db
      .prepare(
        `${CLOSING_SELECT}
          WHERE fc.fiscal_year = ? AND fc.status = 'active'
          ORDER BY fc.id DESC LIMIT 1`,
      )
      .bind(year)
      .first<ClosingRow>();
    const { results: historyRows } = await db
      .prepare(
        `${CLOSING_SELECT}
          WHERE fc.fiscal_year = ? AND fc.status = 'reversed'
          ORDER BY fc.id DESC`,
      )
      .bind(year)
      .all<ClosingRow>();
    return json({
      year,
      from: period.value.from,
      to: period.value.to,
      active: activeRow ? toClosingDto(activeRow) : null,
      preview,
      history: historyRows.map(toClosingDto),
    });
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'closing.preview');
  }
}

async function handleCreate(context: AccountingContext): Promise<Response> {
  const parsed = await parsePayload(context.request, closingCreate, { dateFields: ['to'] });
  if (!parsed.ok) return parsed.response;
  const input = parsed.data;
  const year = input.year;
  const clientRequestId = normalizeText(input.clientRequestId ?? null);
  const db = context.env.DB;
  const createdBy = actorUsername(context);

  try {
    if (clientRequestId !== null) {
      const replay = await fetchByClientRequestId(db, clientRequestId);
      if (replay) return json(toClosingDto(replay), 200);
    }

    const period = await resolvePeriod(db, year, input.to ?? null);
    if (!period.ok) return period.response;
    const { from, to, today } = period.value;

    const result = await withTransaction(db, async () => {
      if (clientRequestId !== null) {
        const replay = await fetchByClientRequestId(db, clientRequestId);
        if (replay) return { closing: toClosingDto(replay), replayed: true };
      }

      const active = await db
        .prepare(
          `SELECT id FROM fiscal_closings
            WHERE fiscal_year = ? AND status = 'active'
            ORDER BY id DESC LIMIT 1`,
        )
        .bind(year)
        .first<{ id: number }>();
      if (active) {
        throw new AccountingError('CLOSING_EXISTS', 409, 'A closing entry already exists for this fiscal year', {
          fiscalYear: year,
          closingId: Number(active.id),
        });
      }

      // Closing through a date that a prior active closing already locks is
      // rejected; a closing for the next open period passes.
      await assertPeriodOpen(db, to);

      const preview = await computeClosingPreview(db, from, to);
      if (preview.revenue.length === 0 && preview.expense.length === 0) {
        throw new AccountingError('NOTHING_TO_CLOSE', 422, 'There are no revenue or expense balances to close for this period', {
          fiscalYear: year,
          from,
          to,
        });
      }

      const retainedEarningsAccountId = await systemAccountId(db, 'retained_earnings');
      const built = buildClosingLines(preview, retainedEarningsAccountId, year);
      if (built.totalDebit !== built.totalCredit || built.totalDebit <= 0) {
        throw new AccountingError('VALIDATION_ERROR', 500, 'Closing entry is not balanced');
      }

      let entry: { id: number; entryNo: string };
      try {
        entry = await createJournalEntry(db, {
          entryDate: to,
          description: `قيد إقفال السنة المالية ${year}`,
          sourceType: 'closing_entry',
          sourceId: year,
          sourceRef: `CLOSE-${year}`,
          createdBy,
          lines: built.lines,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/UNIQUE constraint failed/i.test(message) && /journal_entries/i.test(message)) {
          throw new AccountingError('CLOSING_EXISTS', 409, 'A closing entry already exists for this fiscal year', {
            fiscalYear: year,
          });
        }
        throw err;
      }

      let closingId: number;
      try {
        const insert = await db
          .prepare(
            `INSERT INTO fiscal_closings
               (fiscal_year, from_date, to_date, entry_id, net_income_usd_cents,
                revenue_total_usd_cents, expense_total_usd_cents, status,
                client_request_id, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          )
          .bind(
            year,
            from,
            to,
            entry.id,
            preview.netIncomeUsdCents,
            preview.totalRevenueUsdCents,
            preview.totalExpensesUsdCents,
            clientRequestId,
            createdBy,
          )
          .run();
        closingId = Number(insert.meta.last_row_id);
      } catch (err) {
        // If the fiscal_closings insert fails, remove the journal entry that
        // was just created (the outer transaction also rolls back).
        try {
          await db.prepare('DELETE FROM journal_entries WHERE id = ?').bind(entry.id).run();
        } catch (cleanupErr) {
          console.error('[accounting] failed to remove closing entry after insert failure', cleanupErr);
        }
        const message = err instanceof Error ? err.message : String(err);
        if (/UNIQUE constraint failed/i.test(message)) {
          if (clientRequestId !== null && /client_request_id/i.test(message)) {
            const replay = await fetchByClientRequestId(db, clientRequestId);
            if (replay) return { closing: toClosingDto(replay), replayed: true };
          }
          if (/fiscal_year/i.test(message)) {
            throw new AccountingError('CLOSING_EXISTS', 409, 'A closing entry already exists for this fiscal year', {
              fiscalYear: year,
            });
          }
        }
        throw err;
      }

      const created = await fetchClosingById(db, closingId);
      if (!created) {
        throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load created closing');
      }
      return { closing: toClosingDto(created), replayed: false };
    });

    if (!result.replayed) {
      await auditSafe(db, context, {
        action: 'closing.create',
        entityType: 'fiscal_closing',
        entityId: result.closing.id,
        summary: `قيد إقفال السنة المالية ${year}`,
        after: result.closing,
        metadata: { fiscalYear: year, from, to, today },
      });
      return json(result.closing, 201);
    }
    return json(result.closing, 200);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'closing.create');
  }
}

async function handleReverse(context: AccountingContext, path: ResourcePath): Promise<Response> {
  if (path.suffix !== null && path.suffix !== 'reverse') return fail('NOT_FOUND', 404, 'Not found');
  if (path.id === null) return fail('CLOSING_NOT_FOUND', 404, 'Closing not found');

  const parsed = await parsePayload(context.request, closingReverse, {
    allowEmpty: true,
    dateFields: ['entryDate'],
  });
  if (!parsed.ok) return parsed.response;

  const db = context.env.DB;
  const createdBy = actorUsername(context);
  try {
    const today = await todayStoreDate(db);
    const result = await withTransaction(db, async () => {
      const row = await fetchClosingById(db, path.id as number);
      if (!row) {
        throw new AccountingError('CLOSING_NOT_FOUND', 404, 'Closing not found', {
          closingId: path.id,
        });
      }
      if (row.status !== 'active') {
        throw new AccountingError('CLOSING_NOT_ACTIVE', 409, 'Closing is not active and cannot be reversed', {
          closingId: row.id,
          status: row.status,
        });
      }

      let entryDate = today;
      const rawEntryDate = parsed.data.entryDate ?? null;
      if (rawEntryDate !== null && rawEntryDate.trim() !== '') {
        entryDate = rawEntryDate.trim();
        if (!DATE_PATTERN.test(entryDate) || !isValidDateString(entryDate)) {
          throw new AccountingError('INVALID_DATE', 422, 'entryDate must be a valid YYYY-MM-DD date', {
            field: 'entryDate',
            entryDate,
          });
        }
        if (entryDate > today) {
          throw new AccountingError('INVALID_DATE', 422, 'entryDate cannot be in the future', {
            field: 'entryDate',
            entryDate,
            today,
          });
        }
        if (entryDate < row.to_date) {
          throw new AccountingError('INVALID_DATE', 422, 'entryDate cannot be before the closing date', {
            field: 'entryDate',
            entryDate,
            toDate: row.to_date,
          });
        }
      }

      const reason = normalizeText(parsed.data.note ?? null) ?? undefined;
      // Reversing the active closing is the supported way to reopen a locked
      // period, so it bypasses the period lock even when today (or the closing
      // date itself) is within the locked range.
      const reversalId = await reverseEntry(db, Number(row.entry_id), {
        date: entryDate,
        reason,
        createdBy,
        ignorePeriodLock: true,
      });
      if (reversalId === null || reversalId === undefined) {
        throw new AccountingError('ENTRY_NOT_REVERSIBLE', 422, 'Closing journal entry cannot be reversed', {
          closingId: row.id,
          entryId: row.entry_id,
        });
      }

      const update = await db
        .prepare(
          `UPDATE fiscal_closings
              SET status = 'reversed', reversal_entry_id = ?, reversed_by = ?, reversed_at = ?
            WHERE id = ? AND status = 'active'`,
        )
        .bind(reversalId, createdBy, utcTimestamp(new Date()), row.id)
        .run();
      if (Number(update.meta.changes) !== 1) {
        throw new AccountingError('CLOSING_NOT_ACTIVE', 409, 'Closing is not active and cannot be reversed', {
          closingId: row.id,
        });
      }

      const updated = await fetchClosingById(db, row.id);
      if (!updated) {
        throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load reversed closing');
      }
      return { dto: toClosingDto(updated), reversalId };
    });

    await auditSafe(db, context, {
      action: 'closing.reverse',
      entityType: 'fiscal_closing',
      entityId: result.dto.id,
      summary: `عكس قيد إقفال السنة المالية ${result.dto.fiscalYear}`,
      after: result.dto,
      metadata: { closingId: result.dto.id, reversalEntryId: result.reversalId },
    });
    return json(result.dto);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'closing.reverse');
  }
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/closing?year=YYYY&to=YYYY-MM-DD` — preview + active/history. */
export async function onRequestPreview(context: AccountingContext): Promise<Response> {
  return handlePreview(context);
}

/** `POST /api/accounting/closing` — create closing (also tolerates `/:id/reverse`). */
export async function onRequestCreate(context: AccountingContext): Promise<Response> {
  const path = parseClosingPath(context);
  if (path.suffix === 'reverse') return handleReverse(context, path);
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleCreate(context);
}

/** `POST /api/accounting/closing/:id/reverse` — reverse active closing. */
export async function onRequestReverse(context: AccountingContext): Promise<Response> {
  return handleReverse(context, parseClosingPath(context));
}

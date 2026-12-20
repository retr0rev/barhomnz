/**
 * Accounting — Opening entry API (v4.1, design Part 5).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET  /api/accounting/opening-entry` → OpeningEntryDto[] (newest first)
 * - `POST /api/accounting/opening-entry` → 201 OpeningEntryDto
 * - `POST /api/accounting/opening-entry/:id/reverse` → 200 updated OpeningEntryDto
 *
 * Rules: date valid and <= today; at least two single-sided lines; accounts
 * active and not group accounts; AR/AP lines require a matching party
 * (`ar`→customer, `ap`→supplier) with a canonical name copied when partyId is
 * supplied; balanced totals > 0; only one active opening entry at a time
 * (`409 OPENING_ENTRY_EXISTS`). Creating the opening entry reverses any active
 * automatic `opening_balance` cash entry so cash is not double counted.
 */
import type { z } from 'zod';
import {
  openingEntryCreate,
  openingEntryReverse,
  type OpeningEntryCreateInput,
} from '../../shared/v4-accounting';
import {
  AccountingError,
  createJournalEntry,
  reverseEntry,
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
  periodLockGuard,
  readJsonObject,
  type AccountingContext,
} from './_lib/accountingExtras';
import {
  JOURNAL_ENTRY_COLUMNS,
  loadEntryDto,
  loadEntryDtos,
  type JournalEntryDto,
  type JournalEntryRow,
} from './accountingJournal';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_DESCRIPTION = 'قيد افتتاحي';
const AUTO_OPENING_REVERSAL_REASON = 'عكس الرصيد الافتتاحي التلقائي';

export interface OpeningEntryLineDto {
  id: number;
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
}

export interface OpeningEntryDto {
  id: number;
  entryNo: string;
  entryDate: string;
  description: string;
  note: string | null;
  lines: OpeningEntryLineDto[];
  totalDebitUsdCents: number;
  totalCreditUsdCents: number;
  active: boolean;
  voided: boolean;
  reversed: boolean;
  sourceType: string | null;
  sourceId: number | null;
  sourceRef: string | null;
  reversesEntryId: number | null;
  voidedByEntryId: number | null;
  reversalEntryId: number | null;
  createdBy: string | null;
  createdAt: string;
}

interface ResourcePath {
  id: number | null;
  hasId: boolean;
  suffix: string | null;
}

function parseOpeningPath(context: AccountingContext): ResourcePath {
  const params = context.params ?? {};
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const anchor = segments.indexOf('opening-entry');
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

function normalizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toOpeningDto(entry: JournalEntryDto): OpeningEntryDto {
  const voided = entry.voided;
  return {
    id: entry.id,
    entryNo: entry.entryNo,
    entryDate: entry.entryDate,
    description: entry.description,
    note: entry.note,
    lines: entry.lines.map((line) => ({
      id: line.id,
      accountId: line.accountId,
      accountCode: line.accountCode,
      accountNameAr: line.accountNameAr,
      accountNameEn: line.accountNameEn,
      accountType: line.accountType,
      debitUsdCents: line.debitUsdCents,
      creditUsdCents: line.creditUsdCents,
      memo: line.memo,
      partyType: line.partyType,
      partyId: line.partyId,
      partyName: line.partyName,
      currency: line.currency,
      amountMinor: line.amountMinor,
    })),
    totalDebitUsdCents: entry.totalDebitUsdCents,
    totalCreditUsdCents: entry.totalCreditUsdCents,
    active: !voided,
    voided,
    reversed: voided,
    sourceType: entry.sourceType,
    sourceId: entry.sourceId,
    sourceRef: entry.sourceRef,
    reversesEntryId: entry.reversesEntryId,
    voidedByEntryId: entry.voidedByEntryId,
    reversalEntryId: entry.voidedByEntryId,
    createdBy: entry.createdBy,
    createdAt: entry.createdAt,
  };
}

async function parsePayload<Schema extends z.ZodTypeAny>(
  request: Request,
  schema: Schema,
  opts?: { allowEmpty?: boolean },
): Promise<{ ok: true; data: z.infer<Schema> } | { ok: false; response: Response }> {
  const raw = await readJsonObject(request, opts);
  if (!raw.ok) return raw;
  const parsed = schema.safeParse(raw.data);
  if (!parsed.success) {
    const dateIssue = parsed.error.issues.some((issue) => issue.path[0] === 'entryDate');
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

interface AccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  system_key: string | null;
  active: number;
  is_group: number;
}

async function buildOpeningLines(
  db: DatabaseHandle,
  input: OpeningEntryCreateInput,
): Promise<PostingLineInput[]> {
  const accountIds = Array.from(new Set(input.lines.map((line) => line.accountId)));
  const accounts = new Map<number, AccountRow>();
  const placeholders = accountIds.map(() => '?').join(', ');
  if (accountIds.length > 0) {
    const { results } = await db
      .prepare(
        `SELECT id, code, name_ar, name_en, system_key, active, is_group
           FROM accounts WHERE id IN (${placeholders})`,
      )
      .bind(...accountIds)
      .all<AccountRow>();
    for (const row of results) accounts.set(Number(row.id), row);
  }

  const postingLines: PostingLineInput[] = [];
  for (let index = 0; index < input.lines.length; index += 1) {
    const line = input.lines[index];
    const account = accounts.get(line.accountId);
    if (!account) {
      throw new AccountingError('ACCOUNT_NOT_FOUND', 422, `Account ${line.accountId} not found`, {
        accountId: line.accountId,
        index,
      });
    }
    if (Number(account.is_group) === 1) {
      throw new AccountingError(
        'ACCOUNT_IS_GROUP',
        422,
        `Account ${line.accountId} is a group account and cannot receive journal lines`,
        { accountId: line.accountId, index },
      );
    }
    if (Number(account.active) !== 1) {
      throw new AccountingError('ACCOUNT_INACTIVE', 422, `Account ${line.accountId} is inactive`, {
        accountId: line.accountId,
        index,
      });
    }

    let partyType: 'customer' | 'supplier' | 'other' | null = line.partyType ?? null;
    const partyId = line.partyId ?? null;
    let partyName = normalizeText(line.partyName ?? null);

    if (partyId !== null) {
      if (partyType === 'customer') {
        const customer = await db
          .prepare('SELECT id, name FROM customers WHERE id = ?')
          .bind(partyId)
          .first<{ id: number; name: string }>();
        if (!customer) {
          throw new AccountingError('CUSTOMER_NOT_FOUND', 404, 'Customer not found', {
            partyId,
            index,
          });
        }
        partyName = customer.name;
      } else if (partyType === 'supplier') {
        const supplier = await db
          .prepare('SELECT id, name FROM suppliers WHERE id = ?')
          .bind(partyId)
          .first<{ id: number; name: string }>();
        if (!supplier) {
          throw new AccountingError('SUPPLIER_NOT_FOUND', 404, 'Supplier not found', {
            partyId,
            index,
          });
        }
        partyName = supplier.name;
      } else {
        throw new AccountingError(
          'VALIDATION_ERROR',
          422,
          'partyId requires partyType customer or supplier',
          { index, field: `lines[${index}].partyId` },
        );
      }
    }

    if (account.system_key === 'ar') {
      if (partyType !== 'customer') {
        throw new AccountingError(
          'VALIDATION_ERROR',
          422,
          'Accounts receivable lines require partyType customer',
          { index, field: `lines[${index}].partyType` },
        );
      }
      if (partyName === null) {
        throw new AccountingError(
          'VALIDATION_ERROR',
          422,
          'Accounts receivable lines require partyName',
          { index, field: `lines[${index}].partyName` },
        );
      }
    } else if (account.system_key === 'ap') {
      if (partyType !== 'supplier') {
        throw new AccountingError(
          'VALIDATION_ERROR',
          422,
          'Accounts payable lines require partyType supplier',
          { index, field: `lines[${index}].partyType` },
        );
      }
      if (partyName === null) {
        throw new AccountingError(
          'VALIDATION_ERROR',
          422,
          'Accounts payable lines require partyName',
          { index, field: `lines[${index}].partyName` },
        );
      }
    }

    if (partyType === null && partyName !== null) partyType = 'other';
    if (partyType !== null && partyName === null) {
      throw new AccountingError(
        'VALIDATION_ERROR',
        422,
        'partyName is required when partyType is set',
        { index, field: `lines[${index}].partyName` },
      );
    }

    const debit = line.debitUsdCents ?? 0;
    const credit = line.creditUsdCents ?? 0;
    const postingLine: PostingLineInput = {
      accountId: line.accountId,
      memo: normalizeText(line.memo ?? null),
      partyType,
      partyId: partyType === 'customer' || partyType === 'supplier' ? partyId : null,
      partyName,
    };
    if (debit > 0) postingLine.debitUsdCents = debit;
    if (credit > 0) postingLine.creditUsdCents = credit;
    postingLines.push(postingLine);
  }
  return postingLines;
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  try {
    const { results } = await db
      .prepare(
        `SELECT ${JOURNAL_ENTRY_COLUMNS}
           FROM journal_entries e
          WHERE e.source_type = 'opening_entry'
          ORDER BY e.entry_date DESC, e.id DESC`,
      )
      .bind()
      .all<JournalEntryRow>();
    const entries = await loadEntryDtos(db, results);
    return json(entries.map(toOpeningDto));
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'opening_entry.list');
  }
}

async function handleCreate(context: AccountingContext): Promise<Response> {
  const parsed = await parsePayload(context.request, openingEntryCreate);
  if (!parsed.ok) return parsed.response;
  const input = parsed.data;

  const db = context.env.DB;
  const createdBy = actorUsername(context);
  const entryDate = input.entryDate.trim();
  const description = normalizeText(input.description ?? null) ?? DEFAULT_DESCRIPTION;
  const note = normalizeText(input.note ?? null);

  try {
    const today = await todayStoreDate(db);
    if (!DATE_PATTERN.test(entryDate) || !isValidDateString(entryDate)) {
      return fail('INVALID_DATE', 422, 'entryDate must be a valid YYYY-MM-DD date', {
        field: 'entryDate',
        entryDate,
      });
    }
    if (entryDate > today) {
      return fail('INVALID_DATE', 422, 'entryDate cannot be in the future', {
        field: 'entryDate',
        entryDate,
        today,
      });
    }
    const locked = await periodLockGuard(db, entryDate);
    if (locked) return locked;

    const year = Number(entryDate.slice(0, 4));
    const dto = await withTransaction(db, async () => {
      const active = await db
        .prepare(
          `SELECT id FROM journal_entries
            WHERE source_type = 'opening_entry'
              AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL
            ORDER BY id ASC LIMIT 1`,
        )
        .bind()
        .first<{ id: number }>();
      if (active) {
        throw new AccountingError('OPENING_ENTRY_EXISTS', 409, 'An active opening entry already exists', {
          entryId: Number(active.id),
        });
      }

      const lines = await buildOpeningLines(db, input);
      const created = await createJournalEntry(db, {
        entryDate,
        description,
        note,
        sourceType: 'opening_entry',
        sourceId: year,
        sourceRef: `OPEN-${year}`,
        createdBy,
        lines,
      });

      // The manual opening entry supersedes the automatic cash opening: if an
      // active automatic opening_balance entry exists, reverse it so cash is
      // not counted twice.
      const autoOpening = await db
        .prepare(
          `SELECT id FROM journal_entries
            WHERE source_type = 'opening_balance'
              AND voided_by_entry_id IS NULL AND reverses_entry_id IS NULL
            ORDER BY id ASC LIMIT 1`,
        )
        .bind()
        .first<{ id: number }>();
      if (autoOpening) {
        // System cleanup: the superseded automatic opening_balance entry may
        // itself be older than the lock while the new opening entry is in an
        // open period, so this replacement reversal bypasses the period lock.
        await reverseEntry(db, Number(autoOpening.id), {
          date: today,
          reason: AUTO_OPENING_REVERSAL_REASON,
          createdBy,
          ignorePeriodLock: true,
        });
      }

      const loaded = await loadEntryDto(db, created.id);
      if (!loaded) {
        throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load created opening entry');
      }
      return toOpeningDto(loaded);
    });

    await auditSafe(db, context, {
      action: 'opening_entry.create',
      entityType: 'journal_entry',
      entityId: dto.id,
      summary: `قيد افتتاحي ${dto.entryNo}`,
      after: dto,
    });
    return json(dto, 201);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'opening_entry.create');
  }
}

async function handleReverse(context: AccountingContext, path: ResourcePath): Promise<Response> {
  if (path.suffix !== null && path.suffix !== 'reverse') return fail('NOT_FOUND', 404, 'Not found');
  if (path.id === null) return fail('ENTRY_NOT_FOUND', 404, 'Opening entry not found');

  const parsed = await parsePayload(context.request, openingEntryReverse, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;

  const db = context.env.DB;
  const createdBy = actorUsername(context);
  try {
    const today = await todayStoreDate(db);
    const result = await withTransaction(db, async () => {
      const row = await db
        .prepare(
          `SELECT id, entry_no, entry_date, source_type, reverses_entry_id, voided_by_entry_id
             FROM journal_entries WHERE id = ?`,
        )
        .bind(path.id as number)
        .first<{
          id: number;
          entry_no: string;
          entry_date: string;
          source_type: string | null;
          reverses_entry_id: number | null;
          voided_by_entry_id: number | null;
        }>();
      if (!row) {
        throw new AccountingError('ENTRY_NOT_FOUND', 404, 'Opening entry not found', {
          entryId: path.id,
        });
      }
      if (row.source_type !== 'opening_entry') {
        throw new AccountingError('ENTRY_NOT_REVERSIBLE', 422, 'Journal entry is not an opening entry', {
          entryId: row.id,
          sourceType: row.source_type,
        });
      }
      if (row.reverses_entry_id !== null || row.voided_by_entry_id !== null) {
        throw new AccountingError('ENTRY_NOT_REVERSIBLE', 422, 'Opening entry is not active', {
          entryId: row.id,
          voidedByEntryId: row.voided_by_entry_id,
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
        if (entryDate < row.entry_date) {
          throw new AccountingError('INVALID_DATE', 422, 'entryDate cannot be before the opening entry date', {
            field: 'entryDate',
            entryDate,
            openingEntryDate: row.entry_date,
          });
        }
      }

      const reason = normalizeText(parsed.data.note ?? null) ?? undefined;
      const reversalId = await reverseEntry(db, row.id, {
        date: entryDate,
        reason,
        createdBy,
      });
      if (reversalId === null || reversalId === undefined) {
        throw new AccountingError('ENTRY_NOT_REVERSIBLE', 422, 'Opening entry cannot be reversed', {
          entryId: row.id,
        });
      }

      const loaded = await loadEntryDto(db, row.id);
      if (!loaded) {
        throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load reversed opening entry');
      }
      return { dto: toOpeningDto(loaded), entryNo: row.entry_no, reversalId };
    });

    await auditSafe(db, context, {
      action: 'opening_entry.reverse',
      entityType: 'journal_entry',
      entityId: path.id,
      summary: `عكس قيد افتتاحي ${result.entryNo}`,
      after: result.dto,
      metadata: { entryId: path.id, reversalEntryId: result.reversalId },
    });
    return json(result.dto);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'opening_entry.reverse');
  }
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/opening-entry` — list opening entries newest first. */
export async function onRequestList(context: AccountingContext): Promise<Response> {
  const path = parseOpeningPath(context);
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleList(context);
}

/** `POST /api/accounting/opening-entry` — create (also tolerates `/:id/reverse`). */
export async function onRequestCreate(context: AccountingContext): Promise<Response> {
  const path = parseOpeningPath(context);
  if (path.suffix === 'reverse') return handleReverse(context, path);
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleCreate(context);
}

/** `POST /api/accounting/opening-entry/:id/reverse` — reverse active opening. */
export async function onRequestReverse(context: AccountingContext): Promise<Response> {
  return handleReverse(context, parseOpeningPath(context));
}

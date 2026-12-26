/**
 * Accounting · Cheques API (v4, Part B).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/accounting/cheques`               → ChequeDto[] (filters: direction,
 *   status, partyType, q, from, to, overdue=1; order due_date ASC, id DESC)
 * - `POST   /api/accounting/cheques`               → 201 ChequeDto (status always pending)
 * - `PATCH  /api/accounting/cheques/:id`           → ChequeDto (pending/deposited only)
 * - `DELETE /api/accounting/cheques/:id`           → `{deleted:id}` (cleared blocked)
 * - `POST   /api/accounting/cheques/:id/status`    → ChequeDto (lifecycle + GL)
 *
 * GL integration (via A1's posting engine):
 * - incoming → cleared: Dr bank / Cr AR (party = cheque party), date = clearedAt.
 * - outgoing → cleared: Dr AP (party = cheque party) / Cr bank, date = clearedAt.
 * - cleared → bounced: the active `cheque_cleared` entry is reversed (date =
 *   bounce date / today, reason mentions the cheque number); re-clearing later
 *   posts a fresh normal entry because the old one is voided.
 */
import { z } from 'zod';
import {
  createJournalEntry,
  reverseEntry,
  systemAccountId,
  todayStoreDate,
  withTransaction,
} from '../accounting/posting';
import {
  accountingErrorResponse,
  actorUsername,
  auditSafe,
  escapeLike,
  findActiveJournalEntry,
  internalErrorResponse,
  isValidDateString,
  normalizeNullableText,
  parseIdFromContext,
  periodLockGuard,
  readJsonObject,
  validationFail,
  type AccountingContext,
} from './_lib/accountingExtras';
import { fail, json } from './_lib/errors';

export type ChequeDirection = 'incoming' | 'outgoing';
export type ChequePartyType = 'customer' | 'supplier' | 'other';
export type ChequeCurrency = 'USD' | 'TL' | 'SYP';
export type ChequeStatus = 'pending' | 'deposited' | 'cleared' | 'bounced' | 'cancelled';

export interface ChequeDto {
  id: number;
  chequeNo: string;
  direction: ChequeDirection;
  partyType: ChequePartyType;
  partyName: string;
  bankName: string | null;
  currency: ChequeCurrency;
  amountMinor: number;
  amountUsdCents: number;
  dueDate: string;
  issueDate: string | null;
  status: ChequeStatus;
  notes: string | null;
  reference: string | null;
  createdBy: string | null;
  clearedAt: string | null;
  createdAt: string;
  updatedAt: string;
  isOverdue: boolean;
}

interface ChequeRow {
  id: number;
  cheque_no: string;
  direction: string;
  party_type: string;
  party_name: string;
  bank_name: string | null;
  currency: string;
  amount_minor: number;
  amount_usd_cents: number;
  due_date: string;
  issue_date: string | null;
  status: string;
  notes: string | null;
  reference: string | null;
  created_by: string | null;
  cleared_at: string | null;
  created_at: string;
  updated_at: string;
}

export const CHEQUE_DIRECTIONS = ['incoming', 'outgoing'] as const;
export const CHEQUE_PARTY_TYPES = ['customer', 'supplier', 'other'] as const;
/** Legacy row/read set (historical TL cheques remain readable). */
export const CHEQUE_CURRENCIES = ['USD', 'TL', 'SYP'] as const;
/** New writes accept USD/SYP only (Turkish Lira retired in 4.1). */
export const CHEQUE_WRITE_CURRENCIES = ['USD', 'SYP'] as const;
export const CHEQUE_STATUSES = ['pending', 'deposited', 'cleared', 'bounced', 'cancelled'] as const;

const ALLOWED_TRANSITIONS: Record<ChequeStatus, readonly ChequeStatus[]> = {
  pending: ['deposited', 'cleared', 'bounced', 'cancelled'],
  deposited: ['cleared', 'bounced', 'cancelled', 'pending'],
  cleared: ['bounced'],
  bounced: ['pending', 'deposited', 'cancelled'],
  cancelled: [],
};

const EDITABLE_KEYS = [
  'chequeNo',
  'direction',
  'partyType',
  'partyName',
  'bankName',
  'currency',
  'amountMinor',
  'amountUsdCents',
  'dueDate',
  'issueDate',
  'reference',
  'notes',
] as const;

function isChequeDirection(value: string): value is ChequeDirection {
  return (CHEQUE_DIRECTIONS as readonly string[]).includes(value);
}
function isChequePartyType(value: string): value is ChequePartyType {
  return (CHEQUE_PARTY_TYPES as readonly string[]).includes(value);
}
function isChequeStatus(value: string): value is ChequeStatus {
  return (CHEQUE_STATUSES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

const safeInt = z.number().int().refine(Number.isSafeInteger, 'Must be a safe integer');
const positiveSafeInt = safeInt.refine((value) => value > 0, 'Must be greater than zero');
const dateSchema = z.string().refine(isValidDateString, 'Invalid date, expected YYYY-MM-DD');

const chequeInputSchema = z.object({
  chequeNo: z.string().trim().min(1).max(80),
  direction: z.enum(CHEQUE_DIRECTIONS),
  partyType: z.enum(CHEQUE_PARTY_TYPES).optional(),
  partyName: z.string().trim().min(1).max(160),
  bankName: z.string().trim().max(120).nullable().optional(),
  currency: z.enum(CHEQUE_WRITE_CURRENCIES).optional(),
  amountMinor: positiveSafeInt,
  amountUsdCents: positiveSafeInt,
  dueDate: dateSchema,
  issueDate: dateSchema.nullable().optional(),
  reference: z.string().trim().max(120).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

type ChequeInput = z.infer<typeof chequeInputSchema>;

function validateChequeInput(
  raw: unknown,
): { ok: true; value: ChequeInput } | { ok: false; response: Response } {
  // Turkish Lira is retired for new/edited cheques (legacy TL rows stay
  // readable and can still transition status); reject it explicitly.
  if (
    raw !== null &&
    typeof raw === 'object' &&
    (raw as { currency?: unknown }).currency === 'TL'
  ) {
    return {
      ok: false,
      response: fail('UNSUPPORTED_CURRENCY', 422, 'Turkish Lira is no longer supported', {
        currency: 'TL',
      }),
    };
  }
  const parsed = chequeInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, response: validationFail('Validation failed', parsed.error.issues) };
  }
  const value = parsed.data;
  const currency = value.currency ?? 'USD';
  if (currency === 'USD' && value.amountUsdCents !== value.amountMinor) {
    return {
      ok: false,
      response: validationFail(
        'For USD cheques amountUsdCents must equal amountMinor',
        [
          {
            path: ['amountUsdCents'],
            message: 'amountUsdCents must equal amountMinor when currency is USD',
          },
        ],
      ),
    };
  }
  return { ok: true, value };
}

/**
 * Sanity-check a SYP cheque's USD equivalent against the latest exchange
 * rate. SYP minor units are whole pounds; USD cents = pounds × 100 / rate.
 * A ±10% band tolerates the UI's manual USD override and rounding while
 * catching a forgotten or wildly stale conversion. When no SYP rate has ever
 * been recorded the check is skipped (cannot verify without a rate).
 */
async function validateSypChequeRate(
  db: DatabaseHandle,
  value: ChequeInput,
): Promise<Response | null> {
  if ((value.currency ?? 'USD') !== 'SYP') return null;
  const row = await db
    .prepare(
      `SELECT units_per_usd FROM exchange_rates
        WHERE currency = 'SYP'
        ORDER BY effective_date DESC, id DESC LIMIT 1`,
    )
    .first<{ units_per_usd: string }>();
  const rateText = (row?.units_per_usd ?? '').trim();
  if (!rateText || !/^\d+(?:\.\d+)?$/.test(rateText)) return null;
  const [intPart, fracPart = ''] = rateText.split('.');
  const rateNumerator = BigInt(`${intPart}${fracPart}` || '0');
  if (rateNumerator <= 0n) return null;
  const scale = fracPart.length;
  const numerator = BigInt(value.amountMinor) * 100n * 10n ** BigInt(scale);
  const expectedBig = (numerator + rateNumerator / 2n) / rateNumerator;
  if (expectedBig <= 0n || expectedBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const expectedUsdCents = Number(expectedBig);
  const tolerance = Math.max(1, Math.round(expectedUsdCents * 0.1));
  if (Math.abs(value.amountUsdCents - expectedUsdCents) > tolerance) {
    return validationFail('SYP cheque USD amount does not match the current rate', [
      {
        path: ['amountUsdCents'],
        message: `Expected about ${expectedUsdCents} USD cents at rate ${rateText} (within 10%)`,
      },
    ]);
  }
  return null;
}

const statusSchema = z.object({
  status: z.enum(CHEQUE_STATUSES),
  date: dateSchema.nullable().optional(),
  note: z.string().trim().max(300).nullable().optional(),
});

/* ------------------------------------------------------------------ */
/* DTO + row helpers                                                  */
/* ------------------------------------------------------------------ */

function toChequeDto(row: ChequeRow, today: string): ChequeDto {
  const status = row.status as ChequeStatus;
  return {
    id: row.id,
    chequeNo: row.cheque_no,
    direction: row.direction as ChequeDirection,
    partyType: row.party_type as ChequePartyType,
    partyName: row.party_name,
    bankName: row.bank_name,
    currency: row.currency as ChequeCurrency,
    amountMinor: row.amount_minor,
    amountUsdCents: row.amount_usd_cents,
    dueDate: row.due_date,
    issueDate: row.issue_date,
    status,
    notes: row.notes,
    reference: row.reference,
    createdBy: row.created_by,
    clearedAt: row.cleared_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isOverdue: (status === 'pending' || status === 'deposited') && row.due_date < today,
  };
}

function rowToInputRaw(row: ChequeRow): Record<string, unknown> {
  return {
    chequeNo: row.cheque_no,
    direction: row.direction,
    partyType: row.party_type,
    partyName: row.party_name,
    bankName: row.bank_name,
    currency: row.currency,
    amountMinor: row.amount_minor,
    amountUsdCents: row.amount_usd_cents,
    dueDate: row.due_date,
    issueDate: row.issue_date,
    reference: row.reference,
    notes: row.notes,
  };
}

async function getChequeRow(db: DatabaseHandle, id: number): Promise<ChequeRow | null> {
  const row = await db.prepare('SELECT * FROM cheques WHERE id = ?').bind(id).first<ChequeRow>();
  return row ?? null;
}

/* ------------------------------------------------------------------ */
/* GL posting for cleared cheques                                     */
/* ------------------------------------------------------------------ */

async function ensureChequeClearedEntry(
  db: DatabaseHandle,
  row: ChequeRow,
  entryDate: string,
  note: string | null,
  createdBy: string | null,
): Promise<{ id: number; entryNo: string }> {
  const existing = await findActiveJournalEntry(db, 'cheque_cleared', row.id);
  if (existing) return { id: existing.id, entryNo: existing.entryNo };

  const amount = row.amount_usd_cents;
  const partyType = row.party_type as ChequePartyType;
  const bankAccountId = await systemAccountId(db, 'bank');

  if (row.direction === 'incoming') {
    const arAccountId = await systemAccountId(db, 'ar');
    return createJournalEntry(db, {
      entryDate,
      description: `تحصيل شيك وارد رقم ${row.cheque_no} — ${row.party_name}`,
      note,
      sourceType: 'cheque_cleared',
      sourceId: row.id,
      sourceRef: row.cheque_no,
      createdBy,
      lines: [
        {
          accountId: bankAccountId,
          debitUsdCents: amount,
          memo: `إيداع شيك وارد رقم ${row.cheque_no}`,
        },
        {
          accountId: arAccountId,
          creditUsdCents: amount,
          memo: `تحصيل شيك وارد رقم ${row.cheque_no}`,
          partyType,
          partyId: null,
          partyName: row.party_name,
        },
      ],
    });
  }

  const apAccountId = await systemAccountId(db, 'ap');
  return createJournalEntry(db, {
    entryDate,
    description: `صرف شيك صادر رقم ${row.cheque_no} — ${row.party_name}`,
    note,
    sourceType: 'cheque_cleared',
    sourceId: row.id,
    sourceRef: row.cheque_no,
    createdBy,
    lines: [
      {
        accountId: apAccountId,
        debitUsdCents: amount,
        memo: `صرف شيك صادر رقم ${row.cheque_no}`,
        partyType,
        partyId: null,
        partyName: row.party_name,
      },
      {
        accountId: bankAccountId,
        creditUsdCents: amount,
        memo: `صرف شيك صادر رقم ${row.cheque_no}`,
      },
    ],
  });
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  const params = new URL(context.request.url).searchParams;

  const directionRaw = params.get('direction');
  let direction: ChequeDirection | null = null;
  if (directionRaw !== null && directionRaw !== '') {
    if (!isChequeDirection(directionRaw)) {
      return validationFail('Invalid direction filter', [
        { path: ['direction'], message: 'Expected incoming or outgoing' },
      ]);
    }
    direction = directionRaw;
  }

  const statusRaw = params.get('status');
  let status: ChequeStatus | null = null;
  if (statusRaw !== null && statusRaw !== '') {
    if (!isChequeStatus(statusRaw)) {
      return validationFail('Invalid status filter', [
        { path: ['status'], message: 'Unknown cheque status' },
      ]);
    }
    status = statusRaw;
  }

  const partyTypeRaw = params.get('partyType');
  let partyType: ChequePartyType | null = null;
  if (partyTypeRaw !== null && partyTypeRaw !== '') {
    if (!isChequePartyType(partyTypeRaw)) {
      return validationFail('Invalid partyType filter', [
        { path: ['partyType'], message: 'Expected customer, supplier or other' },
      ]);
    }
    partyType = partyTypeRaw;
  }

  const fromRaw = params.get('from');
  let from: string | null = null;
  if (fromRaw !== null && fromRaw !== '') {
    if (!isValidDateString(fromRaw)) {
      return validationFail('Invalid from date', [
        { path: ['from'], message: 'Expected a real date in YYYY-MM-DD form' },
      ]);
    }
    from = fromRaw;
  }

  const toRaw = params.get('to');
  let to: string | null = null;
  if (toRaw !== null && toRaw !== '') {
    if (!isValidDateString(toRaw)) {
      return validationFail('Invalid to date', [
        { path: ['to'], message: 'Expected a real date in YYYY-MM-DD form' },
      ]);
    }
    to = toRaw;
  }

  if (from !== null && to !== null && from > to) {
    return validationFail('from must be on or before to', [
      { path: ['from'], message: 'from must be on or before to' },
    ]);
  }

  try {
    const today = await todayStoreDate(db);
    const where: string[] = [];
    const binds: unknown[] = [];

    if (direction !== null) {
      where.push('direction = ?');
      binds.push(direction);
    }
    if (status !== null) {
      where.push('status = ?');
      binds.push(status);
    }
    if (partyType !== null) {
      where.push('party_type = ?');
      binds.push(partyType);
    }
    if (from !== null) {
      where.push('due_date >= ?');
      binds.push(from);
    }
    if (to !== null) {
      where.push('due_date <= ?');
      binds.push(to);
    }
    const q = (params.get('q') ?? '').trim();
    if (q.length > 0) {
      const like = `%${escapeLike(q)}%`;
      where.push(
        `(cheque_no LIKE ? ESCAPE '\\' OR party_name LIKE ? ESCAPE '\\'` +
          ` OR COALESCE(bank_name, '') LIKE ? ESCAPE '\\'` +
          ` OR COALESCE(reference, '') LIKE ? ESCAPE '\\'` +
          ` OR COALESCE(notes, '') LIKE ? ESCAPE '\\')`,
      );
      binds.push(like, like, like, like, like);
    }
    const overdueRaw = params.get('overdue');
    if (overdueRaw === '1' || overdueRaw === 'true') {
      where.push("status IN ('pending', 'deposited') AND due_date < ?");
      binds.push(today);
    }

    const sql =
      `SELECT * FROM cheques` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY due_date ASC, id DESC`;
    const { results } = await db.prepare(sql).bind(...binds).all<ChequeRow>();
    return json(results.map((row) => toChequeDto(row, today)));
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'cheque.list');
  }
}

async function handleCreate(context: AccountingContext): Promise<Response> {
  const bodyResult = await readJsonObject(context.request);
  if (!bodyResult.ok) return bodyResult.response;
  const validated = validateChequeInput(bodyResult.data);
  if (!validated.ok) return validated.response;
  const input = validated.value;

  const db = context.env.DB;
  const actorName = actorUsername(context);

  try {
    const rateFailure = await validateSypChequeRate(db, input);
    if (rateFailure) return rateFailure;
    const result = await db
      .prepare(
        `INSERT INTO cheques
           (cheque_no, direction, party_type, party_name, bank_name, currency,
            amount_minor, amount_usd_cents, due_date, issue_date, status, notes,
            reference, created_by, cleared_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL)`,
      )
      .bind(
        input.chequeNo,
        input.direction,
        input.partyType ?? 'other',
        input.partyName,
        normalizeNullableText(input.bankName),
        input.currency ?? 'USD',
        input.amountMinor,
        input.amountUsdCents,
        input.dueDate,
        normalizeNullableText(input.issueDate),
        normalizeNullableText(input.notes),
        normalizeNullableText(input.reference),
        actorName,
      )
      .run();
    const id = Number(result.meta.last_row_id);
    const row = await getChequeRow(db, id);
    if (!row) throw new Error(`Cheque ${id} missing after insert`);
    const today = await todayStoreDate(db);
    const dto = toChequeDto(row, today);

    await auditSafe(db, context, {
      action: 'cheque.create',
      entityType: 'cheque',
      entityId: id,
      summary: `إنشاء شيك ${dto.chequeNo}`,
      after: {
        chequeNo: dto.chequeNo,
        direction: dto.direction,
        partyType: dto.partyType,
        partyName: dto.partyName,
        currency: dto.currency,
        amountMinor: dto.amountMinor,
        amountUsdCents: dto.amountUsdCents,
        dueDate: dto.dueDate,
        status: dto.status,
      },
    });

    return json(dto, 201);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'cheque.create');
  }
}

async function handlePatch(context: AccountingContext): Promise<Response> {
  const id = parseIdFromContext(context, 'cheques');
  if (id === null) return fail('CHEQUE_NOT_FOUND', 404, 'Cheque not found');

  const bodyResult = await readJsonObject(context.request, { allowEmpty: true });
  if (!bodyResult.ok) return bodyResult.response;
  const raw = bodyResult.data;
  if ('status' in raw) {
    return validationFail('Cheque status must be changed via the status endpoint', [
      { path: ['status'], message: 'Status changes are not allowed through PATCH' },
    ]);
  }

  const db = context.env.DB;
  try {
    const existing = await getChequeRow(db, id);
    if (!existing) return fail('CHEQUE_NOT_FOUND', 404, 'Cheque not found', { id });
    if (existing.status !== 'pending' && existing.status !== 'deposited') {
      return fail('CHEQUE_LOCKED', 409, 'Cheque cannot be edited in its current status', {
        id,
        status: existing.status,
      });
    }

    const merged = rowToInputRaw(existing);
    for (const key of EDITABLE_KEYS) {
      if (key in raw) merged[key] = raw[key];
    }
    const validated = validateChequeInput(merged);
    if (!validated.ok) return validated.response;
    const v = validated.value;
    if ('currency' in raw || 'amountMinor' in raw || 'amountUsdCents' in raw) {
      const rateFailure = await validateSypChequeRate(db, v);
      if (rateFailure) return rateFailure;
    }

    await db
      .prepare(
        `UPDATE cheques
            SET cheque_no = ?, direction = ?, party_type = ?, party_name = ?,
                bank_name = ?, currency = ?, amount_minor = ?, amount_usd_cents = ?,
                due_date = ?, issue_date = ?, notes = ?, reference = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(
        v.chequeNo,
        v.direction,
        v.partyType ?? 'other',
        v.partyName,
        normalizeNullableText(v.bankName),
        v.currency ?? 'USD',
        v.amountMinor,
        v.amountUsdCents,
        v.dueDate,
        normalizeNullableText(v.issueDate),
        normalizeNullableText(v.notes),
        normalizeNullableText(v.reference),
        id,
      )
      .run();

    const updated = await getChequeRow(db, id);
    if (!updated) throw new Error(`Cheque ${id} missing after update`);
    const today = await todayStoreDate(db);
    const dto = toChequeDto(updated, today);

    await auditSafe(db, context, {
      action: 'cheque.update',
      entityType: 'cheque',
      entityId: id,
      summary: `تعديل شيك ${dto.chequeNo}`,
      before: {
        chequeNo: existing.cheque_no,
        direction: existing.direction,
        partyType: existing.party_type,
        partyName: existing.party_name,
        bankName: existing.bank_name,
        currency: existing.currency,
        amountMinor: existing.amount_minor,
        amountUsdCents: existing.amount_usd_cents,
        dueDate: existing.due_date,
        issueDate: existing.issue_date,
        notes: existing.notes,
        reference: existing.reference,
      },
      after: {
        chequeNo: dto.chequeNo,
        direction: dto.direction,
        partyType: dto.partyType,
        partyName: dto.partyName,
        bankName: dto.bankName,
        currency: dto.currency,
        amountMinor: dto.amountMinor,
        amountUsdCents: dto.amountUsdCents,
        dueDate: dto.dueDate,
        issueDate: dto.issueDate,
        notes: dto.notes,
        reference: dto.reference,
      },
    });

    return json(dto);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'cheque.update');
  }
}

async function handleDelete(context: AccountingContext): Promise<Response> {
  const id = parseIdFromContext(context, 'cheques');
  if (id === null) return fail('CHEQUE_NOT_FOUND', 404, 'Cheque not found');

  const db = context.env.DB;
  try {
    const row = await getChequeRow(db, id);
    if (!row) return fail('CHEQUE_NOT_FOUND', 404, 'Cheque not found', { id });
    if (row.status === 'cleared') {
      return fail('CHEQUE_CLEARED', 409, 'Cleared cheques must be bounced before deletion', {
        id,
        status: row.status,
      });
    }
    await db.prepare('DELETE FROM cheques WHERE id = ?').bind(id).run();
    await auditSafe(db, context, {
      action: 'cheque.delete',
      entityType: 'cheque',
      entityId: id,
      summary: `حذف شيك ${row.cheque_no}`,
      before: {
        chequeNo: row.cheque_no,
        direction: row.direction,
        partyType: row.party_type,
        partyName: row.party_name,
        amountMinor: row.amount_minor,
        amountUsdCents: row.amount_usd_cents,
        dueDate: row.due_date,
        status: row.status,
      },
    });
    return json({ deleted: id });
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'cheque.delete');
  }
}

async function handleStatus(context: AccountingContext): Promise<Response> {
  const id = parseIdFromContext(context, 'cheques');
  if (id === null) return fail('CHEQUE_NOT_FOUND', 404, 'Cheque not found');

  const bodyResult = await readJsonObject(context.request);
  if (!bodyResult.ok) return bodyResult.response;
  const parsed = statusSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === 'date')) {
      return fail('INVALID_DATE', 422, 'Date must be a real date in YYYY-MM-DD form', {
        field: 'date',
        issues: parsed.error.issues,
      });
    }
    return validationFail('Validation failed', parsed.error.issues);
  }
  const body = parsed.data;
  const to = body.status;
  const note = normalizeNullableText(body.note);

  const db = context.env.DB;
  const actorName = actorUsername(context);

  try {
    const row = await getChequeRow(db, id);
    if (!row) return fail('CHEQUE_NOT_FOUND', 404, 'Cheque not found', { id });

    const from = row.status as ChequeStatus;
    const today = await todayStoreDate(db);

    let date: string | null = null;
    if (body.date !== undefined && body.date !== null) {
      if (body.date > today) {
        return fail('INVALID_DATE', 422, 'Date cannot be in the future', {
          date: body.date,
          today,
        });
      }
      date = body.date;
    }

    // Same status is idempotent: return the DTO, never post a second entry.
    if (from === to) {
      return json(toChequeDto(row, today), 200);
    }

    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      return fail(
        'INVALID_CHEQUE_STATUS',
        422,
        `Invalid cheque status transition from ${from} to ${to}`,
        { from, to },
      );
    }

    const effectiveDate = date ?? today;
    // Clearing posts a journal entry; bouncing reverses it. Guard the
    // transition date before changing the cheque row.
    if (to === 'cleared' || (from === 'cleared' && to === 'bounced')) {
      const locked = await periodLockGuard(db, effectiveDate);
      if (locked) return locked;
    }
    let journalEntryId: number | null = null;

    // The cheque row transition and its GL posting/reversal commit together.
    return await withTransaction(db, async () => {
    if (to === 'cleared') {
      await db
        .prepare(
          `UPDATE cheques
              SET status = 'cleared', cleared_at = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(effectiveDate, id)
        .run();
      try {
        const entry = await ensureChequeClearedEntry(db, row, effectiveDate, note, actorName);
        journalEntryId = entry.id;
      } catch (err) {
        // Restore the previous row so status and GL never diverge.
        try {
          await db
            .prepare('UPDATE cheques SET status = ?, cleared_at = ?, updated_at = ? WHERE id = ?')
            .bind(row.status, row.cleared_at, row.updated_at, id)
            .run();
        } catch (restoreErr) {
          console.error('[accounting] failed to restore cheque after posting failure', restoreErr);
        }
        throw err;
      }
    } else if (from === 'cleared' && to === 'bounced') {
      const active = await findActiveJournalEntry(db, 'cheque_cleared', id);
      if (active) {
        const reason = note
          ? `ارتداد الشيك ${row.cheque_no} — ${note}`
          : `ارتداد الشيك ${row.cheque_no}`;
        journalEntryId = await reverseEntry(db, active.id, {
          date: effectiveDate,
          reason,
          createdBy: actorName,
        });
      }
      await db
        .prepare(
          `UPDATE cheques
              SET status = 'bounced', cleared_at = NULL,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(id)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE cheques
              SET status = ?, cleared_at = NULL,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(to, id)
        .run();
    }

    const updated = await getChequeRow(db, id);
    if (!updated) throw new Error(`Cheque ${id} missing after status update`);
    const dto = toChequeDto(updated, today);

    await auditSafe(db, context, {
      action: 'cheque.status',
      entityType: 'cheque',
      entityId: id,
      summary: `تغيير حالة الشيك ${row.cheque_no}: ${from} → ${to}`,
      before: { status: from, clearedAt: row.cleared_at },
      after: { status: dto.status, clearedAt: dto.clearedAt },
      metadata: { from, to, date: effectiveDate, note, journalEntryId },
    });

    return json(dto);
    });
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'cheque.status');
  }
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/cheques` — filtered list. */
export async function onRequestGet(context: AccountingContext): Promise<Response> {
  return handleList(context);
}

/**
 * `POST /api/accounting/cheques` — create (status always pending).
 * Also tolerates a catch-all `/:id/status` path as a fallback; the routes
 * table should wire `onRequestStatus` to that path explicitly.
 */
export async function onRequestPost(context: AccountingContext): Promise<Response> {
  const pathname = new URL(context.request.url).pathname;
  if (/\/status\/?$/.test(pathname)) return handleStatus(context);
  return handleCreate(context);
}

/** `PATCH /api/accounting/cheques/:id` — edit pending/deposited cheques. */
export async function onRequestPatch(context: AccountingContext): Promise<Response> {
  return handlePatch(context);
}

/** `DELETE /api/accounting/cheques/:id` — delete (cleared cheques blocked). */
export async function onRequestDelete(context: AccountingContext): Promise<Response> {
  return handleDelete(context);
}

/** `POST /api/accounting/cheques/:id/status` — lifecycle transition + GL. */
export async function onRequestStatus(context: AccountingContext): Promise<Response> {
  return handleStatus(context);
}

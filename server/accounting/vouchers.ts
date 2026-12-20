/**
 * Barhomnz 4.1 — Receipt / payment voucher service (design Part 4).
 *
 * A voucher is both a printable document and a source document for one
 * balanced journal entry:
 * - receipt: Dr payment account (cash/shamcash/bank/wallet), Cr contra account
 * - payment: Dr contra account, Cr payment account
 *
 * The voucher row, its journal entry, the optional customer cached-balance
 * adjustment and (on reversal) all reversal side effects commit atomically via
 * `withTransaction`; `createJournalEntry`/`reverseEntry` detect the open
 * transaction and run inline. Journal entries use `sourceType`
 * `receipt_voucher` / `payment_voucher` and `sourceId = voucher.id`, so the
 * posting path is idempotent per voucher.
 *
 * Domain failures throw `AccountingError(code, status, ...)` which the HTTP
 * handler maps straight to the shared error envelope.
 */
import { netUsdCentsFromPaymentMinor } from '../../shared/money';
import type { FxRate } from '../../shared/types';
import { isRealCalendarDate } from '../../shared/v4-accounting';
import {
  VOUCHER_KINDS,
  VOUCHER_METHODS,
  VOUCHER_PARTY_TYPES,
  type VoucherCreateInput,
  type VoucherKind,
  type VoucherMethod,
  type VoucherPartyType,
  type VoucherReverseInput,
} from '../../shared/v4-vouchers';
import { computeShiftTotals } from '../api/_lib/shiftMath';
import {
  AccountingError,
  assertPeriodOpen,
  createJournalEntry,
  reverseEntry,
  systemAccountId,
  todayStoreDate,
  withTransaction,
  type PostingLineInput,
} from './posting';

export interface VoucherDto {
  id: number;
  voucherNo: string;
  kind: VoucherKind;
  voucherDate: string;
  partyType: VoucherPartyType | null;
  partyId: number | null;
  partyName: string | null;
  contraAccountId: number;
  contraAccountCode: string;
  contraAccountNameAr: string;
  contraAccountNameEn: string;
  method: VoucherMethod;
  currency: 'USD' | 'SYP';
  amountMinor: number;
  rateId: number | null;
  rateUnitsPerUsd: string | null;
  amountUsdCents: number;
  shiftId: number | null;
  reference: string | null;
  description: string;
  note: string | null;
  status: 'active' | 'reversed';
  entryId: number | null;
  entryNo: string | null;
  reversalEntryId: number | null;
  createdBy: string | null;
  createdAt: string;
  reversedBy: string | null;
  reversedAt: string | null;
  costCenterId: number | null;
  costCenterCode: string | null;
  costCenterNameAr: string | null;
  costCenterNameEn: string | null;
}

interface VoucherRow {
  id: number;
  voucher_no: string;
  kind: string;
  voucher_date: string;
  party_type: string | null;
  party_id: number | null;
  party_name: string | null;
  contra_account_id: number;
  contra_account_code: string;
  contra_account_name_ar: string;
  contra_account_name_en: string;
  method: string;
  currency: string;
  amount_minor: number;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  amount_usd_cents: number;
  shift_id: number | null;
  reference: string | null;
  description: string;
  note: string | null;
  status: string;
  entry_id: number | null;
  entry_no: string | null;
  reversal_entry_id: number | null;
  created_by: string | null;
  created_at: string;
  reversed_by: string | null;
  reversed_at: string | null;
  cost_center_id: number | null;
  cost_center_code: string | null;
  cost_center_name_ar: string | null;
  cost_center_name_en: string | null;
}

export interface VoucherListFilters {
  kind?: VoucherKind | null;
  from?: string | null;
  to?: string | null;
  partyType?: VoucherPartyType | null;
  query?: string | null;
  limit?: number;
  offset?: number;
}

export interface VoucherListResult {
  rows: VoucherDto[];
  total: number;
}

export interface VoucherOperationOptions {
  createdBy?: string | null;
}

export interface CreateVoucherResult {
  voucher: VoucherDto;
  replayed: boolean;
}

const VOUCHER_SELECT = `
  SELECT v.id, v.voucher_no, v.kind, v.voucher_date, v.party_type, v.party_id,
         v.party_name, v.contra_account_id, a.code AS contra_account_code,
         a.name_ar AS contra_account_name_ar, a.name_en AS contra_account_name_en,
         v.method, v.currency, v.amount_minor, v.rate_id, v.rate_units_per_usd,
         v.amount_usd_cents, v.shift_id, v.reference, v.description, v.note,
         v.status, v.reversal_entry_id, v.reversed_by, v.reversed_at,
         v.created_by, v.created_at, v.cost_center_id,
         c.code AS cost_center_code, c.name_ar AS cost_center_name_ar,
         c.name_en AS cost_center_name_en,
         (SELECT e.id FROM journal_entries e
           WHERE e.source_type = CASE v.kind
                   WHEN 'receipt' THEN 'receipt_voucher'
                   ELSE 'payment_voucher'
                 END
             AND e.source_id = v.id AND e.reverses_entry_id IS NULL
           ORDER BY e.id ASC LIMIT 1) AS entry_id,
         (SELECT e.entry_no FROM journal_entries e
           WHERE e.source_type = CASE v.kind
                   WHEN 'receipt' THEN 'receipt_voucher'
                   ELSE 'payment_voucher'
                 END
             AND e.source_id = v.id AND e.reverses_entry_id IS NULL
           ORDER BY e.id ASC LIMIT 1) AS entry_no
    FROM vouchers v
    JOIN accounts a ON a.id = v.contra_account_id
    LEFT JOIN cost_centers c ON c.id = v.cost_center_id`;

const METHOD_ACCOUNT_KEY: Record<VoucherMethod, string> = {
  cash: 'cash',
  shamcash: 'shamcash',
  card: 'bank',
  wallet: 'wallet',
};

const SOURCE_TYPES: Record<VoucherKind, string> = {
  receipt: 'receipt_voucher',
  payment: 'payment_voucher',
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

function isPositiveSafeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function normalizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toVoucherDto(row: VoucherRow): VoucherDto {
  return {
    id: Number(row.id),
    voucherNo: row.voucher_no,
    kind: (row.kind === 'payment' ? 'payment' : 'receipt') as VoucherKind,
    voucherDate: row.voucher_date,
    partyType: (row.party_type ?? null) as VoucherPartyType | null,
    partyId: row.party_id === null || row.party_id === undefined ? null : Number(row.party_id),
    partyName: row.party_name ?? null,
    contraAccountId: Number(row.contra_account_id),
    contraAccountCode: row.contra_account_code,
    contraAccountNameAr: row.contra_account_name_ar,
    contraAccountNameEn: row.contra_account_name_en,
    method: (VOUCHER_METHODS as readonly string[]).includes(row.method)
      ? (row.method as VoucherMethod)
      : 'cash',
    currency: row.currency === 'SYP' ? 'SYP' : 'USD',
    amountMinor: Number(row.amount_minor),
    rateId: row.rate_id === null || row.rate_id === undefined ? null : Number(row.rate_id),
    rateUnitsPerUsd: row.rate_units_per_usd ?? null,
    amountUsdCents: Number(row.amount_usd_cents),
    shiftId: row.shift_id === null || row.shift_id === undefined ? null : Number(row.shift_id),
    reference: row.reference ?? null,
    description: row.description,
    note: row.note ?? null,
    status: row.status === 'reversed' ? 'reversed' : 'active',
    entryId: row.entry_id === null || row.entry_id === undefined ? null : Number(row.entry_id),
    entryNo: row.entry_no ?? null,
    reversalEntryId:
      row.reversal_entry_id === null || row.reversal_entry_id === undefined
        ? null
        : Number(row.reversal_entry_id),
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    reversedBy: row.reversed_by ?? null,
    reversedAt: row.reversed_at ?? null,
    costCenterId:
      row.cost_center_id === null || row.cost_center_id === undefined
        ? null
        : Number(row.cost_center_id),
    costCenterCode: row.cost_center_code ?? null,
    costCenterNameAr: row.cost_center_name_ar ?? null,
    costCenterNameEn: row.cost_center_name_en ?? null,
  };
}

async function fetchVoucherRow(db: DatabaseHandle, id: number): Promise<VoucherRow | null> {
  return db.prepare(`${VOUCHER_SELECT} WHERE v.id = ?`).bind(id).first<VoucherRow>();
}

async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<VoucherRow | null> {
  return db
    .prepare(`${VOUCHER_SELECT} WHERE v.client_request_id = ?`)
    .bind(clientRequestId)
    .first<VoucherRow>();
}

export async function getVoucher(db: DatabaseHandle, id: number): Promise<VoucherDto | null> {
  const row = await fetchVoucherRow(db, id);
  return row ? toVoucherDto(row) : null;
}

export async function listVouchers(
  db: DatabaseHandle,
  filters: VoucherListFilters = {},
): Promise<VoucherListResult> {
  const clauses: string[] = [];
  const binds: unknown[] = [];

  if (filters.kind) {
    clauses.push('v.kind = ?');
    binds.push(filters.kind);
  }
  if (filters.from) {
    clauses.push('v.voucher_date >= ?');
    binds.push(filters.from);
  }
  if (filters.to) {
    clauses.push('v.voucher_date <= ?');
    binds.push(filters.to);
  }
  if (filters.partyType) {
    clauses.push('v.party_type = ?');
    binds.push(filters.partyType);
  }
  const query = normalizeText(filters.query ?? null);
  if (query !== null) {
    const like = `%${escapeLike(query)}%`;
    clauses.push(
      `(v.voucher_no LIKE ? ESCAPE '\\'
        OR COALESCE(v.party_name, '') LIKE ? ESCAPE '\\'
        OR v.description LIKE ? ESCAPE '\\'
        OR COALESCE(v.reference, '') LIKE ? ESCAPE '\\'
        OR COALESCE(v.note, '') LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM accounts qa
           WHERE qa.id = v.contra_account_id
             AND (qa.code LIKE ? ESCAPE '\\'
                  OR qa.name_ar LIKE ? ESCAPE '\\'
                  OR qa.name_en LIKE ? ESCAPE '\\')
        ))`,
    );
    binds.push(like, like, like, like, like, like, like, like);
  }

  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  const rawLimit = filters.limit ?? DEFAULT_LIMIT;
  const rawOffset = filters.offset ?? 0;
  const limit =
    Number.isSafeInteger(rawLimit) && rawLimit > 0
      ? Math.min(MAX_LIMIT, rawLimit)
      : DEFAULT_LIMIT;
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM vouchers v${whereSql}`)
    .bind(...binds)
    .first<{ total: number }>();
  const { results } = await db
    .prepare(
      `${VOUCHER_SELECT}${whereSql} ORDER BY v.voucher_date DESC, v.id DESC LIMIT ? OFFSET ?`,
    )
    .bind(...binds, limit, offset)
    .all<VoucherRow>();

  return {
    rows: results.map(toVoucherDto),
    total: Number(countRow?.total ?? 0),
  };
}

interface RateRow {
  id: number;
  currency: string;
  effective_date: string;
  units_per_usd: string;
}

async function pinnedRate(
  db: DatabaseHandle,
  currency: 'SYP',
  date: string,
): Promise<FxRate | null> {
  const row = await db
    .prepare(
      `SELECT id, currency, effective_date, units_per_usd
         FROM exchange_rates
        WHERE currency = ? AND effective_date = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(currency, date)
    .first<RateRow>();
  if (!row) return null;
  return {
    id: Number(row.id),
    currency: 'SYP',
    effectiveDate: row.effective_date,
    unitsPerUsd: row.units_per_usd,
  };
}

async function staleRateDate(
  db: DatabaseHandle,
  currency: 'SYP',
  date: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT effective_date
         FROM exchange_rates
        WHERE currency = ? AND effective_date < ?
        ORDER BY effective_date DESC, created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(currency, date)
    .first<{ effective_date: string }>();
  return row?.effective_date ?? null;
}

interface ContraAccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  system_key: string | null;
  active: number;
  is_group: number;
}

async function nextVoucherNo(
  db: DatabaseHandle,
  kind: VoucherKind,
  voucherDate: string,
): Promise<string> {
  const prefix = kind === 'receipt' ? 'RV' : 'PV';
  const ymd = voucherDate.replace(/-/g, '');
  const head = `${prefix}-${ymd}-`;
  const row = await db
    .prepare('SELECT voucher_no FROM vouchers WHERE voucher_no LIKE ? ORDER BY voucher_no DESC LIMIT 1')
    .bind(`${head}%`)
    .first<{ voucher_no: string }>();
  let next = 1;
  if (row) {
    const tail = row.voucher_no.startsWith(head) ? row.voucher_no.slice(head.length) : '';
    const parsed = /^\d+$/.test(tail) ? Number(tail) : 0;
    if (Number.isSafeInteger(parsed) && parsed > 0) next = parsed + 1;
  }
  return `${head}${String(next).padStart(6, '0')}`;
}

interface ResolvedParty {
  partyType: VoucherPartyType | null;
  partyId: number | null;
  partyName: string | null;
}

async function resolveParty(
  db: DatabaseHandle,
  input: VoucherCreateInput,
): Promise<ResolvedParty> {
  const rawType = input.partyType ?? null;
  if (rawType !== null && !(VOUCHER_PARTY_TYPES as readonly string[]).includes(rawType)) {
    throw new AccountingError('VALIDATION_ERROR', 422, 'Invalid partyType', {
      field: 'partyType',
    });
  }
  const rawName = normalizeText(input.partyName ?? null);
  let partyType: VoucherPartyType | null = rawType;
  if (partyType === null && rawName !== null) partyType = 'other';

  if (partyType === 'customer') {
    if (!isPositiveSafeInt(input.partyId)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'partyId is required for a customer party', {
        field: 'partyId',
      });
    }
    const customer = await db
      .prepare('SELECT id, name FROM customers WHERE id = ?')
      .bind(input.partyId)
      .first<{ id: number; name: string }>();
    if (!customer) {
      throw new AccountingError('CUSTOMER_NOT_FOUND', 404, 'Customer not found', {
        partyId: input.partyId,
      });
    }
    return { partyType: 'customer', partyId: Number(customer.id), partyName: customer.name };
  }

  if (partyType === 'supplier') {
    if (!isPositiveSafeInt(input.partyId)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'partyId is required for a supplier party', {
        field: 'partyId',
      });
    }
    const supplier = await db
      .prepare('SELECT id, name FROM suppliers WHERE id = ?')
      .bind(input.partyId)
      .first<{ id: number; name: string }>();
    if (!supplier) {
      throw new AccountingError('SUPPLIER_NOT_FOUND', 404, 'Supplier not found', {
        partyId: input.partyId,
      });
    }
    return { partyType: 'supplier', partyId: Number(supplier.id), partyName: supplier.name };
  }

  if (partyType === 'other') {
    return { partyType: 'other', partyId: null, partyName: rawName };
  }
  return { partyType: null, partyId: null, partyName: null };
}

/**
 * Create a voucher, its journal entry and the customer cached-balance
 * adjustment atomically. A replay of the same `clientRequestId` returns the
 * original voucher with `replayed: true` and changes nothing.
 */
export async function createVoucher(
  db: DatabaseHandle,
  input: VoucherCreateInput,
  opts: VoucherOperationOptions = {},
): Promise<CreateVoucherResult> {
  const clientRequestId = normalizeText(input.clientRequestId ?? null);

  if (clientRequestId !== null) {
    const replay = await fetchByClientRequestId(db, clientRequestId);
    if (replay) return { voucher: toVoucherDto(replay), replayed: true };
  }

  return withTransaction(db, async () => {
    if (clientRequestId !== null) {
      const replay = await fetchByClientRequestId(db, clientRequestId);
      if (replay) return { voucher: toVoucherDto(replay), replayed: true };
    }

    if (!(VOUCHER_KINDS as readonly string[]).includes(input.kind)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Invalid voucher kind', { field: 'kind' });
    }
    const kind = input.kind as VoucherKind;

    const voucherDate = typeof input.voucherDate === 'string' ? input.voucherDate.trim() : '';
    if (!DATE_PATTERN.test(voucherDate) || !isRealCalendarDate(voucherDate)) {
      throw new AccountingError('INVALID_DATE', 422, 'voucherDate must be a valid YYYY-MM-DD date', {
        field: 'voucherDate',
        voucherDate: input.voucherDate,
      });
    }
    const today = await todayStoreDate(db);
    if (voucherDate > today) {
      throw new AccountingError('INVALID_DATE', 422, 'voucherDate cannot be in the future', {
        field: 'voucherDate',
        voucherDate,
        today,
      });
    }
    await assertPeriodOpen(db, voucherDate);

    if (!(VOUCHER_METHODS as readonly string[]).includes(input.method)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'Invalid payment method', {
        field: 'method',
      });
    }
    const method = input.method as VoucherMethod;

    if (input.currency !== 'USD' && input.currency !== 'SYP') {
      throw new AccountingError('UNSUPPORTED_CURRENCY', 422, 'currency must be USD or SYP', {
        field: 'currency',
        currency: input.currency,
      });
    }
    const currency: 'USD' | 'SYP' = input.currency;

    if (!isPositiveSafeInt(input.amountMinor)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'amountMinor must be a positive safe integer', {
        field: 'amountMinor',
      });
    }
    const amountMinor = input.amountMinor;

    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (description.length < 1 || description.length > 300) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'description must be 1 to 300 characters', {
        field: 'description',
      });
    }

    let rate: FxRate | null = null;
    if (currency === 'SYP') {
      rate = await pinnedRate(db, 'SYP', voucherDate);
      if (!rate) {
        throw new AccountingError('RATE_NOT_SET', 422, 'No exchange rate is set for SYP on the voucher date', {
          currency: 'SYP',
          voucherDate,
          staleEffectiveDate: await staleRateDate(db, 'SYP', voucherDate),
        });
      }
    }

    let amountUsdCents: number;
    try {
      amountUsdCents = netUsdCentsFromPaymentMinor(amountMinor, rate, currency);
    } catch {
      throw new AccountingError('AMOUNT_TOO_SMALL', 422, 'The voucher amount is too small to record', {
        amountMinor,
        currency,
      });
    }
    if (!Number.isSafeInteger(amountUsdCents) || amountUsdCents <= 0) {
      throw new AccountingError('AMOUNT_TOO_SMALL', 422, 'The voucher amount is too small to record', {
        amountMinor,
        currency,
      });
    }

    const contraAccountId = input.contraAccountId;
    if (!isPositiveSafeInt(contraAccountId)) {
      throw new AccountingError('VALIDATION_ERROR', 422, 'contraAccountId must be a positive integer', {
        field: 'contraAccountId',
      });
    }
    const contra = await db
      .prepare(
        `SELECT id, code, name_ar, name_en, system_key, active, is_group
           FROM accounts WHERE id = ?`,
      )
      .bind(contraAccountId)
      .first<ContraAccountRow>();
    if (!contra) {
      throw new AccountingError('ACCOUNT_NOT_FOUND', 422, `Account ${contraAccountId} not found`, {
        accountId: contraAccountId,
      });
    }
    if (Number(contra.is_group) === 1) {
      throw new AccountingError(
        'ACCOUNT_IS_GROUP',
        422,
        `Account ${contraAccountId} is a group account and cannot be used on a voucher`,
        { accountId: contraAccountId },
      );
    }
    if (Number(contra.active) !== 1) {
      throw new AccountingError('ACCOUNT_INACTIVE', 422, `Account ${contraAccountId} is inactive`, {
        accountId: contraAccountId,
      });
    }

    let costCenterId: number | null = null;
    if (input.costCenterId !== undefined && input.costCenterId !== null) {
      if (!isPositiveSafeInt(input.costCenterId)) {
        throw new AccountingError('VALIDATION_ERROR', 422, 'costCenterId must be a positive integer', {
          field: 'costCenterId',
        });
      }
      const costCenter = await db
        .prepare('SELECT id, active FROM cost_centers WHERE id = ?')
        .bind(input.costCenterId)
        .first<{ id: number; active: number }>();
      if (!costCenter) {
        throw new AccountingError('COST_CENTER_NOT_FOUND', 422, 'Cost center not found', {
          costCenterId: input.costCenterId,
        });
      }
      if (Number(costCenter.active) !== 1) {
        throw new AccountingError('COST_CENTER_INACTIVE', 422, 'Cost center is inactive', {
          costCenterId: input.costCenterId,
        });
      }
      costCenterId = Number(costCenter.id);
    }

    const party = await resolveParty(db, input);
    if (contra.system_key === 'ar' && party.partyType !== 'customer') {
      throw new AccountingError(
        'VALIDATION_ERROR',
        422,
        'Accounts receivable contra account requires a customer party',
        { field: 'partyType' },
      );
    }
    if (contra.system_key === 'ap' && party.partyType !== 'supplier') {
      throw new AccountingError(
        'VALIDATION_ERROR',
        422,
        'Accounts payable contra account requires a supplier party',
        { field: 'partyType' },
      );
    }

    const paymentAccountId = await systemAccountId(db, METHOD_ACCOUNT_KEY[method]);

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
      if (kind === 'payment') {
        const buckets = await computeShiftTotals(db, shiftId);
        const bucket = buckets[currency];
        if (method === 'cash') {
          if (amountMinor > bucket.expectedCash) {
            throw new AccountingError(
              'INSUFFICIENT_DRAWER_CASH',
              422,
              'Amount exceeds expected cash in the drawer for this currency',
              {
                currency,
                amountMinor,
                expectedCashMinor: bucket.expectedCash,
              },
            );
          }
        } else if (amountMinor > bucket.expectedShamCash) {
          throw new AccountingError(
            'INSUFFICIENT_SHAMCASH',
            422,
            'Amount exceeds expected ShamCash balance for this currency',
            {
              currency,
              amountMinor,
              expectedShamCashMinor: bucket.expectedShamCash,
            },
          );
        }
      }
    }

    const voucherNo = await nextVoucherNo(db, kind, voucherDate);
    const reference = normalizeText(input.reference ?? null);
    const note = normalizeText(input.note ?? null);
    const createdBy = normalizeText(opts.createdBy ?? null);
    const createdAt = utcTimestamp(new Date());

    let voucherId: number;
    try {
      const insert = await db
        .prepare(
          `INSERT INTO vouchers
             (voucher_no, kind, voucher_date, party_type, party_id, party_name,
              contra_account_id, method, currency, amount_minor, rate_id,
              rate_units_per_usd, amount_usd_cents, shift_id, reference,
              description, note, cost_center_id, status, client_request_id,
              created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .bind(
          voucherNo,
          kind,
          voucherDate,
          party.partyType,
          party.partyId,
          party.partyName,
          Number(contra.id),
          method,
          currency,
          amountMinor,
          rate?.id ?? null,
          rate?.unitsPerUsd ?? null,
          amountUsdCents,
          shiftId,
          reference,
          description,
          note,
          costCenterId,
          clientRequestId,
          createdBy,
          createdAt,
        )
        .run();
      voucherId = Number(insert.meta.last_row_id);
    } catch (err) {
      if (clientRequestId !== null && /UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err))) {
        const replay = await fetchByClientRequestId(db, clientRequestId);
        if (replay) return { voucher: toVoucherDto(replay), replayed: true };
      }
      throw err;
    }

    const memo = description;
    const currencyMemo = { currency, amountMinor };
    const partyFields: Pick<PostingLineInput, 'partyType' | 'partyId' | 'partyName'> =
      party.partyType !== null
        ? { partyType: party.partyType, partyId: party.partyId, partyName: party.partyName }
        : {};
    const paymentLine: PostingLineInput = {
      accountId: paymentAccountId,
      memo,
      ...currencyMemo,
    };
    const contraLine: PostingLineInput = {
      accountId: Number(contra.id),
      memo,
      ...currencyMemo,
      ...partyFields,
      ...(costCenterId !== null ? { costCenterId } : {}),
    };
    const lines: PostingLineInput[] =
      kind === 'receipt'
        ? [
            { ...paymentLine, debitUsdCents: amountUsdCents },
            { ...contraLine, creditUsdCents: amountUsdCents },
          ]
        : [
            { ...contraLine, debitUsdCents: amountUsdCents },
            { ...paymentLine, creditUsdCents: amountUsdCents },
          ];

    await createJournalEntry(db, {
      entryDate: voucherDate,
      description,
      note,
      sourceType: SOURCE_TYPES[kind],
      sourceId: voucherId,
      sourceRef: voucherNo,
      createdBy,
      lines,
    });

    if (party.partyType === 'customer' && party.partyId !== null) {
      const delta = kind === 'receipt' ? -amountUsdCents : amountUsdCents;
      await db
        .prepare(
          `UPDATE customers
              SET credit_balance_usd_cents = credit_balance_usd_cents + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(delta, party.partyId)
        .run();
    }

    const created = await fetchVoucherRow(db, voucherId);
    if (!created) {
      throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load created voucher');
    }
    return { voucher: toVoucherDto(created), replayed: false };
  });
}

/**
 * Reverse an active voucher: reverse its linked journal entry on `entryDate`
 * (default today), mark the voucher reversed and apply the opposite customer
 * cached-balance adjustment. Cash/ShamCash vouchers can only be reversed while
 * their shift is still open (`409 SHIFT_CLOSED`).
 */
export async function reverseVoucher(
  db: DatabaseHandle,
  id: number,
  input: VoucherReverseInput = {},
  opts: VoucherOperationOptions = {},
): Promise<VoucherDto> {
  return withTransaction(db, async () => {
    const row = await fetchVoucherRow(db, id);
    if (!row) {
      throw new AccountingError('VOUCHER_NOT_FOUND', 404, 'Voucher not found', { voucherId: id });
    }
    if (row.status !== 'active') {
      throw new AccountingError('VOUCHER_NOT_ACTIVE', 409, 'Voucher is not active and cannot be reversed', {
        voucherId: id,
        status: row.status,
      });
    }

    const today = await todayStoreDate(db);
    let entryDate = today;
    const rawEntryDate = input.entryDate ?? null;
    if (rawEntryDate !== null && rawEntryDate.trim() !== '') {
      const candidate = rawEntryDate.trim();
      if (!DATE_PATTERN.test(candidate) || !isRealCalendarDate(candidate)) {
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
      if (candidate < row.voucher_date) {
        throw new AccountingError('INVALID_DATE', 422, 'entryDate cannot be before the voucher date', {
          field: 'entryDate',
          entryDate: candidate,
          voucherDate: row.voucher_date,
        });
      }
      entryDate = candidate;
    }

    if (row.method === 'cash' || row.method === 'shamcash') {
      const shiftId = row.shift_id === null ? null : Number(row.shift_id);
      const shift =
        shiftId === null
          ? null
          : await db
              .prepare('SELECT id, status FROM shifts WHERE id = ?')
              .bind(shiftId)
              .first<{ id: number; status: string }>();
      if (!shift || shift.status !== 'open') {
        throw new AccountingError('SHIFT_CLOSED', 409, 'Voucher shift is closed and cannot be reversed', {
          voucherId: id,
          shiftId,
        });
      }
    }

    const entry = await db
      .prepare(
        `SELECT e.id FROM journal_entries e
          WHERE e.source_type = ? AND e.source_id = ?
            AND e.reverses_entry_id IS NULL
          ORDER BY e.id ASC LIMIT 1`,
      )
      .bind(SOURCE_TYPES[row.kind === 'payment' ? 'payment' : 'receipt'], id)
      .first<{ id: number }>();
    if (!entry) {
      throw new AccountingError('ENTRY_NOT_FOUND', 422, 'Linked journal entry not found', {
        voucherId: id,
      });
    }

    const createdBy = normalizeText(opts.createdBy ?? null);
    const note = normalizeText(input.note ?? null);
    const reversalId: number | null = await reverseEntry(db, Number(entry.id), {
      date: entryDate,
      reason: note ?? undefined,
      createdBy,
    });
    if (reversalId === null || reversalId === undefined) {
      throw new AccountingError('ENTRY_NOT_REVERSIBLE', 422, 'Linked journal entry cannot be reversed', {
        voucherId: id,
        entryId: Number(entry.id),
      });
    }

    const reversedAt = utcTimestamp(new Date());
    const update = await db
      .prepare(
        `UPDATE vouchers
            SET status = 'reversed', reversal_entry_id = ?, reversed_by = ?, reversed_at = ?
          WHERE id = ? AND status = 'active'`,
      )
      .bind(reversalId, createdBy, reversedAt, id)
      .run();
    if (Number(update.meta.changes) !== 1) {
      throw new AccountingError('VOUCHER_NOT_ACTIVE', 409, 'Voucher is not active and cannot be reversed', {
        voucherId: id,
      });
    }

    if (row.party_type === 'customer' && row.party_id !== null) {
      const amount = Number(row.amount_usd_cents) || 0;
      const delta = row.kind === 'receipt' ? amount : -amount;
      await db
        .prepare(
          `UPDATE customers
              SET credit_balance_usd_cents = credit_balance_usd_cents + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(delta, Number(row.party_id))
        .run();
    }

    const updated = await fetchVoucherRow(db, id);
    if (!updated) {
      throw new AccountingError('INTERNAL_ERROR', 500, 'Failed to load reversed voucher');
    }
    return toVoucherDto(updated);
  });
}

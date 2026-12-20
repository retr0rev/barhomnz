/**
 * Accounting — Cash-flow forecast API (v5.0 advanced accounting suite).
 *
 * Route (wired in server/routes.mjs):
 * - `GET /api/accounting/cash-forecast?days=30|60|90` (default 30)
 *   → {@link CashForecastResult}.
 *
 * Forecast as of today in the store timezone:
 * - opening cash = active journal lines up to today on the cash, ShamCash,
 *   bank, wallet and safe system accounts (net debit − credit);
 * - expected inflows = outstanding customer aging documents due within the
 *   horizon (overdue documents mapped to `asOf`) plus pending/deposited
 *   incoming cheques due within the horizon;
 * - expected outflows = outstanding supplier aging documents due within the
 *   horizon plus pending/deposited outgoing cheques due within the horizon.
 *
 * Credit balances / advances are ignored (aging documents only). 30-day
 * buckets cover `asOf..asOf+29`, `+30..+59`, `+60..+89` for 30/60/90 days
 * (overdue/today land in the first bucket; dates at the far edge clamp to the
 * last bucket). All amounts are integer USD cents.
 */
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import {
  addDaysUtc,
  computeAging,
  diffDaysUtc,
  isCalendarDateString,
} from '../accounting/aging';

export interface AccountingCashForecastEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingCashForecastContext {
  request: Request;
  env: AccountingCashForecastEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export type CashForecastDays = 30 | 60 | 90;
export type CashForecastItemKind = 'invoice' | 'cheque';

export interface CashForecastBucketDto {
  index: number;
  from: string;
  to: string;
  inflowsUsdCents: number;
  outflowsUsdCents: number;
  netUsdCents: number;
  closingUsdCents: number;
}

export interface CashForecastItemDto {
  /** Effective date: overdue items are mapped to `asOf`. */
  date: string;
  partyName: string | null;
  ref: string | null;
  description: string | null;
  amountUsdCents: number;
  kind: CashForecastItemKind;
}

export interface CashForecastResult {
  asOf: string;
  days: CashForecastDays;
  openingCashUsdCents: number;
  expectedInflowsUsdCents: number;
  expectedOutflowsUsdCents: number;
  netUsdCents: number;
  projectedClosingUsdCents: number;
  buckets: CashForecastBucketDto[];
  inflows: CashForecastItemDto[];
  outflows: CashForecastItemDto[];
}

const CASH_SYSTEM_KEYS = ['cash', 'shamcash', 'bank', 'wallet', 'safe'] as const;
const ALLOWED_DAYS = new Set<number>([30, 60, 90]);

function safeAdd(a: number, b: number): number {
  const total = a + b;
  if (!Number.isSafeInteger(total)) {
    throw new Error('Cash forecast totals exceed the safe integer range');
  }
  return total;
}

function trimmedOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function openingCashUsdCents(db: DatabaseHandle, asOf: string): Promise<number> {
  try {
    const placeholders = CASH_SYSTEM_KEYS.map(() => '?').join(', ');
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS total
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE e.voided_by_entry_id IS NULL
            AND e.reverses_entry_id IS NULL
            AND e.entry_date <= ?
            AND a.system_key IN (${placeholders})`,
      )
      .bind(asOf, ...CASH_SYSTEM_KEYS)
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return 0;
    throw error;
  }
}

interface ChequeForecastRow {
  cheque_no: string;
  direction: string;
  party_name: string;
  amount_usd_cents: number;
  due_date: string;
  reference: string | null;
  notes: string | null;
}

async function loadPendingCheques(
  db: DatabaseHandle,
  direction: 'incoming' | 'outgoing',
  horizonEnd: string,
): Promise<ChequeForecastRow[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT cheque_no, direction, party_name, amount_usd_cents, due_date,
                reference, notes
           FROM cheques
          WHERE direction = ?
            AND status IN ('pending', 'deposited')
            AND due_date <= ?
          ORDER BY due_date ASC, id ASC`,
      )
      .bind(direction, horizonEnd)
      .all<ChequeForecastRow>();
    return results;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
}

/** `GET /api/accounting/cash-forecast?days=30|60|90` */
export async function onRequestGet(
  context: AccountingCashForecastContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const daysRaw = url.searchParams.get('days');
  let days: CashForecastDays = 30;
  if (daysRaw !== null && daysRaw.trim() !== '') {
    const value = daysRaw.trim();
    if (!/^\d+$/.test(value)) {
      return fail('VALIDATION_ERROR', 422, 'Validation failed', {
        field: 'days',
        reason: 'must be 30, 60 or 90',
      });
    }
    const parsed = Number(value);
    if (!ALLOWED_DAYS.has(parsed)) {
      return fail('VALIDATION_ERROR', 422, 'Validation failed', {
        field: 'days',
        reason: 'must be 30, 60 or 90',
      });
    }
    days = parsed as CashForecastDays;
  }

  const asOf = businessDateInTz(new Date(), await storeTimezone(db));
  const horizonEnd = addDaysUtc(asOf, days);

  const opening = await openingCashUsdCents(db, asOf);
  const [customerAging, supplierAging, incomingCheques, outgoingCheques] =
    await Promise.all([
      computeAging(db, { partyType: 'customer', asOf }),
      computeAging(db, { partyType: 'supplier', asOf }),
      loadPendingCheques(db, 'incoming', horizonEnd),
      loadPendingCheques(db, 'outgoing', horizonEnd),
    ]);

  const effectiveDate = (dueDate: string): string => (dueDate < asOf ? asOf : dueDate);

  const inflows: CashForecastItemDto[] = [];
  for (const party of customerAging.parties) {
    for (const document of party.documents) {
      if (document.dueDate > horizonEnd) continue;
      inflows.push({
        date: effectiveDate(document.dueDate),
        partyName: party.partyName,
        ref: document.ref,
        description: document.description,
        amountUsdCents: document.outstandingUsdCents,
        kind: 'invoice',
      });
    }
  }
  for (const cheque of incomingCheques) {
    const amount = Number(cheque.amount_usd_cents) || 0;
    const dueDate = (cheque.due_date ?? '').trim().slice(0, 10);
    if (amount <= 0 || !isCalendarDateString(dueDate)) continue;
    inflows.push({
      date: effectiveDate(dueDate),
      partyName: trimmedOrNull(cheque.party_name),
      ref: trimmedOrNull(cheque.cheque_no),
      description: trimmedOrNull(cheque.reference) ?? trimmedOrNull(cheque.notes),
      amountUsdCents: amount,
      kind: 'cheque',
    });
  }

  const outflows: CashForecastItemDto[] = [];
  for (const party of supplierAging.parties) {
    for (const document of party.documents) {
      if (document.dueDate > horizonEnd) continue;
      outflows.push({
        date: effectiveDate(document.dueDate),
        partyName: party.partyName,
        ref: document.ref,
        description: document.description,
        amountUsdCents: document.outstandingUsdCents,
        kind: 'invoice',
      });
    }
  }
  for (const cheque of outgoingCheques) {
    const amount = Number(cheque.amount_usd_cents) || 0;
    const dueDate = (cheque.due_date ?? '').trim().slice(0, 10);
    if (amount <= 0 || !isCalendarDateString(dueDate)) continue;
    outflows.push({
      date: effectiveDate(dueDate),
      partyName: trimmedOrNull(cheque.party_name),
      ref: trimmedOrNull(cheque.cheque_no),
      description: trimmedOrNull(cheque.reference) ?? trimmedOrNull(cheque.notes),
      amountUsdCents: amount,
      kind: 'cheque',
    });
  }

  const compareItems = (a: CashForecastItemDto, b: CashForecastItemDto): number => {
    const byDate = a.date.localeCompare(b.date);
    if (byDate !== 0) return byDate;
    const byParty = (a.partyName ?? '').localeCompare(b.partyName ?? '');
    if (byParty !== 0) return byParty;
    const byRef = (a.ref ?? '').localeCompare(b.ref ?? '');
    if (byRef !== 0) return byRef;
    return b.amountUsdCents - a.amountUsdCents;
  };
  inflows.sort(compareItems);
  outflows.sort(compareItems);

  const bucketCount = Math.ceil(days / 30);
  const buckets: CashForecastBucketDto[] = Array.from({ length: bucketCount }, (_, index) => ({
    index,
    from: addDaysUtc(asOf, index * 30),
    to: addDaysUtc(asOf, index * 30 + 29),
    inflowsUsdCents: 0,
    outflowsUsdCents: 0,
    netUsdCents: 0,
    closingUsdCents: 0,
  }));

  const bucketIndexFor = (date: string): number => {
    const deltaDays = Math.max(0, diffDaysUtc(asOf, date));
    return Math.min(bucketCount - 1, Math.floor(deltaDays / 30));
  };

  for (const item of inflows) {
    const bucket = buckets[bucketIndexFor(item.date)];
    bucket.inflowsUsdCents = safeAdd(bucket.inflowsUsdCents, item.amountUsdCents);
  }
  for (const item of outflows) {
    const bucket = buckets[bucketIndexFor(item.date)];
    bucket.outflowsUsdCents = safeAdd(bucket.outflowsUsdCents, item.amountUsdCents);
  }

  let runningClosing = opening;
  for (const bucket of buckets) {
    bucket.netUsdCents = bucket.inflowsUsdCents - bucket.outflowsUsdCents;
    runningClosing = safeAdd(runningClosing, bucket.netUsdCents);
    bucket.closingUsdCents = runningClosing;
  }

  const expectedInflows = inflows.reduce((sum, item) => safeAdd(sum, item.amountUsdCents), 0);
  const expectedOutflows = outflows.reduce((sum, item) => safeAdd(sum, item.amountUsdCents), 0);
  const net = expectedInflows - expectedOutflows;
  const projectedClosing = safeAdd(opening, net);

  const result: CashForecastResult = {
    asOf,
    days,
    openingCashUsdCents: opening,
    expectedInflowsUsdCents: expectedInflows,
    expectedOutflowsUsdCents: expectedOutflows,
    netUsdCents: net,
    projectedClosingUsdCents: projectedClosing,
    buckets,
    inflows,
    outflows,
  };
  return json(result);
}

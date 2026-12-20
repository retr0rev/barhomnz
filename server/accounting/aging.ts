/**
 * AR/AP aging engine (v5.0 advanced accounting suite).
 *
 * Reads active journal lines (`voided_by_entry_id IS NULL AND
 * reverses_entry_id IS NULL`) on the AR (`customer`) or AP (`supplier`)
 * system account up to `asOf`, grouped by party identity (`party_id` when
 * present, otherwise the normalized trimmed `party_name`), and allocates
 * settlements FIFO against charges in chronological order (entry_date,
 * entry id, line id). Each open charge is aged by its due date
 * (`entry_date + party payment_term_days`) into buckets current / 1–30 /
 * 31–60 / 61–90 / 90+.
 *
 * Unallocated credits (advances / overpayments) are not documents: they
 * surface as the signed `differenceUsdCents = ledgerTotalUsdCents −
 * Σ outstanding` (negative = customer/supplier credit balance).
 *
 * All money is integer USD cents, dates are UTC calendar dates
 * (`YYYY-MM-DD`), and sums are guarded as safe integers.
 */
export type AgingPartyType = 'customer' | 'supplier';

export type AgingBucketKey = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90plus';

export const AGING_BUCKET_KEYS: readonly AgingBucketKey[] = [
  'current',
  'd1_30',
  'd31_60',
  'd61_90',
  'd90plus',
] as const;

export interface AgingBuckets {
  current: number;
  d1_30: number;
  d31_60: number;
  d61_90: number;
  d90plus: number;
}

export interface AgingDocument {
  entryId: number;
  entryNo: string;
  /** Charge entry date (`YYYY-MM-DD`). */
  date: string;
  /** `date + party payment term days` (`YYYY-MM-DD`). */
  dueDate: string;
  ref: string | null;
  description: string | null;
  sourceType: string | null;
  originalUsdCents: number;
  outstandingUsdCents: number;
  /** Positive = overdue, zero/negative = not yet due. */
  daysOverdue: number;
  bucket: AgingBucketKey;
}

export interface AgingParty {
  partyId: number | null;
  partyName: string | null;
  phone: string | null;
  paymentTermDays: number;
  creditLimitUsdCents: number | null;
  totalUsdCents: number;
  buckets: AgingBuckets;
  documents: AgingDocument[];
}

export interface AgingTotals extends AgingBuckets {
  totalUsdCents: number;
}

export interface AgingResult {
  partyType: AgingPartyType;
  asOf: string;
  parties: AgingParty[];
  totals: AgingTotals;
  /** AR net (debit − credit) or AP net (credit − debit) as of `asOf`. */
  ledgerTotalUsdCents: number;
  /** `ledgerTotalUsdCents − totals.totalUsdCents`; negative = advances. */
  differenceUsdCents: number;
  /** Magnitude of a credit/advance balance (`max(0, −difference)`). */
  creditBalanceUsdCents: number;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const DAY_MS = 86_400_000;

/** True for a real calendar date formatted exactly `YYYY-MM-DD`. */
export function isCalendarDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** UTC midnight milliseconds for a `YYYY-MM-DD` calendar date. */
export function dateStringToUtcMs(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

/** Add whole days to a `YYYY-MM-DD` date using UTC calendar math. */
export function addDaysUtc(date: string, days: number): string {
  return new Date(dateStringToUtcMs(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (`floor((to − from) / day)`). */
export function diffDaysUtc(from: string, to: string): number {
  return Math.floor((dateStringToUtcMs(to) - dateStringToUtcMs(from)) / DAY_MS);
}

/** Aging bucket for a number of days past due. */
export function bucketForDaysOverdue(daysOverdue: number): AgingBucketKey {
  if (daysOverdue <= 0) return 'current';
  if (daysOverdue <= 30) return 'd1_30';
  if (daysOverdue <= 60) return 'd31_60';
  if (daysOverdue <= 90) return 'd61_90';
  return 'd90plus';
}

function safeAdd(a: number, b: number): number {
  const total = a + b;
  if (!Number.isSafeInteger(total)) {
    throw new Error('Aging totals exceed the safe integer range');
  }
  return total;
}

function trimmedOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nameKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

interface AgingLineRow {
  line_id: number;
  entry_id: number;
  entry_no: string;
  entry_date: string;
  description: string | null;
  source_type: string | null;
  source_ref: string | null;
  debit_usd_cents: number;
  credit_usd_cents: number;
  memo: string | null;
  party_id: number | null;
  party_name: string | null;
}

interface PartyDirectoryRow {
  id: number;
  name: string;
  phone: string | null;
  payment_term_days: number;
  credit_limit_usd_cents: number | null;
}

interface PartyDirectory {
  byId: Map<number, PartyDirectoryRow>;
  byName: Map<string, PartyDirectoryRow>;
}

async function loadPartyDirectory(
  db: DatabaseHandle,
  partyType: AgingPartyType,
): Promise<PartyDirectory> {
  const sql =
    partyType === 'customer'
      ? `SELECT id, name, phone, payment_term_days, credit_limit_usd_cents
           FROM customers`
      : `SELECT id, name, phone, payment_term_days, NULL AS credit_limit_usd_cents
           FROM suppliers`;
  const { results } = await db.prepare(sql).bind().all<PartyDirectoryRow>();
  const byId = new Map<number, PartyDirectoryRow>();
  const byName = new Map<string, PartyDirectoryRow>();
  const ordered = [...results].sort((a, b) => Number(a.id) - Number(b.id));
  for (const row of ordered) {
    const id = Number(row.id);
    const entry: PartyDirectoryRow = {
      id,
      name: row.name,
      phone: row.phone,
      payment_term_days: Number(row.payment_term_days ?? 0),
      credit_limit_usd_cents:
        row.credit_limit_usd_cents === null || row.credit_limit_usd_cents === undefined
          ? null
          : Number(row.credit_limit_usd_cents),
    };
    byId.set(id, entry);
    const key = nameKey(row.name);
    if (key.length > 0 && !byName.has(key)) byName.set(key, entry);
  }
  return { byId, byName };
}

async function loadAgingLines(
  db: DatabaseHandle,
  partyType: AgingPartyType,
  asOf: string,
): Promise<AgingLineRow[]> {
  const systemKey = partyType === 'customer' ? 'ar' : 'ap';
  const { results } = await db
    .prepare(
      `SELECT l.id AS line_id,
              l.entry_id AS entry_id,
              e.entry_no AS entry_no,
              e.entry_date AS entry_date,
              e.description AS description,
              e.source_type AS source_type,
              e.source_ref AS source_ref,
              l.debit_usd_cents AS debit_usd_cents,
              l.credit_usd_cents AS credit_usd_cents,
              l.memo AS memo,
              l.party_id AS party_id,
              l.party_name AS party_name
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE a.system_key = ?
          AND e.voided_by_entry_id IS NULL
          AND e.reverses_entry_id IS NULL
          AND e.entry_date <= ?
        ORDER BY e.entry_date ASC, e.id ASC, l.id ASC`,
    )
    .bind(systemKey, asOf)
    .all<AgingLineRow>();
  return results;
}

interface PartyGroup {
  partyId: number | null;
  directory: PartyDirectoryRow | null;
  fallbackName: string | null;
  lines: AgingLineRow[];
}

/**
 * Compute AR (customer) or AP (supplier) aging as of a calendar date.
 */
export async function computeAging(
  db: DatabaseHandle,
  opts: { partyType: AgingPartyType; asOf: string },
): Promise<AgingResult> {
  const { partyType, asOf } = opts;
  if (!isCalendarDateString(asOf)) {
    throw new Error('computeAging requires a valid asOf YYYY-MM-DD date');
  }
  const directory = await loadPartyDirectory(db, partyType);
  const lines = await loadAgingLines(db, partyType, asOf);

  let ledgerTotal = 0;
  const groups = new Map<string, PartyGroup>();

  for (const line of lines) {
    const debit = Number(line.debit_usd_cents) || 0;
    const credit = Number(line.credit_usd_cents) || 0;
    const charge = partyType === 'customer' ? debit : credit;
    const settlement = partyType === 'customer' ? credit : debit;
    ledgerTotal = safeAdd(ledgerTotal, charge - settlement);

    const partyId =
      line.party_id === null || line.party_id === undefined ? null : Number(line.party_id);
    const lineName = trimmedOrNull(line.party_name);
    let key: string;
    let resolvedDir: PartyDirectoryRow | null = null;
    if (partyId !== null) {
      key = `id:${partyId}`;
      resolvedDir = directory.byId.get(partyId) ?? null;
    } else if (lineName !== null) {
      const matched = directory.byName.get(nameKey(lineName)) ?? null;
      if (matched) {
        key = `id:${matched.id}`;
        resolvedDir = matched;
      } else {
        key = `name:${nameKey(lineName)}`;
      }
    } else {
      key = '__unknown__';
    }

    let group = groups.get(key);
    if (!group) {
      group = {
        partyId: resolvedDir ? resolvedDir.id : partyId,
        directory: resolvedDir,
        fallbackName: lineName,
        lines: [],
      };
      groups.set(key, group);
    } else {
      if (group.directory === null && resolvedDir !== null) {
        group.directory = resolvedDir;
        group.partyId = resolvedDir.id;
      }
      if (group.fallbackName === null && lineName !== null) {
        group.fallbackName = lineName;
      }
    }
    group.lines.push(line);
  }

  const parties: AgingParty[] = [];
  const totals: AgingTotals = {
    current: 0,
    d1_30: 0,
    d31_60: 0,
    d61_90: 0,
    d90plus: 0,
    totalUsdCents: 0,
  };
  const asOfMs = dateStringToUtcMs(asOf);

  for (const group of groups.values()) {
    const dir = group.directory;
    const rawTerm = dir ? Number(dir.payment_term_days ?? 0) : 0;
    const paymentTermDays =
      Number.isSafeInteger(rawTerm) && rawTerm >= 0 ? Math.min(rawTerm, 365) : 0;
    const limitRaw = dir?.credit_limit_usd_cents;
    const creditLimitUsdCents =
      limitRaw === null || limitRaw === undefined ? null : Number(limitRaw);
    const partyName = trimmedOrNull(dir?.name) ?? group.fallbackName;
    const phone = trimmedOrNull(dir?.phone);

    const buckets: AgingBuckets = {
      current: 0,
      d1_30: 0,
      d31_60: 0,
      d61_90: 0,
      d90plus: 0,
    };

    interface OpenDocument {
      line: AgingLineRow;
      originalUsdCents: number;
      remainingUsdCents: number;
    }
    const openDocuments: OpenDocument[] = [];
    let creditPool = 0;

    for (const line of group.lines) {
      const debit = Number(line.debit_usd_cents) || 0;
      const credit = Number(line.credit_usd_cents) || 0;
      const charge = partyType === 'customer' ? debit : credit;
      const settlement = partyType === 'customer' ? credit : debit;

      if (charge > 0) {
        let remaining = charge;
        if (creditPool > 0) {
          const applied = Math.min(creditPool, remaining);
          creditPool -= applied;
          remaining -= applied;
        }
        if (remaining > 0) {
          openDocuments.push({
            line,
            originalUsdCents: charge,
            remainingUsdCents: remaining,
          });
        }
      }

      if (settlement > 0) {
        let amount = settlement;
        for (const document of openDocuments) {
          if (amount <= 0) break;
          if (document.remainingUsdCents <= 0) continue;
          const applied = Math.min(document.remainingUsdCents, amount);
          document.remainingUsdCents -= applied;
          amount -= applied;
        }
        if (amount > 0) creditPool = safeAdd(creditPool, amount);
      }
    }

    const documents: AgingDocument[] = [];
    let partyTotal = 0;
    for (const open of openDocuments) {
      if (open.remainingUsdCents <= 0) continue;
      const line = open.line;
      const dueDate = addDaysUtc(line.entry_date, paymentTermDays);
      const daysOverdue = Math.floor(
        (asOfMs - dateStringToUtcMs(dueDate)) / DAY_MS,
      );
      const bucket = bucketForDaysOverdue(daysOverdue);
      const ref =
        trimmedOrNull(line.source_ref) ??
        trimmedOrNull(line.entry_no) ??
        trimmedOrNull(line.source_type);
      const description = trimmedOrNull(line.description) ?? trimmedOrNull(line.memo);
      documents.push({
        entryId: Number(line.entry_id),
        entryNo: line.entry_no,
        date: line.entry_date,
        dueDate,
        ref,
        description,
        sourceType: trimmedOrNull(line.source_type),
        originalUsdCents: open.originalUsdCents,
        outstandingUsdCents: open.remainingUsdCents,
        daysOverdue,
        bucket,
      });
      buckets[bucket] = safeAdd(buckets[bucket], open.remainingUsdCents);
      partyTotal = safeAdd(partyTotal, open.remainingUsdCents);
    }

    if (partyTotal <= 0) continue;
    parties.push({
      partyId: group.partyId,
      partyName,
      phone,
      paymentTermDays,
      creditLimitUsdCents,
      totalUsdCents: partyTotal,
      buckets,
      documents,
    });

    totals.current = safeAdd(totals.current, buckets.current);
    totals.d1_30 = safeAdd(totals.d1_30, buckets.d1_30);
    totals.d31_60 = safeAdd(totals.d31_60, buckets.d31_60);
    totals.d61_90 = safeAdd(totals.d61_90, buckets.d61_90);
    totals.d90plus = safeAdd(totals.d90plus, buckets.d90plus);
    totals.totalUsdCents = safeAdd(totals.totalUsdCents, partyTotal);
  }

  parties.sort((a, b) => {
    if (b.totalUsdCents !== a.totalUsdCents) return b.totalUsdCents - a.totalUsdCents;
    const byName = (a.partyName ?? '').localeCompare(b.partyName ?? '');
    if (byName !== 0) return byName;
    return (a.partyId ?? 0) - (b.partyId ?? 0);
  });

  const differenceUsdCents = ledgerTotal - totals.totalUsdCents;
  return {
    partyType,
    asOf,
    parties,
    totals,
    ledgerTotalUsdCents: ledgerTotal,
    differenceUsdCents,
    creditBalanceUsdCents: differenceUsdCents < 0 ? -differenceUsdCents : 0,
  };
}

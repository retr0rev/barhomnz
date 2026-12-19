/**
 * Accounting — Reports API (v4, CONTRACT Part B "Reports").
 *
 * Routes (wired in server/routes.mjs):
 * - `GET  /api/accounting/summary?asOf=`                 → AccountingSummaryDto
 * - `POST /api/accounting/sync`                          → { ok, posted, skipped, entriesCount }
 * - `GET  /api/accounting/reports/trial-balance?from=&to=`
 * - `GET  /api/accounting/reports/ledger?accountId=&from=&to=&partyName=`
 * - `GET  /api/accounting/reports/income-statement?from=&to=`
 * - `GET  /api/accounting/reports/balance-sheet?asOf=`
 * - `GET  /api/accounting/reports/cash-flow?from=&to=`
 * - `GET  /api/accounting/reports/parties?type=all|customer|supplier`
 * - `GET  /api/accounting/reports/statement?partyType=customer|supplier&partyId=&from=&to=`
 *
 * Every GET report calls `syncAccounting(db)` first. All report queries sum
 * only active entries — `voided_by_entry_id IS NULL` AND
 * `reverses_entry_id IS NULL`.
 *
 * Contract note: the literal condition `voided_by_entry_id IS NULL` alone
 * excludes the reversed original but KEEPS its reversal entry (whose lines
 * are the swapped negation), which would report the negation of the voided
 * entry instead of zero. Excluding reversal entries as well makes a
 * reversed entry net to zero (equivalent to including original + reversal
 * in classic accounting) while the journal list/detail still shows both
 * rows for the audit trail.
 */
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { syncAccounting } from '../accounting/posting';
import {
  JOURNAL_ENTRY_COLUMNS,
  loadEntryDtos,
  type JournalEntryDto,
  type JournalEntryRow,
} from './accountingJournal';

export interface AccountingReportsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingReportsContext {
  request: Request;
  env: AccountingReportsEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CASH_KEYS = ['cash', 'shamcash', 'bank', 'wallet', 'safe'] as const;
const CASH_KEY_SET: ReadonlySet<string> = new Set(CASH_KEYS);

/* ------------------------------------------------------------------ */
/* Shared date + validation helpers                                   */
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

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

async function todayStoreDate(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

function parseDateQueryParam(
  raw: string | null,
  field: string,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!DATE_PATTERN.test(trimmed) || !isCalendarDate(trimmed)) {
    return {
      ok: false,
      response: validationError(field, `${field} must be a YYYY-MM-DD calendar date`),
    };
  }
  return { ok: true, value: trimmed };
}

interface ResolvedRange {
  from: string;
  to: string;
  today: string;
}

async function resolveRange(
  db: DatabaseHandle,
  url: URL,
): Promise<{ ok: true; range: ResolvedRange } | { ok: false; response: Response }> {
  const today = await todayStoreDate(db);
  const fromParsed = parseDateQueryParam(url.searchParams.get('from'), 'from');
  if (!fromParsed.ok) return fromParsed;
  const toParsed = parseDateQueryParam(url.searchParams.get('to'), 'to');
  if (!toParsed.ok) return toParsed;
  const from = fromParsed.value ?? `${today.slice(0, 7)}-01`;
  const to = toParsed.value ?? today;
  if (from > to) {
    return { ok: false, response: validationError('from', 'from must not be after to') };
  }
  return { ok: true, range: { from, to, today } };
}

async function resolveAsOf(
  db: DatabaseHandle,
  url: URL,
): Promise<{ ok: true; asOf: string; today: string } | { ok: false; response: Response }> {
  const today = await todayStoreDate(db);
  const parsed = parseDateQueryParam(url.searchParams.get('asOf'), 'asOf');
  if (!parsed.ok) return parsed;
  return { ok: true, asOf: parsed.value ?? today, today };
}

function parsePositiveIntParam(
  raw: string | null,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
  return { ok: true, value: parsed };
}

/* ------------------------------------------------------------------ */
/* Shared row shapes                                                  */
/* ------------------------------------------------------------------ */

interface AccountBalanceRow {
  account_id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  system_key: string | null;
  debit: number;
  credit: number;
}

interface ReportLineRow {
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  amountUsdCents: number;
}

function compareCode(a: { code: string }, b: { code: string }): number {
  const left = a.code.toLowerCase();
  const right = b.code.toLowerCase();
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/* ------------------------------------------------------------------ */
/* Summary                                                            */
/* ------------------------------------------------------------------ */

interface SystemAccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  system_key: string;
}

async function fetchActivePeriodBalances(
  db: DatabaseHandle,
  asOf: string,
): Promise<AccountBalanceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id AS account_id, a.code, a.name_ar, a.name_en, a.type,
              a.system_key,
              COALESCE(SUM(l.debit_usd_cents), 0) AS debit,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL AND e.entry_date <= ?
        GROUP BY a.id
        ORDER BY a.code COLLATE NOCASE ASC, a.id ASC`,
    )
    .bind(asOf)
    .all<AccountBalanceRow>();
  return results;
}

export async function onRequestSummary(
  context: AccountingReportsContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  await syncAccounting(db);

  const asOfResult = await resolveAsOf(db, url);
  if (!asOfResult.ok) return asOfResult.response;
  const { asOf, today } = asOfResult;

  const balances = await fetchActivePeriodBalances(db, asOf);
  const signedByAccount = new Map<number, number>();

  let totalDebit = 0;
  let totalCredit = 0;
  let assets = 0;
  let liabilities = 0;
  let equityAccounts = 0;
  let revenue = 0;
  let expenses = 0;
  let cashAndBank = 0;
  let receivables = 0;
  let payables = 0;
  let inventory = 0;

  for (const row of balances) {
    const debit = Number(row.debit ?? 0);
    const credit = Number(row.credit ?? 0);
    const signed = debit - credit;
    signedByAccount.set(row.account_id, signed);
    totalDebit += debit;
    totalCredit += credit;

    switch (row.type) {
      case 'asset':
        assets += signed;
        break;
      case 'liability':
        liabilities += -signed;
        break;
      case 'equity':
        equityAccounts += -signed;
        break;
      case 'revenue':
        revenue += -signed;
        break;
      case 'expense':
        expenses += signed;
        break;
      default:
        break;
    }

    const key = row.system_key;
    if (key !== null) {
      if (CASH_KEY_SET.has(key)) cashAndBank += signed;
      if (key === 'ar') receivables += signed;
      if (key === 'ap') payables += -signed;
      if (key === 'inventory') inventory += signed;
    }
  }

  const netIncome = revenue - expenses;
  const currentEarnings = netIncome;
  const totalEquity = equityAccounts + currentEarnings;
  const balanceCheck = assets - (liabilities + totalEquity);

  // Current calendar month of the store's today (documented in CONTRACT).
  const monthFrom = `${today.slice(0, 7)}-01`;
  const monthTo = today;
  const { results: monthRows } = await db
    .prepare(
      `SELECT a.type AS type,
              COALESCE(SUM(l.debit_usd_cents), 0) AS debit,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND e.entry_date >= ? AND e.entry_date <= ?
        GROUP BY a.type`,
    )
    .bind(monthFrom, monthTo)
    .all<{ type: string; debit: number; credit: number }>();

  let monthRevenue = 0;
  let monthExpenses = 0;
  for (const row of monthRows) {
    const debit = Number(row.debit ?? 0);
    const credit = Number(row.credit ?? 0);
    if (row.type === 'revenue') monthRevenue += credit - debit;
    else if (row.type === 'expense') monthExpenses += debit - credit;
  }
  const monthNetIncome = monthRevenue - monthExpenses;

  const { results: systemAccounts } = await db
    .prepare(
      `SELECT id, code, name_ar, name_en, system_key
         FROM accounts
        WHERE system_key IS NOT NULL
        ORDER BY code COLLATE NOCASE ASC, id ASC`,
    )
    .bind()
    .all<SystemAccountRow>();
  const systemBalances = systemAccounts.map((account) => ({
    systemKey: account.system_key,
    accountId: account.id,
    code: account.code,
    nameAr: account.name_ar,
    nameEn: account.name_en,
    balanceUsdCents: signedByAccount.get(account.id) ?? 0,
  }));

  const entriesCountRow = await db
    .prepare(
      `SELECT COUNT(*) AS count FROM journal_entries
        WHERE voided_by_entry_id IS NULL AND reverses_entry_id IS NULL AND entry_date <= ?`,
    )
    .bind(asOf)
    .first<{ count: number }>();
  const accountsCountRow = await db
    .prepare('SELECT COUNT(*) AS count FROM accounts')
    .bind()
    .first<{ count: number }>();
  const activeAccountsCountRow = await db
    .prepare('SELECT COUNT(*) AS count FROM accounts WHERE active = 1')
    .bind()
    .first<{ count: number }>();

  const { results: recentRows } = await db
    .prepare(
      `SELECT ${JOURNAL_ENTRY_COLUMNS}
         FROM journal_entries e
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL AND e.entry_date <= ?
        ORDER BY e.entry_date DESC, e.id DESC
        LIMIT 5`,
    )
    .bind(asOf)
    .all<JournalEntryRow>();
  const recentEntries: JournalEntryDto[] = await loadEntryDtos(db, recentRows);

  return json({
    asOf,
    currency: 'USD',
    trialBalance: {
      totalDebitUsdCents: totalDebit,
      totalCreditUsdCents: totalCredit,
      balanced: totalDebit === totalCredit,
    },
    assetsUsdCents: assets,
    liabilitiesUsdCents: liabilities,
    equityAccountsUsdCents: equityAccounts,
    currentEarningsUsdCents: currentEarnings,
    totalEquityUsdCents: totalEquity,
    balanceCheckUsdCents: balanceCheck,
    revenueUsdCents: revenue,
    expensesUsdCents: expenses,
    netIncomeUsdCents: netIncome,
    month: {
      from: monthFrom,
      to: monthTo,
      revenueUsdCents: monthRevenue,
      expensesUsdCents: monthExpenses,
      netIncomeUsdCents: monthNetIncome,
    },
    cashAndBankUsdCents: cashAndBank,
    receivablesUsdCents: receivables,
    payablesUsdCents: payables,
    inventoryUsdCents: inventory,
    entriesCount: Number(entriesCountRow?.count ?? 0),
    accountsCount: Number(accountsCountRow?.count ?? 0),
    activeAccountsCount: Number(activeAccountsCountRow?.count ?? 0),
    recentEntries,
    systemBalances,
  });
}

/* ------------------------------------------------------------------ */
/* POST /api/accounting/sync                                          */
/* ------------------------------------------------------------------ */

export async function onRequestSync(
  context: AccountingReportsContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  let result: { posted: number; skipped: number };
  try {
    result = await syncAccounting(db);
  } catch (err) {
    console.error('accounting sync failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to sync accounting');
  }

  const countRow = await db
    .prepare('SELECT COUNT(*) AS count FROM journal_entries')
    .bind()
    .first<{ count: number }>();
  const entriesCount = Number(countRow?.count ?? 0);

  try {
    await writeAudit(db, context.data?.actor ?? {}, {
      action: 'accounting.sync',
      entityType: 'accounting',
      entityId: 'sync',
      summary: 'مزامنة القيود المحاسبية',
      metadata: {
        posted: result.posted,
        skipped: result.skipped,
        entriesCount,
      },
    });
  } catch (err) {
    console.error('accounting sync audit failed', err);
  }

  return json({
    ok: true,
    posted: result.posted,
    skipped: result.skipped,
    entriesCount,
  });
}

/* ------------------------------------------------------------------ */
/* Trial balance                                                      */
/* ------------------------------------------------------------------ */

interface TrialBalanceSqlRow {
  account_id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  opening_net: number;
  period_debit: number;
  period_credit: number;
}

async function handleTrialBalance(
  db: DatabaseHandle,
  url: URL,
): Promise<Response> {
  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;

  const { results } = await db
    .prepare(
      `SELECT a.id AS account_id, a.code, a.name_ar, a.name_en, a.type,
              COALESCE(g.opening_net, 0) AS opening_net,
              COALESCE(g.period_debit, 0) AS period_debit,
              COALESCE(g.period_credit, 0) AS period_credit
         FROM accounts a
         LEFT JOIN (
           SELECT l.account_id AS account_id,
                  COALESCE(SUM(CASE WHEN e.entry_date < ?
                                    THEN l.debit_usd_cents - l.credit_usd_cents
                                    ELSE 0 END), 0) AS opening_net,
                  COALESCE(SUM(CASE WHEN e.entry_date >= ? AND e.entry_date <= ?
                                    THEN l.debit_usd_cents ELSE 0 END), 0) AS period_debit,
                  COALESCE(SUM(CASE WHEN e.entry_date >= ? AND e.entry_date <= ?
                                    THEN l.credit_usd_cents ELSE 0 END), 0) AS period_credit
             FROM journal_lines l
             JOIN journal_entries e ON e.id = l.entry_id
            WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
            GROUP BY l.account_id
         ) g ON g.account_id = a.id
        ORDER BY a.code COLLATE NOCASE ASC, a.id ASC`,
    )
    .bind(from, from, to, from, to)
    .all<TrialBalanceSqlRow>();

  const rows = [];
  const totals = {
    openingDebitUsdCents: 0,
    openingCreditUsdCents: 0,
    periodDebitUsdCents: 0,
    periodCreditUsdCents: 0,
    closingDebitUsdCents: 0,
    closingCreditUsdCents: 0,
  };

  for (const row of results) {
    const openingNet = Number(row.opening_net ?? 0);
    const periodDebit = Number(row.period_debit ?? 0);
    const periodCredit = Number(row.period_credit ?? 0);
    const closingNet = openingNet + periodDebit - periodCredit;
    if (
      openingNet === 0 &&
      periodDebit === 0 &&
      periodCredit === 0 &&
      closingNet === 0
    ) {
      continue;
    }
    const openingDebit = Math.max(openingNet, 0);
    const openingCredit = Math.max(-openingNet, 0);
    const closingDebit = Math.max(closingNet, 0);
    const closingCredit = Math.max(-closingNet, 0);
    if (
      ![
        openingNet,
        periodDebit,
        periodCredit,
        closingNet,
        openingDebit,
        openingCredit,
        closingDebit,
        closingCredit,
      ].every((value) => Number.isSafeInteger(value))
    ) {
      return fail('INTERNAL_ERROR', 500, 'Trial balance amounts exceed the safe integer range', {
        accountId: row.account_id,
      });
    }
    rows.push({
      accountId: row.account_id,
      code: row.code,
      nameAr: row.name_ar,
      nameEn: row.name_en,
      type: row.type,
      openingDebitUsdCents: openingDebit,
      openingCreditUsdCents: openingCredit,
      periodDebitUsdCents: periodDebit,
      periodCreditUsdCents: periodCredit,
      closingDebitUsdCents: closingDebit,
      closingCreditUsdCents: closingCredit,
    });
    totals.openingDebitUsdCents += openingDebit;
    totals.openingCreditUsdCents += openingCredit;
    totals.periodDebitUsdCents += periodDebit;
    totals.periodCreditUsdCents += periodCredit;
    totals.closingDebitUsdCents += closingDebit;
    totals.closingCreditUsdCents += closingCredit;
  }

  const totalValues = [
    totals.openingDebitUsdCents,
    totals.openingCreditUsdCents,
    totals.periodDebitUsdCents,
    totals.periodCreditUsdCents,
    totals.closingDebitUsdCents,
    totals.closingCreditUsdCents,
  ];
  if (!totalValues.every((value) => Number.isSafeInteger(value))) {
    return fail('INTERNAL_ERROR', 500, 'Trial balance totals exceed the safe integer range');
  }

  const openingBalanced = totals.openingDebitUsdCents === totals.openingCreditUsdCents;
  const periodBalanced = totals.periodDebitUsdCents === totals.periodCreditUsdCents;
  const closingBalanced = totals.closingDebitUsdCents === totals.closingCreditUsdCents;

  return json({
    from,
    to,
    rows,
    totals,
    openingBalanced,
    periodBalanced,
    closingBalanced,
    balanced: openingBalanced && periodBalanced && closingBalanced,
  });
}

/* ------------------------------------------------------------------ */
/* Ledger                                                             */
/* ------------------------------------------------------------------ */

interface LedgerAccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  system_key: string | null;
}

interface LedgerLineRow {
  line_id: number;
  entry_id: number;
  entry_no: string;
  entry_date: string;
  description: string;
  source_type: string | null;
  source_ref: string | null;
  memo: string | null;
  party_name: string | null;
  debit_usd_cents: number;
  credit_usd_cents: number;
}

async function handleLedger(db: DatabaseHandle, url: URL): Promise<Response> {
  const accountIdParsed = parsePositiveIntParam(url.searchParams.get('accountId'));
  if (!accountIdParsed.ok) {
    return validationError('accountId', 'accountId must be a positive integer');
  }
  if (accountIdParsed.value === null) {
    return validationError('accountId', 'accountId is required');
  }
  const accountId = accountIdParsed.value;

  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;

  const partyNameRaw = (url.searchParams.get('partyName') ?? '').trim();
  const partyName = partyNameRaw.length > 0 ? partyNameRaw : null;

  const account = await db
    .prepare(
      `SELECT id, code, name_ar, name_en, type, system_key
         FROM accounts WHERE id = ?`,
    )
    .bind(accountId)
    .first<LedgerAccountRow>();
  if (!account) {
    return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found', { accountId });
  }

  const openingBinds: unknown[] = [accountId, from];
  let partyOpeningClause = '';
  if (partyName !== null) {
    partyOpeningClause = ' AND l.party_name = ?';
    openingBinds.push(partyName);
  }
  const openingRow = await db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS opening
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND e.entry_date < ?${partyOpeningClause}`,
    )
    .bind(...openingBinds)
    .first<{ opening: number }>();
  const opening = Number(openingRow?.opening ?? 0);

  const rowBinds: unknown[] = [accountId, from, to];
  let partyRowsClause = '';
  if (partyName !== null) {
    partyRowsClause = ' AND l.party_name = ?';
    rowBinds.push(partyName);
  }
  const { results } = await db
    .prepare(
      `SELECT l.id AS line_id, l.entry_id, e.entry_no, e.entry_date,
              e.description, e.source_type, e.source_ref, l.memo,
              l.party_name, l.debit_usd_cents, l.credit_usd_cents
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND e.entry_date >= ? AND e.entry_date <= ?${partyRowsClause}
        ORDER BY e.entry_date ASC, e.id ASC, l.id ASC`,
    )
    .bind(...rowBinds)
    .all<LedgerLineRow>();

  let running = opening;
  let totalDebit = 0;
  let totalCredit = 0;
  const rows = results.map((row) => {
    const debit = Number(row.debit_usd_cents ?? 0);
    const credit = Number(row.credit_usd_cents ?? 0);
    running += debit - credit;
    totalDebit += debit;
    totalCredit += credit;
    return {
      entryId: row.entry_id,
      entryNo: row.entry_no,
      entryDate: row.entry_date,
      description: row.description,
      sourceType: row.source_type ?? null,
      sourceRef: row.source_ref ?? null,
      memo: row.memo ?? null,
      partyName: row.party_name ?? null,
      debitUsdCents: debit,
      creditUsdCents: credit,
      runningBalanceUsdCents: running,
    };
  });

  return json({
    account: {
      id: account.id,
      code: account.code,
      nameAr: account.name_ar,
      nameEn: account.name_en,
      type: account.type,
      systemKey: account.system_key ?? null,
    },
    from,
    to,
    openingBalanceUsdCents: opening,
    rows,
    totals: {
      debitUsdCents: totalDebit,
      creditUsdCents: totalCredit,
      closingBalanceUsdCents: running,
    },
  });
}

/* ------------------------------------------------------------------ */
/* Income statement                                                   */
/* ------------------------------------------------------------------ */

async function fetchPeriodAccountBalances(
  db: DatabaseHandle,
  from: string,
  to: string,
): Promise<AccountBalanceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id AS account_id, a.code, a.name_ar, a.name_en, a.type,
              a.system_key,
              COALESCE(SUM(l.debit_usd_cents), 0) AS debit,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND COALESCE(e.source_type, '') <> 'closing_entry'
          AND e.entry_date >= ? AND e.entry_date <= ?
        GROUP BY a.id
        ORDER BY a.code COLLATE NOCASE ASC, a.id ASC`,
    )
    .bind(from, to)
    .all<AccountBalanceRow>();
  return results;
}

async function handleIncomeStatement(
  db: DatabaseHandle,
  url: URL,
): Promise<Response> {
  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;

  const balances = await fetchPeriodAccountBalances(db, from, to);
  const revenue: ReportLineRow[] = [];
  const expenses: ReportLineRow[] = [];
  let totalRevenue = 0;
  let totalExpenses = 0;
  let cogs = 0;

  for (const row of balances) {
    const debit = Number(row.debit ?? 0);
    const credit = Number(row.credit ?? 0);
    if (row.system_key === 'cogs') {
      cogs = debit - credit;
    }
    if (row.type === 'revenue') {
      const amount = credit - debit;
      if (amount !== 0) {
        revenue.push({
          accountId: row.account_id,
          code: row.code,
          nameAr: row.name_ar,
          nameEn: row.name_en,
          amountUsdCents: amount,
        });
        totalRevenue += amount;
      }
    } else if (row.type === 'expense') {
      const amount = debit - credit;
      if (amount !== 0) {
        expenses.push({
          accountId: row.account_id,
          code: row.code,
          nameAr: row.name_ar,
          nameEn: row.name_en,
          amountUsdCents: amount,
        });
        totalExpenses += amount;
      }
    }
  }

  revenue.sort(compareCode);
  expenses.sort(compareCode);

  return json({
    from,
    to,
    revenue,
    totalRevenueUsdCents: totalRevenue,
    expenses,
    totalExpensesUsdCents: totalExpenses,
    costOfGoodsUsdCents: cogs,
    grossProfitUsdCents: totalRevenue - cogs,
    netIncomeUsdCents: totalRevenue - totalExpenses,
  });
}

/* ------------------------------------------------------------------ */
/* Balance sheet                                                      */
/* ------------------------------------------------------------------ */

async function handleBalanceSheet(
  db: DatabaseHandle,
  url: URL,
): Promise<Response> {
  const asOfResult = await resolveAsOf(db, url);
  if (!asOfResult.ok) return asOfResult.response;
  const { asOf } = asOfResult;

  const balances = await fetchActivePeriodBalances(db, asOf);
  const assets: ReportLineRow[] = [];
  const liabilities: ReportLineRow[] = [];
  const equity: ReportLineRow[] = [];
  let totalAssets = 0;
  let totalLiabilities = 0;
  let equityAccountsTotal = 0;
  let revenueTotal = 0;
  let expenseTotal = 0;

  for (const row of balances) {
    const debit = Number(row.debit ?? 0);
    const credit = Number(row.credit ?? 0);
    if (row.type === 'asset') {
      const amount = debit - credit;
      if (amount !== 0) {
        assets.push({
          accountId: row.account_id,
          code: row.code,
          nameAr: row.name_ar,
          nameEn: row.name_en,
          amountUsdCents: amount,
        });
        totalAssets += amount;
      }
    } else if (row.type === 'liability') {
      const amount = credit - debit;
      if (amount !== 0) {
        liabilities.push({
          accountId: row.account_id,
          code: row.code,
          nameAr: row.name_ar,
          nameEn: row.name_en,
          amountUsdCents: amount,
        });
        totalLiabilities += amount;
      }
    } else if (row.type === 'equity') {
      const amount = credit - debit;
      if (amount !== 0) {
        equity.push({
          accountId: row.account_id,
          code: row.code,
          nameAr: row.name_ar,
          nameEn: row.name_en,
          amountUsdCents: amount,
        });
        equityAccountsTotal += amount;
      }
    } else if (row.type === 'revenue') {
      revenueTotal += credit - debit;
    } else if (row.type === 'expense') {
      expenseTotal += debit - credit;
    }
  }

  assets.sort(compareCode);
  liabilities.sort(compareCode);
  equity.sort(compareCode);

  const currentEarnings = revenueTotal - expenseTotal;
  const totalEquity = equityAccountsTotal + currentEarnings;
  const difference = totalAssets - (totalLiabilities + totalEquity);

  return json({
    asOf,
    assets,
    totalAssetsUsdCents: totalAssets,
    liabilities,
    totalLiabilitiesUsdCents: totalLiabilities,
    equity,
    equityAccountsTotalUsdCents: equityAccountsTotal,
    currentEarningsUsdCents: currentEarnings,
    totalEquityUsdCents: totalEquity,
    balanced: difference === 0,
    differenceUsdCents: difference,
  });
}

/* ------------------------------------------------------------------ */
/* Cash flow                                                          */
/* ------------------------------------------------------------------ */

interface CashFlowLineRow {
  entry_id: number;
  system_key: string | null;
  account_type: string;
  debit_usd_cents: number;
  credit_usd_cents: number;
}

async function handleCashFlow(db: DatabaseHandle, url: URL): Promise<Response> {
  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;
  const cashPlaceholders = CASH_KEYS.map(() => '?').join(', ');

  const openingRow = await db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS opening
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND e.entry_date < ?
          AND a.system_key IN (${cashPlaceholders})`,
    )
    .bind(from, ...CASH_KEYS)
    .first<{ opening: number }>();
  const opening = Number(openingRow?.opening ?? 0);

  const { results: lineRows } = await db
    .prepare(
      `SELECT e.id AS entry_id, a.system_key AS system_key,
              a.type AS account_type, l.debit_usd_cents, l.credit_usd_cents
         FROM journal_entries e
         JOIN journal_lines l ON l.entry_id = e.id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND e.entry_date >= ? AND e.entry_date <= ?
          AND EXISTS (
            SELECT 1 FROM journal_lines cl
            JOIN accounts ca ON ca.id = cl.account_id
            WHERE cl.entry_id = e.id
              AND ca.system_key IN (${cashPlaceholders})
          )
        ORDER BY e.entry_date ASC, e.id ASC, l.id ASC`,
    )
    .bind(from, to, ...CASH_KEYS)
    .all<CashFlowLineRow>();

  interface EntryClassification {
    cashDelta: number;
    hasInvesting: boolean;
    hasFinancing: boolean;
  }
  const byEntry = new Map<number, EntryClassification>();
  for (const row of lineRows) {
    let entry = byEntry.get(row.entry_id);
    if (!entry) {
      entry = { cashDelta: 0, hasInvesting: false, hasFinancing: false };
      byEntry.set(row.entry_id, entry);
    }
    const debit = Number(row.debit_usd_cents ?? 0);
    const credit = Number(row.credit_usd_cents ?? 0);
    if (row.system_key !== null && CASH_KEY_SET.has(row.system_key)) {
      entry.cashDelta += debit - credit;
    }
    if (row.system_key === 'fixed_assets' || row.system_key === 'accum_depreciation') {
      entry.hasInvesting = true;
    }
    if (row.account_type === 'equity') {
      entry.hasFinancing = true;
    }
  }

  let operating = 0;
  let investing = 0;
  let financing = 0;
  for (const entry of byEntry.values()) {
    if (entry.cashDelta === 0) continue;
    if (entry.hasInvesting) investing += entry.cashDelta;
    else if (entry.hasFinancing) financing += entry.cashDelta;
    else operating += entry.cashDelta;
  }
  const netChange = operating + investing + financing;
  const closing = opening + netChange;

  const { results: cashAccountRows } = await db
    .prepare(
      `SELECT a.id AS account_id, a.system_key, a.code, a.name_ar, a.name_en,
              COALESCE((
                SELECT SUM(l.debit_usd_cents - l.credit_usd_cents)
                  FROM journal_lines l
                  JOIN journal_entries e ON e.id = l.entry_id
                 WHERE l.account_id = a.id
                   AND e.voided_by_entry_id IS NULL
                   AND e.reverses_entry_id IS NULL
                   AND e.entry_date <= ?
              ), 0) AS balance
         FROM accounts a
        WHERE a.system_key IN (${cashPlaceholders})
        ORDER BY a.code COLLATE NOCASE ASC, a.id ASC`,
    )
    .bind(to, ...CASH_KEYS)
    .all<{
      account_id: number;
      system_key: string;
      code: string;
      name_ar: string;
      name_en: string;
      balance: number;
    }>();

  const cashAccounts = cashAccountRows.map((row) => ({
    accountId: row.account_id,
    systemKey: row.system_key,
    code: row.code,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    balanceUsdCents: Number(row.balance ?? 0),
  }));

  return json({
    from,
    to,
    openingCashUsdCents: opening,
    operatingUsdCents: operating,
    investingUsdCents: investing,
    financingUsdCents: financing,
    netChangeUsdCents: netChange,
    closingCashUsdCents: closing,
    cashAccounts,
  });
}

/* ------------------------------------------------------------------ */
/* Parties (receivables / payables)                                   */
/* ------------------------------------------------------------------ */

interface PartyAggregate {
  partyName: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
}

interface PartySqlRow {
  system_key: string;
  party_name: string;
  debit: number;
  credit: number;
}

function compareParty(
  a: { partyName: string | null; balanceUsdCents: number },
  b: { partyName: string | null; balanceUsdCents: number },
): number {
  if (b.balanceUsdCents !== a.balanceUsdCents) return b.balanceUsdCents - a.balanceUsdCents;
  const left = a.partyName ?? '';
  const right = b.partyName ?? '';
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

async function handleParties(db: DatabaseHandle, url: URL): Promise<Response> {
  const rawType = (url.searchParams.get('type') ?? '').trim().toLowerCase();
  let typeFilter: 'all' | 'customer' | 'supplier';
  if (rawType === '' || rawType === 'all') typeFilter = 'all';
  else if (rawType === 'customer' || rawType === 'supplier') typeFilter = rawType;
  else return validationError('type', 'type must be all, customer or supplier');

  const asOf = await todayStoreDate(db);

  const { results } = await db
    .prepare(
      `SELECT a.system_key AS system_key, COALESCE(l.party_name, '') AS party_name,
              COALESCE(SUM(l.debit_usd_cents), 0) AS debit,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND a.system_key IN ('ar', 'ap')
        GROUP BY a.system_key, COALESCE(l.party_name, '')`,
    )
    .bind()
    .all<PartySqlRow>();

  const customerMap = new Map<string, PartyAggregate>();
  const supplierMap = new Map<string, PartyAggregate>();

  for (const row of results) {
    const trimmed = typeof row.party_name === 'string' ? row.party_name.trim() : '';
    const map = row.system_key === 'ar' ? customerMap : supplierMap;
    const existing = map.get(trimmed);
    const debit = Number(row.debit ?? 0);
    const credit = Number(row.credit ?? 0);
    if (existing) {
      existing.debitUsdCents += debit;
      existing.creditUsdCents += credit;
    } else {
      map.set(trimmed, {
        partyName: trimmed.length > 0 ? trimmed : null,
        debitUsdCents: debit,
        creditUsdCents: credit,
      });
    }
  }

  const allCustomers = Array.from(customerMap.values())
    .map((agg) => ({
      partyName: agg.partyName,
      debitUsdCents: agg.debitUsdCents,
      creditUsdCents: agg.creditUsdCents,
      balanceUsdCents: agg.debitUsdCents - agg.creditUsdCents,
    }))
    .sort(compareParty);
  const allSuppliers = Array.from(supplierMap.values())
    .map((agg) => ({
      partyName: agg.partyName,
      debitUsdCents: agg.debitUsdCents,
      creditUsdCents: agg.creditUsdCents,
      balanceUsdCents: agg.creditUsdCents - agg.debitUsdCents,
    }))
    .sort(compareParty);

  const customers = typeFilter === 'supplier' ? [] : allCustomers;
  const suppliers = typeFilter === 'customer' ? [] : allSuppliers;
  const totalReceivableUsdCents = customers.reduce(
    (sum, row) => sum + row.balanceUsdCents,
    0,
  );
  const totalPayableUsdCents = suppliers.reduce(
    (sum, row) => sum + row.balanceUsdCents,
    0,
  );

  return json({
    asOf,
    customers,
    suppliers,
    totalReceivableUsdCents,
    totalPayableUsdCents,
  });
}

/* ------------------------------------------------------------------ */
/* Detailed party statement (customer AR / supplier AP)               */
/* ------------------------------------------------------------------ */

interface StatementPartyRow {
  id: number;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  credit_balance_usd_cents?: number;
}

interface StatementLineRow {
  line_id: number;
  entry_id: number;
  entry_no: string;
  entry_date: string;
  source_type: string | null;
  source_id: number | null;
  source_ref: string | null;
  description: string;
  memo: string | null;
  debit_usd_cents: number;
  credit_usd_cents: number;
}

interface StatementSaleItem {
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  qty: number;
  unit: string | null;
  unitPriceUsdCents: number;
  lineTotalUsdCents: number;
}

interface StatementSalePayment {
  method: string;
  currency: string | null;
  amountMinor: number | null;
  usdCents: number;
}

interface StatementSaleDetail {
  receiptNo: string;
  saleId: number;
  customerName: string | null;
  items: StatementSaleItem[];
  payments: StatementSalePayment[];
}

interface StatementPurchaseItem {
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  qty: number;
  unit: string | null;
  unitCostUsdCents: number;
  lineTotalUsdCents: number;
}

interface StatementPurchaseDetail {
  purchaseId: number;
  invoiceRef: string | null;
  supplierName: string | null;
  items: StatementPurchaseItem[];
}

interface StatementVoucherDetail {
  voucherNo: string;
  kind: string;
  voucherDate: string;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  contraAccountId: number;
  method: string;
  currency: string;
  amountMinor: number;
  amountUsdCents: number;
  shiftId: number | null;
  reference: string | null;
  description: string;
  note: string | null;
}

type StatementRowDetail =
  | StatementSaleDetail
  | StatementPurchaseDetail
  | StatementVoucherDetail
  | null;

function trimmedOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

async function loadSaleDetail(
  db: DatabaseHandle,
  saleId: number,
): Promise<StatementSaleDetail | null> {
  const sale = await db
    .prepare(
      `SELECT s.id, s.receipt_no,
              COALESCE(NULLIF(TRIM(s.customer_name), ''), c.name) AS customer_name,
              s.payment_method, s.payment_currency, s.total_due_minor, s.net_usd_cents
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.id = ?`,
    )
    .bind(saleId)
    .first<{
      id: number;
      receipt_no: string;
      customer_name: string | null;
      payment_method: string;
      payment_currency: string;
      total_due_minor: number;
      net_usd_cents: number;
    }>();
  if (!sale) return null;

  const { results: itemRows } = await db
    .prepare(
      `SELECT sku, name_ar, name_en, qty, unit, unit_price_usd_cents,
              net_line_total_usd_cents
         FROM sale_items WHERE sale_id = ? ORDER BY id ASC`,
    )
    .bind(saleId)
    .all<{
      sku: string;
      name_ar: string | null;
      name_en: string | null;
      qty: number;
      unit: string | null;
      unit_price_usd_cents: number;
      net_line_total_usd_cents: number;
    }>();

  const { results: paymentRows } = await db
    .prepare(
      `SELECT method, currency, amount_payment_minor, usd_cents
         FROM sale_payments WHERE sale_id = ? ORDER BY id ASC`,
    )
    .bind(saleId)
    .all<{
      method: string;
      currency: string | null;
      amount_payment_minor: number;
      usd_cents: number;
    }>();

  const payments: StatementSalePayment[] =
    paymentRows.length > 0
      ? paymentRows.map((row) => ({
          method: row.method,
          currency: row.currency ?? null,
          amountMinor: Number(row.amount_payment_minor ?? 0),
          usdCents: Number(row.usd_cents ?? 0),
        }))
      : [
          {
            method: sale.payment_method,
            currency: sale.payment_currency,
            amountMinor: Number(sale.total_due_minor ?? 0),
            usdCents: Number(sale.net_usd_cents ?? 0),
          },
        ];

  return {
    receiptNo: sale.receipt_no,
    saleId: sale.id,
    customerName: trimmedOrNull(sale.customer_name),
    items: itemRows.map((row) => ({
      sku: row.sku,
      nameAr: trimmedOrNull(row.name_ar),
      nameEn: trimmedOrNull(row.name_en),
      qty: Number(row.qty ?? 0),
      unit: trimmedOrNull(row.unit),
      unitPriceUsdCents: Number(row.unit_price_usd_cents ?? 0),
      lineTotalUsdCents: Number(row.net_line_total_usd_cents ?? 0),
    })),
    payments,
  };
}

async function loadPurchaseDetail(
  db: DatabaseHandle,
  purchaseId: number,
): Promise<StatementPurchaseDetail | null> {
  const purchase = await db
    .prepare(
      `SELECT p.id, p.invoice_ref, s.name AS supplier_name
         FROM purchases p
         JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.id = ?`,
    )
    .bind(purchaseId)
    .first<{ id: number; invoice_ref: string | null; supplier_name: string | null }>();
  if (!purchase) return null;

  const { results: itemRows } = await db
    .prepare(
      `SELECT pr.sku, pr.name_ar, pr.name_en, pi.qty, pi.unit,
              pi.unit_cost_usd_cents, pi.line_total_usd_cents
         FROM purchase_items pi
         JOIN products pr ON pr.id = pi.product_id
        WHERE pi.purchase_id = ? ORDER BY pi.id ASC`,
    )
    .bind(purchaseId)
    .all<{
      sku: string;
      name_ar: string | null;
      name_en: string | null;
      qty: number;
      unit: string | null;
      unit_cost_usd_cents: number;
      line_total_usd_cents: number;
    }>();

  return {
    purchaseId: purchase.id,
    invoiceRef: trimmedOrNull(purchase.invoice_ref),
    supplierName: trimmedOrNull(purchase.supplier_name),
    items: itemRows.map((row) => ({
      sku: row.sku,
      nameAr: trimmedOrNull(row.name_ar),
      nameEn: trimmedOrNull(row.name_en),
      qty: Number(row.qty ?? 0),
      unit: trimmedOrNull(row.unit),
      unitCostUsdCents: Number(row.unit_cost_usd_cents ?? 0),
      lineTotalUsdCents: Number(row.line_total_usd_cents ?? 0),
    })),
  };
}

async function loadVoucherDetail(
  db: DatabaseHandle,
  voucherId: number,
): Promise<StatementVoucherDetail | null> {
  try {
    const row = await db
      .prepare(
        `SELECT voucher_no, kind, voucher_date, party_type, party_id, party_name,
                contra_account_id, method, currency, amount_minor, amount_usd_cents,
                shift_id, reference, description, note
           FROM vouchers WHERE id = ?`,
      )
      .bind(voucherId)
      .first<{
        voucher_no: string;
        kind: string;
        voucher_date: string;
        party_type: string | null;
        party_id: number | null;
        party_name: string | null;
        contra_account_id: number;
        method: string;
        currency: string;
        amount_minor: number;
        amount_usd_cents: number;
        shift_id: number | null;
        reference: string | null;
        description: string;
        note: string | null;
      }>();
    if (!row) return null;
    return {
      voucherNo: row.voucher_no,
      kind: row.kind,
      voucherDate: row.voucher_date,
      partyType: row.party_type ?? null,
      partyId: row.party_id ?? null,
      partyName: trimmedOrNull(row.party_name),
      contraAccountId: Number(row.contra_account_id ?? 0),
      method: row.method,
      currency: row.currency,
      amountMinor: Number(row.amount_minor ?? 0),
      amountUsdCents: Number(row.amount_usd_cents ?? 0),
      shiftId: row.shift_id ?? null,
      reference: trimmedOrNull(row.reference),
      description: row.description,
      note: trimmedOrNull(row.note),
    };
  } catch {
    // Pre-migration databases have no `vouchers` table: detail is omitted.
    return null;
  }
}

async function loadStatementDetail(
  db: DatabaseHandle,
  sourceType: string | null,
  sourceId: number | null,
  cache: Map<string, StatementRowDetail>,
): Promise<StatementRowDetail> {
  const type = trimmedOrNull(sourceType);
  if (type === null || sourceId === null || !Number.isSafeInteger(sourceId)) return null;
  const cacheKey = `${type}:${sourceId}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;

  let detail: StatementRowDetail = null;
  if (type === 'sale') detail = await loadSaleDetail(db, sourceId);
  else if (type === 'purchase') detail = await loadPurchaseDetail(db, sourceId);
  else if (type === 'receipt_voucher' || type === 'payment_voucher') {
    detail = await loadVoucherDetail(db, sourceId);
  }
  cache.set(cacheKey, detail);
  return detail;
}

async function handleStatement(db: DatabaseHandle, url: URL): Promise<Response> {
  const rawPartyType = (url.searchParams.get('partyType') ?? '').trim().toLowerCase();
  if (rawPartyType !== 'customer' && rawPartyType !== 'supplier') {
    return validationError('partyType', 'partyType must be customer or supplier');
  }
  const partyType: 'customer' | 'supplier' = rawPartyType;

  const partyIdParsed = parsePositiveIntParam(url.searchParams.get('partyId'));
  if (!partyIdParsed.ok) {
    return validationError('partyId', 'partyId must be a positive integer');
  }
  if (partyIdParsed.value === null) {
    return validationError('partyId', 'partyId is required');
  }
  const partyId = partyIdParsed.value;

  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;

  const party: StatementPartyRow | null =
    partyType === 'customer'
      ? await db
          .prepare(
            `SELECT id, name, phone, email, address, credit_balance_usd_cents
               FROM customers WHERE id = ?`,
          )
          .bind(partyId)
          .first<StatementPartyRow>()
      : await db
          .prepare('SELECT id, name, phone, email, address FROM suppliers WHERE id = ?')
          .bind(partyId)
          .first<StatementPartyRow>();
  if (!party) {
    return fail('PARTY_NOT_FOUND', 404, 'Party not found', { partyType, partyId });
  }

  const systemKey = partyType === 'customer' ? 'ar' : 'ap';
  const matchClause = `(l.party_id = ? OR (l.party_id IS NULL AND lower(trim(COALESCE(l.party_name, ''))) = lower(trim(?))))`;

  const openingRow = await db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_usd_cents), 0) AS debit,
              COALESCE(SUM(l.credit_usd_cents), 0) AS credit
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE a.system_key = ?
          AND e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND ${matchClause}
          AND e.entry_date < ?`,
    )
    .bind(systemKey, partyId, party.name, from)
    .first<{ debit: number; credit: number }>();
  const openingDebit = Number(openingRow?.debit ?? 0);
  const openingCredit = Number(openingRow?.credit ?? 0);
  const opening = partyType === 'customer'
    ? openingDebit - openingCredit
    : openingCredit - openingDebit;

  const { results: lineRows } = await db
    .prepare(
      `SELECT l.id AS line_id, l.entry_id, e.entry_no, e.entry_date, e.source_type,
              e.source_id, e.source_ref, e.description, l.memo,
              l.debit_usd_cents, l.credit_usd_cents
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE a.system_key = ?
          AND e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
          AND ${matchClause}
          AND e.entry_date >= ? AND e.entry_date <= ?
        ORDER BY e.entry_date ASC, e.id ASC, l.id ASC`,
    )
    .bind(systemKey, partyId, party.name, from, to)
    .all<StatementLineRow>();

  let running = opening;
  let totalDebit = 0;
  let totalCredit = 0;
  const detailCache = new Map<string, StatementRowDetail>();
  const rows = [];
  for (const row of lineRows) {
    const debit = Number(row.debit_usd_cents ?? 0);
    const credit = Number(row.credit_usd_cents ?? 0);
    totalDebit += debit;
    totalCredit += credit;
    running += partyType === 'customer' ? debit - credit : credit - debit;
    const sourceType = trimmedOrNull(row.source_type);
    const detail = await loadStatementDetail(db, sourceType, row.source_id, detailCache);
    rows.push({
      entryId: row.entry_id,
      entryNo: row.entry_no,
      entryDate: row.entry_date,
      sourceType,
      sourceRef: trimmedOrNull(row.source_ref),
      description: row.description,
      memo: trimmedOrNull(row.memo),
      debitUsdCents: debit,
      creditUsdCents: credit,
      runningBalanceUsdCents: running,
      detail,
    });
  }

  const closing = running;
  const storedLegacyBalanceUsdCents =
    partyType === 'customer' ? Number(party.credit_balance_usd_cents ?? 0) : null;
  const ledgerDifferenceUsdCents =
    storedLegacyBalanceUsdCents === null
      ? null
      : storedLegacyBalanceUsdCents - closing;
  const reconciled =
    ledgerDifferenceUsdCents === null ? null : ledgerDifferenceUsdCents === 0;

  return json({
    partyType,
    party: {
      id: party.id,
      name: party.name,
      phone: trimmedOrNull(party.phone),
      email: trimmedOrNull(party.email),
      address: trimmedOrNull(party.address),
    },
    from,
    to,
    openingBalanceUsdCents: opening,
    closingBalanceUsdCents: closing,
    totalDebitUsdCents: totalDebit,
    totalCreditUsdCents: totalCredit,
    rows,
    storedLegacyBalanceUsdCents,
    ledgerDifferenceUsdCents,
    reconciled,
  });
}

/* ------------------------------------------------------------------ */
/* Reports dispatcher                                                 */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/reports/<name>` dispatcher. */
export async function onRequestGet(
  context: AccountingReportsContext,
): Promise<Response> {
  let path: string;
  try {
    path = new URL(context.request.url).pathname.replace(/\/+$/, '');
  } catch {
    return fail('NOT_FOUND', 404, 'Not found');
  }
  const prefix = '/api/accounting/reports/';
  if (!path.startsWith(prefix)) {
    return fail('NOT_FOUND', 404, 'Not found');
  }
  const name = path.slice(prefix.length);
  if (name.length === 0 || name.includes('/')) {
    return fail('NOT_FOUND', 404, 'Not found');
  }

  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  await syncAccounting(db);

  switch (name) {
    case 'trial-balance':
      return handleTrialBalance(db, url);
    case 'ledger':
      return handleLedger(db, url);
    case 'income-statement':
      return handleIncomeStatement(db, url);
    case 'balance-sheet':
      return handleBalanceSheet(db, url);
    case 'cash-flow':
      return handleCashFlow(db, url);
    case 'parties':
      return handleParties(db, url);
    case 'statement':
      return handleStatement(db, url);
    default:
      return fail('NOT_FOUND', 404, 'Unknown report', { report: name });
  }
}

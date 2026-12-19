// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as accountsApi from '../../server/api/accountingAccounts';
import * as journalApi from '../../server/api/accountingJournal';
import * as reportsApi from '../../server/api/accountingReports';
import type { JournalEntryDto } from '../../server/api/accountingJournal';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, type TestDatabase } from './testDatabase';

const perTestDbs: TestDatabase[] = [];
let scenarioHandle: TestDatabase | null = null;
let scenario: Scenario;

afterEach(() => {
  for (const handle of perTestDbs.splice(0)) handle.cleanup();
});

afterAll(() => {
  scenarioHandle?.cleanup();
  scenarioHandle = null;
});

const BASE = 'http://localhost';

const MANAGER = {
  email: 'manager1',
  username: 'manager1',
  source: 'password' as const,
  role: 'manager',
  permissions: ['accounting_view', 'accounting_manage'],
  userId: 2,
};

function ctx(db: DatabaseHandle, request: Request) {
  return { request, env: { DB: db }, data: { actor: MANAGER } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

async function errorOf(response: Response): Promise<ErrorBody['error']> {
  return (await readJson<ErrorBody>(response)).error;
}

function getReq(url: string): Request {
  return new Request(url, { method: 'GET' });
}

function postReq(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function today(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function systemAccountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return row.id;
}

/* ------------------------------------------------------------------ */
/* DTO shapes used by assertions                                      */
/* ------------------------------------------------------------------ */

interface SystemBalance {
  systemKey: string;
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  balanceUsdCents: number;
}

interface Summary {
  asOf: string;
  currency: string;
  trialBalance: {
    totalDebitUsdCents: number;
    totalCreditUsdCents: number;
    balanced: boolean;
  };
  assetsUsdCents: number;
  liabilitiesUsdCents: number;
  equityAccountsUsdCents: number;
  currentEarningsUsdCents: number;
  totalEquityUsdCents: number;
  balanceCheckUsdCents: number;
  revenueUsdCents: number;
  expensesUsdCents: number;
  netIncomeUsdCents: number;
  month: {
    from: string;
    to: string;
    revenueUsdCents: number;
    expensesUsdCents: number;
    netIncomeUsdCents: number;
  };
  cashAndBankUsdCents: number;
  receivablesUsdCents: number;
  payablesUsdCents: number;
  inventoryUsdCents: number;
  entriesCount: number;
  accountsCount: number;
  activeAccountsCount: number;
  recentEntries: JournalEntryDto[];
  systemBalances: SystemBalance[];
}

interface TrialBalanceRow {
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  type: string;
  openingDebitUsdCents: number;
  openingCreditUsdCents: number;
  periodDebitUsdCents: number;
  periodCreditUsdCents: number;
  closingDebitUsdCents: number;
  closingCreditUsdCents: number;
}

interface TrialBalanceReport {
  from: string;
  to: string;
  rows: TrialBalanceRow[];
  totals: {
    openingDebitUsdCents: number;
    openingCreditUsdCents: number;
    periodDebitUsdCents: number;
    periodCreditUsdCents: number;
    closingDebitUsdCents: number;
    closingCreditUsdCents: number;
  };
  balanced: boolean;
}

interface LedgerRow {
  entryId: number;
  entryNo: string;
  entryDate: string;
  description: string;
  sourceType: string | null;
  sourceRef: string | null;
  memo: string | null;
  partyName: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
  runningBalanceUsdCents: number;
}

interface LedgerReport {
  account: {
    id: number;
    code: string;
    nameAr: string;
    nameEn: string;
    type: string;
    systemKey: string | null;
  };
  from: string;
  to: string;
  openingBalanceUsdCents: number;
  rows: LedgerRow[];
  totals: {
    debitUsdCents: number;
    creditUsdCents: number;
    closingBalanceUsdCents: number;
  };
}

interface ReportLine {
  accountId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  amountUsdCents: number;
}

interface IncomeStatement {
  from: string;
  to: string;
  revenue: ReportLine[];
  totalRevenueUsdCents: number;
  expenses: ReportLine[];
  totalExpensesUsdCents: number;
  costOfGoodsUsdCents: number;
  grossProfitUsdCents: number;
  netIncomeUsdCents: number;
}

interface BalanceSheet {
  asOf: string;
  assets: ReportLine[];
  totalAssetsUsdCents: number;
  liabilities: ReportLine[];
  totalLiabilitiesUsdCents: number;
  equity: ReportLine[];
  equityAccountsTotalUsdCents: number;
  currentEarningsUsdCents: number;
  totalEquityUsdCents: number;
  balanced: boolean;
  differenceUsdCents: number;
}

interface CashFlow {
  from: string;
  to: string;
  openingCashUsdCents: number;
  operatingUsdCents: number;
  investingUsdCents: number;
  financingUsdCents: number;
  netChangeUsdCents: number;
  closingCashUsdCents: number;
  cashAccounts: Array<{
    accountId: number;
    systemKey: string;
    code: string;
    nameAr: string;
    nameEn: string;
    balanceUsdCents: number;
  }>;
}

interface PartyRow {
  partyName: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
  balanceUsdCents: number;
}

interface PartiesReport {
  asOf: string;
  customers: PartyRow[];
  suppliers: PartyRow[];
  totalReceivableUsdCents: number;
  totalPayableUsdCents: number;
}

/* ------------------------------------------------------------------ */
/* Request helpers                                                    */
/* ------------------------------------------------------------------ */

async function getSummary(db: DatabaseHandle, query = ''): Promise<Summary> {
  const response = await reportsApi.onRequestSummary(
    ctx(db, getReq(`${BASE}/api/accounting/summary${query}`)),
  );
  expect(response.status).toBe(200);
  return readJson<Summary>(response);
}

async function getReport<T>(db: DatabaseHandle, path: string): Promise<T> {
  const response = await reportsApi.onRequestGet(ctx(db, getReq(`${BASE}${path}`)));
  expect(response.status).toBe(200);
  return readJson<T>(response);
}

async function getReportResponse(db: DatabaseHandle, path: string): Promise<Response> {
  return reportsApi.onRequestGet(ctx(db, getReq(`${BASE}${path}`)));
}

async function postEntry(
  db: DatabaseHandle,
  entryDate: string,
  description: string,
  lines: Array<Record<string, unknown>>,
): Promise<number> {
  const response = await journalApi.onRequestPost(
    ctx(db, postReq(`${BASE}/api/accounting/journal`, { entryDate, description, lines })),
  );
  expect(response.status).toBe(201);
  const dto = await readJson<JournalEntryDto>(response);
  return dto.id;
}

/* ------------------------------------------------------------------ */
/* Handcrafted scenario                                               */
/* ------------------------------------------------------------------ */

interface Scenario {
  db: DatabaseHandle;
  todayDate: string;
  monthStart: string;
  prevDay: string;
  entryIds: Record<string, number>;
  accountIds: Record<string, number>;
}

async function buildScenario(db: DatabaseHandle): Promise<Scenario> {
  const todayDate = await today(db);
  const monthStart = `${todayDate.slice(0, 7)}-01`;
  const prevDay = shiftDate(monthStart, -1);

  const accountIds = {
    cash: await systemAccountId(db, 'cash'),
    capital: await systemAccountId(db, 'capital'),
    ownerCurrent: await systemAccountId(db, 'owner_current'),
    ar: await systemAccountId(db, 'ar'),
    inventory: await systemAccountId(db, 'inventory'),
    ap: await systemAccountId(db, 'ap'),
    fixedAssets: await systemAccountId(db, 'fixed_assets'),
    accumDep: await systemAccountId(db, 'accum_depreciation'),
    salesRevenue: await systemAccountId(db, 'sales_revenue'),
    salesReturns: await systemAccountId(db, 'sales_returns'),
    cogs: await systemAccountId(db, 'cogs'),
    expRent: await systemAccountId(db, 'exp_rent'),
    depreciationExpense: await systemAccountId(db, 'depreciation_expense'),
  };

  const entryIds: Record<string, number> = {};

  // Previous month (opening balances + prior month sale).
  entryIds.P1 = await postEntry(db, prevDay, 'Opening capital', [
    { accountId: accountIds.cash, debitUsdCents: 500000 },
    { accountId: accountIds.capital, creditUsdCents: 500000 },
  ]);
  entryIds.P2 = await postEntry(db, prevDay, 'Prior month cash sale', [
    { accountId: accountIds.cash, debitUsdCents: 20000 },
    { accountId: accountIds.salesRevenue, creditUsdCents: 20000 },
  ]);
  entryIds.P3 = await postEntry(db, prevDay, 'Opening inventory', [
    { accountId: accountIds.inventory, debitUsdCents: 40000 },
    { accountId: accountIds.capital, creditUsdCents: 40000 },
  ]);

  // Current month.
  entryIds.M1 = await postEntry(db, monthStart, 'Cash sale', [
    { accountId: accountIds.cash, debitUsdCents: 100000 },
    { accountId: accountIds.salesRevenue, creditUsdCents: 100000 },
  ]);
  entryIds.M2 = await postEntry(db, monthStart, 'Cost of cash sale', [
    { accountId: accountIds.cogs, debitUsdCents: 40000 },
    { accountId: accountIds.inventory, creditUsdCents: 40000 },
  ]);
  entryIds.M3 = await postEntry(db, monthStart, 'Credit sale Acme', [
    {
      accountId: accountIds.ar,
      debitUsdCents: 60000,
      partyType: 'customer',
      partyName: 'Acme',
    },
    { accountId: accountIds.salesRevenue, creditUsdCents: 60000 },
  ]);
  entryIds.M4 = await postEntry(db, monthStart, 'Rent', [
    { accountId: accountIds.expRent, debitUsdCents: 15000 },
    { accountId: accountIds.cash, creditUsdCents: 15000 },
  ]);
  entryIds.M5 = await postEntry(db, monthStart, 'Purchase on credit', [
    { accountId: accountIds.inventory, debitUsdCents: 30000 },
    {
      accountId: accountIds.ap,
      creditUsdCents: 30000,
      partyType: 'supplier',
      partyName: 'SupplierX',
    },
  ]);
  entryIds.M6 = await postEntry(db, monthStart, 'Owner drawing', [
    { accountId: accountIds.ownerCurrent, debitUsdCents: 10000 },
    { accountId: accountIds.cash, creditUsdCents: 10000 },
  ]);
  entryIds.M7 = await postEntry(db, monthStart, 'Buy equipment', [
    { accountId: accountIds.fixedAssets, debitUsdCents: 80000 },
    { accountId: accountIds.cash, creditUsdCents: 80000 },
  ]);
  entryIds.M8 = await postEntry(db, monthStart, 'Depreciation', [
    { accountId: accountIds.depreciationExpense, debitUsdCents: 5000 },
    { accountId: accountIds.accumDep, creditUsdCents: 5000 },
  ]);
  entryIds.M9 = await postEntry(db, monthStart, 'Acme collection', [
    { accountId: accountIds.cash, debitUsdCents: 25000 },
    {
      accountId: accountIds.ar,
      creditUsdCents: 25000,
      partyType: 'customer',
      partyName: 'Acme',
    },
  ]);
  entryIds.M10 = await postEntry(db, monthStart, 'Supplier payment', [
    {
      accountId: accountIds.ap,
      debitUsdCents: 10000,
      partyType: 'supplier',
      partyName: 'SupplierX',
    },
    { accountId: accountIds.cash, creditUsdCents: 10000 },
  ]);
  entryIds.M11 = await postEntry(db, monthStart, 'Credit sale Beta', [
    {
      accountId: accountIds.ar,
      debitUsdCents: 15000,
      partyType: 'customer',
      partyName: 'Beta',
    },
    { accountId: accountIds.salesRevenue, creditUsdCents: 15000 },
  ]);
  entryIds.M12 = await postEntry(db, monthStart, 'Credit sale unnamed', [
    { accountId: accountIds.ar, debitUsdCents: 5000 },
    { accountId: accountIds.salesRevenue, creditUsdCents: 5000 },
  ]);
  entryIds.M13 = await postEntry(db, monthStart, 'Cash refund', [
    { accountId: accountIds.salesReturns, debitUsdCents: 8000 },
    { accountId: accountIds.cash, creditUsdCents: 8000 },
  ]);

  return { db, todayDate, monthStart, prevDay, entryIds, accountIds };
}

beforeAll(async () => {
  scenarioHandle = await createMigratedDb();
  scenario = await buildScenario(scenarioHandle.db);
});

/* ------------------------------------------------------------------ */
/* Summary                                                            */
/* ------------------------------------------------------------------ */

describe('accounting summary', () => {
  it('computes all balances, month P&L, counts, recent entries and system balances', async () => {
    const { db } = scenario;
    const summary = await getSummary(db);

    expect(Object.keys(summary).sort()).toEqual(
      [
        'asOf',
        'currency',
        'trialBalance',
        'assetsUsdCents',
        'liabilitiesUsdCents',
        'equityAccountsUsdCents',
        'currentEarningsUsdCents',
        'totalEquityUsdCents',
        'balanceCheckUsdCents',
        'revenueUsdCents',
        'expensesUsdCents',
        'netIncomeUsdCents',
        'month',
        'cashAndBankUsdCents',
        'receivablesUsdCents',
        'payablesUsdCents',
        'inventoryUsdCents',
        'entriesCount',
        'accountsCount',
        'activeAccountsCount',
        'recentEntries',
        'systemBalances',
      ].sort(),
    );
    expect(summary.asOf).toBe(scenario.todayDate);
    expect(summary.currency).toBe('USD');
    expect(summary.trialBalance).toEqual({
      totalDebitUsdCents: 963000,
      totalCreditUsdCents: 963000,
      balanced: true,
    });
    expect(summary.assetsUsdCents).toBe(682000);
    expect(summary.liabilitiesUsdCents).toBe(20000);
    expect(summary.equityAccountsUsdCents).toBe(530000);
    expect(summary.currentEarningsUsdCents).toBe(132000);
    expect(summary.totalEquityUsdCents).toBe(662000);
    expect(summary.balanceCheckUsdCents).toBe(0);
    expect(summary.revenueUsdCents).toBe(192000);
    expect(summary.expensesUsdCents).toBe(60000);
    expect(summary.netIncomeUsdCents).toBe(132000);
    expect(summary.month).toEqual({
      from: scenario.monthStart,
      to: scenario.todayDate,
      revenueUsdCents: 172000,
      expensesUsdCents: 60000,
      netIncomeUsdCents: 112000,
    });
    expect(summary.cashAndBankUsdCents).toBe(522000);
    expect(summary.receivablesUsdCents).toBe(55000);
    expect(summary.payablesUsdCents).toBe(20000);
    expect(summary.inventoryUsdCents).toBe(30000);
    expect(summary.entriesCount).toBe(16);

    const accountCountRow = await db
      .prepare('SELECT COUNT(*) AS count FROM accounts')
      .bind()
      .first<{ count: number }>();
    const activeCountRow = await db
      .prepare('SELECT COUNT(*) AS count FROM accounts WHERE active = 1')
      .bind()
      .first<{ count: number }>();
    expect(summary.accountsCount).toBe(Number(accountCountRow?.count ?? -1));
    expect(summary.activeAccountsCount).toBe(Number(activeCountRow?.count ?? -1));

    expect(summary.recentEntries).toHaveLength(5);
    expect(summary.recentEntries.map((entry) => entry.id)).toEqual([
      scenario.entryIds.M13,
      scenario.entryIds.M12,
      scenario.entryIds.M11,
      scenario.entryIds.M10,
      scenario.entryIds.M9,
    ]);
    for (const entry of summary.recentEntries) {
      expect(entry.voided).toBe(false);
      expect(entry.isReversal).toBe(false);
      expect(entry.lines).toHaveLength(2);
    }

    const systemKeyCountRow = await db
      .prepare('SELECT COUNT(*) AS count FROM accounts WHERE system_key IS NOT NULL')
      .bind()
      .first<{ count: number }>();
    expect(summary.systemBalances).toHaveLength(Number(systemKeyCountRow?.count ?? -1));
    const codes = summary.systemBalances.map((row) => row.code.toLowerCase());
    expect(codes).toEqual([...codes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    for (const row of summary.systemBalances) {
      expect(Object.keys(row).sort()).toEqual(
        ['systemKey', 'accountId', 'code', 'nameAr', 'nameEn', 'balanceUsdCents'].sort(),
      );
    }
    const byKey = new Map(summary.systemBalances.map((row) => [row.systemKey, row]));
    expect(byKey.get('cash')?.balanceUsdCents).toBe(522000);
    expect(byKey.get('cash')?.code).toBe('1000');
    expect(byKey.get('ar')?.balanceUsdCents).toBe(55000);
    expect(byKey.get('inventory')?.balanceUsdCents).toBe(30000);
    expect(byKey.get('fixed_assets')?.balanceUsdCents).toBe(80000);
    expect(byKey.get('accum_depreciation')?.balanceUsdCents).toBe(-5000);
    expect(byKey.get('ap')?.balanceUsdCents).toBe(-20000);
    expect(byKey.get('capital')?.balanceUsdCents).toBe(-540000);
    expect(byKey.get('owner_current')?.balanceUsdCents).toBe(10000);
    expect(byKey.get('sales_revenue')?.balanceUsdCents).toBe(-200000);
    expect(byKey.get('sales_returns')?.balanceUsdCents).toBe(8000);
    expect(byKey.get('cogs')?.balanceUsdCents).toBe(40000);
    expect(byKey.get('bank')?.balanceUsdCents).toBe(0);
  });

  it('computes as-of earlier dates without later entries and keeps the month at today', async () => {
    const { db } = scenario;
    const defaultSummary = await getSummary(db);
    const summary = await getSummary(db, `?asOf=${scenario.prevDay}`);
    expect(summary.asOf).toBe(scenario.prevDay);
    expect(summary.trialBalance).toEqual({
      totalDebitUsdCents: 560000,
      totalCreditUsdCents: 560000,
      balanced: true,
    });
    expect(summary.assetsUsdCents).toBe(560000);
    expect(summary.liabilitiesUsdCents).toBe(0);
    expect(summary.equityAccountsUsdCents).toBe(540000);
    expect(summary.currentEarningsUsdCents).toBe(20000);
    expect(summary.totalEquityUsdCents).toBe(560000);
    expect(summary.balanceCheckUsdCents).toBe(0);
    expect(summary.revenueUsdCents).toBe(20000);
    expect(summary.expensesUsdCents).toBe(0);
    expect(summary.netIncomeUsdCents).toBe(20000);
    expect(summary.cashAndBankUsdCents).toBe(520000);
    expect(summary.receivablesUsdCents).toBe(0);
    expect(summary.payablesUsdCents).toBe(0);
    expect(summary.inventoryUsdCents).toBe(40000);
    expect(summary.entriesCount).toBe(3);
    // Documented contract behavior: month stays the current calendar month
    // of the store's today regardless of asOf.
    expect(summary.month).toEqual(defaultSummary.month);
    expect(summary.recentEntries.map((entry) => entry.id)).toEqual([
      scenario.entryIds.P3,
      scenario.entryIds.P2,
      scenario.entryIds.P1,
    ]);
    const byKey = new Map(summary.systemBalances.map((row) => [row.systemKey, row]));
    expect(byKey.get('cash')?.balanceUsdCents).toBe(520000);
    expect(byKey.get('capital')?.balanceUsdCents).toBe(-540000);
    expect(byKey.get('sales_revenue')?.balanceUsdCents).toBe(-20000);
    expect(byKey.get('inventory')?.balanceUsdCents).toBe(40000);
    expect(byKey.get('cogs')?.balanceUsdCents).toBe(0);
  });

  it('returns zeros on an empty database without dividing or crashing', async () => {
    const handle = await createMigratedDb();
    perTestDbs.push(handle);
    const db = handle.db;
    const todayDate = await today(db);
    const summary = await getSummary(db);

    expect(summary.asOf).toBe(todayDate);
    expect(summary.trialBalance).toEqual({
      totalDebitUsdCents: 0,
      totalCreditUsdCents: 0,
      balanced: true,
    });
    expect(summary.assetsUsdCents).toBe(0);
    expect(summary.liabilitiesUsdCents).toBe(0);
    expect(summary.equityAccountsUsdCents).toBe(0);
    expect(summary.currentEarningsUsdCents).toBe(0);
    expect(summary.totalEquityUsdCents).toBe(0);
    expect(summary.balanceCheckUsdCents).toBe(0);
    expect(summary.revenueUsdCents).toBe(0);
    expect(summary.expensesUsdCents).toBe(0);
    expect(summary.netIncomeUsdCents).toBe(0);
    expect(summary.month).toEqual({
      from: `${todayDate.slice(0, 7)}-01`,
      to: todayDate,
      revenueUsdCents: 0,
      expensesUsdCents: 0,
      netIncomeUsdCents: 0,
    });
    expect(summary.cashAndBankUsdCents).toBe(0);
    expect(summary.receivablesUsdCents).toBe(0);
    expect(summary.payablesUsdCents).toBe(0);
    expect(summary.inventoryUsdCents).toBe(0);
    expect(summary.entriesCount).toBe(0);
    expect(summary.recentEntries).toEqual([]);
    expect(summary.systemBalances.length).toBeGreaterThan(0);
    expect(summary.systemBalances.every((row) => row.balanceUsdCents === 0)).toBe(true);

    const trial = await getReport<TrialBalanceReport>(
      db,
      '/api/accounting/reports/trial-balance',
    );
    expect(trial.rows).toEqual([]);
    expect(trial.balanced).toBe(true);
    expect(trial.totals).toEqual({
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 0,
      periodDebitUsdCents: 0,
      periodCreditUsdCents: 0,
      closingDebitUsdCents: 0,
      closingCreditUsdCents: 0,
    });

    const income = await getReport<IncomeStatement>(
      db,
      '/api/accounting/reports/income-statement',
    );
    expect(income.revenue).toEqual([]);
    expect(income.expenses).toEqual([]);
    expect(income.totalRevenueUsdCents).toBe(0);
    expect(income.totalExpensesUsdCents).toBe(0);
    expect(income.costOfGoodsUsdCents).toBe(0);
    expect(income.grossProfitUsdCents).toBe(0);
    expect(income.netIncomeUsdCents).toBe(0);

    const sheet = await getReport<BalanceSheet>(
      db,
      '/api/accounting/reports/balance-sheet',
    );
    expect(sheet.asOf).toBe(todayDate);
    expect(sheet.assets).toEqual([]);
    expect(sheet.liabilities).toEqual([]);
    expect(sheet.equity).toEqual([]);
    expect(sheet.totalAssetsUsdCents).toBe(0);
    expect(sheet.totalLiabilitiesUsdCents).toBe(0);
    expect(sheet.equityAccountsTotalUsdCents).toBe(0);
    expect(sheet.currentEarningsUsdCents).toBe(0);
    expect(sheet.totalEquityUsdCents).toBe(0);
    expect(sheet.balanced).toBe(true);
    expect(sheet.differenceUsdCents).toBe(0);

    const flow = await getReport<CashFlow>(db, '/api/accounting/reports/cash-flow');
    expect(flow.openingCashUsdCents).toBe(0);
    expect(flow.operatingUsdCents).toBe(0);
    expect(flow.investingUsdCents).toBe(0);
    expect(flow.financingUsdCents).toBe(0);
    expect(flow.netChangeUsdCents).toBe(0);
    expect(flow.closingCashUsdCents).toBe(0);
    expect(flow.cashAccounts.map((row) => row.systemKey)).toEqual([
      'cash',
      'shamcash',
      'bank',
      'wallet',
      'safe',
    ]);
    expect(flow.cashAccounts.every((row) => row.balanceUsdCents === 0)).toBe(true);

    const parties = await getReport<PartiesReport>(db, '/api/accounting/reports/parties');
    expect(parties.asOf).toBe(todayDate);
    expect(parties.customers).toEqual([]);
    expect(parties.suppliers).toEqual([]);
    expect(parties.totalReceivableUsdCents).toBe(0);
    expect(parties.totalPayableUsdCents).toBe(0);

    const cashId = await systemAccountId(db, 'cash');
    const ledger = await getReport<LedgerReport>(
      db,
      `/api/accounting/reports/ledger?accountId=${cashId}`,
    );
    expect(ledger.openingBalanceUsdCents).toBe(0);
    expect(ledger.rows).toEqual([]);
    expect(ledger.totals).toEqual({
      debitUsdCents: 0,
      creditUsdCents: 0,
      closingBalanceUsdCents: 0,
    });
  });
});

/* ------------------------------------------------------------------ */
/* Trial balance                                                      */
/* ------------------------------------------------------------------ */

describe('trial balance report', () => {
  it('defaults to the current month and splits opening/period/closing columns', async () => {
    const { db } = scenario;
    const report = await getReport<TrialBalanceReport>(
      db,
      '/api/accounting/reports/trial-balance',
    );
    expect(report.from).toBe(scenario.monthStart);
    expect(report.to).toBe(scenario.todayDate);
    expect(report.rows.map((row) => row.code)).toEqual([
      '1000',
      '1100',
      '1200',
      '1300',
      '1390',
      '2100',
      '3100',
      '3300',
      '4000',
      '4010',
      '5000',
      '5100',
      '5190',
    ]);

    const byCode = new Map(report.rows.map((row) => [row.code, row]));
    expect(byCode.get('1000')).toMatchObject({
      nameEn: 'Cash on hand',
      type: 'asset',
      openingDebitUsdCents: 520000,
      openingCreditUsdCents: 0,
      periodDebitUsdCents: 125000,
      periodCreditUsdCents: 123000,
      closingDebitUsdCents: 522000,
      closingCreditUsdCents: 0,
    });
    expect(byCode.get('3100')).toMatchObject({
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 540000,
      periodDebitUsdCents: 0,
      periodCreditUsdCents: 0,
      closingDebitUsdCents: 0,
      closingCreditUsdCents: 540000,
    });
    expect(byCode.get('4000')).toMatchObject({
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 20000,
      periodDebitUsdCents: 0,
      periodCreditUsdCents: 180000,
      closingDebitUsdCents: 0,
      closingCreditUsdCents: 200000,
    });
    expect(byCode.get('4010')).toMatchObject({
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 0,
      periodDebitUsdCents: 8000,
      periodCreditUsdCents: 0,
      closingDebitUsdCents: 8000,
      closingCreditUsdCents: 0,
    });
    expect(byCode.get('1100')).toMatchObject({
      openingDebitUsdCents: 0,
      periodDebitUsdCents: 80000,
      periodCreditUsdCents: 25000,
      closingDebitUsdCents: 55000,
    });
    expect(byCode.get('1200')).toMatchObject({
      openingDebitUsdCents: 40000,
      periodDebitUsdCents: 30000,
      periodCreditUsdCents: 40000,
      closingDebitUsdCents: 30000,
    });
    expect(byCode.get('2100')).toMatchObject({
      periodDebitUsdCents: 10000,
      periodCreditUsdCents: 30000,
      closingDebitUsdCents: 0,
      closingCreditUsdCents: 20000,
    });
    expect(byCode.get('1390')).toMatchObject({
      periodCreditUsdCents: 5000,
      closingCreditUsdCents: 5000,
    });
    // Accounts with no activity are omitted.
    expect(byCode.has('1010')).toBe(false);
    expect(byCode.has('2200')).toBe(false);

    expect(report.totals).toEqual({
      openingDebitUsdCents: 560000,
      openingCreditUsdCents: 560000,
      periodDebitUsdCents: 403000,
      periodCreditUsdCents: 403000,
      closingDebitUsdCents: 765000,
      closingCreditUsdCents: 765000,
    });
    expect(report.balanced).toBe(true);
  });

  it('honors explicit from/to ranges and validates params', async () => {
    const { db } = scenario;
    const report = await getReport<TrialBalanceReport>(
      db,
      `/api/accounting/reports/trial-balance?from=${scenario.prevDay}&to=${scenario.prevDay}`,
    );
    expect(report.from).toBe(scenario.prevDay);
    expect(report.to).toBe(scenario.prevDay);
    expect(report.rows.map((row) => row.code)).toEqual(['1000', '1200', '3100', '4000']);
    expect(report.totals).toEqual({
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 0,
      periodDebitUsdCents: 560000,
      periodCreditUsdCents: 560000,
      closingDebitUsdCents: 560000,
      closingCreditUsdCents: 560000,
    });
    expect(report.balanced).toBe(true);

    for (const query of [
      '?from=2026-02-30',
      '?to=bad',
      `?from=${scenario.todayDate}&to=${scenario.prevDay}`,
    ]) {
      const response = await getReportResponse(
        db,
        `/api/accounting/reports/trial-balance${query}`,
      );
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }
  });
});

/* ------------------------------------------------------------------ */
/* Ledger                                                             */
/* ------------------------------------------------------------------ */

describe('ledger report', () => {
  it('computes opening balance, running balance, totals and optional party filter', async () => {
    const { db, accountIds, entryIds } = scenario;
    const cash = await getReport<LedgerReport>(
      db,
      `/api/accounting/reports/ledger?accountId=${accountIds.cash}`,
    );
    expect(cash.from).toBe(scenario.monthStart);
    expect(cash.to).toBe(scenario.todayDate);
    expect(cash.account).toEqual({
      id: accountIds.cash,
      code: '1000',
      nameAr: 'النقدية بالدرج',
      nameEn: 'Cash on hand',
      type: 'asset',
      systemKey: 'cash',
    });
    expect(Object.keys(cash.account).sort()).toEqual(
      ['id', 'code', 'nameAr', 'nameEn', 'type', 'systemKey'].sort(),
    );
    expect(cash.openingBalanceUsdCents).toBe(520000);
    expect(cash.rows.map((row) => row.entryId)).toEqual([
      entryIds.M1,
      entryIds.M4,
      entryIds.M6,
      entryIds.M7,
      entryIds.M9,
      entryIds.M10,
      entryIds.M13,
    ]);
    expect(cash.rows.map((row) => row.runningBalanceUsdCents)).toEqual([
      620000, 605000, 595000, 515000, 540000, 530000, 522000,
    ]);
    expect(cash.rows[0]).toMatchObject({
      entryDate: scenario.monthStart,
      description: 'Cash sale',
      sourceType: null,
      sourceRef: null,
      memo: null,
      partyName: null,
      debitUsdCents: 100000,
      creditUsdCents: 0,
    });
    expect(typeof cash.rows[0].entryNo).toBe('string');
    expect(cash.rows[3]).toMatchObject({
      description: 'Buy equipment',
      debitUsdCents: 0,
      creditUsdCents: 80000,
    });
    expect(cash.totals).toEqual({
      debitUsdCents: 125000,
      creditUsdCents: 123000,
      closingBalanceUsdCents: 522000,
    });

    // Party filter filters both opening (zero here) and rows exactly.
    const acme = await getReport<LedgerReport>(
      db,
      `/api/accounting/reports/ledger?accountId=${accountIds.ar}&partyName=Acme`,
    );
    expect(acme.openingBalanceUsdCents).toBe(0);
    expect(acme.rows.map((row) => row.entryId)).toEqual([entryIds.M3, entryIds.M9]);
    expect(acme.rows.map((row) => row.partyName)).toEqual(['Acme', 'Acme']);
    expect(acme.rows.map((row) => row.runningBalanceUsdCents)).toEqual([60000, 35000]);
    expect(acme.totals).toEqual({
      debitUsdCents: 60000,
      creditUsdCents: 25000,
      closingBalanceUsdCents: 35000,
    });

    const arAll = await getReport<LedgerReport>(
      db,
      `/api/accounting/reports/ledger?accountId=${accountIds.ar}`,
    );
    expect(arAll.rows.map((row) => row.entryId)).toEqual([
      entryIds.M3,
      entryIds.M9,
      entryIds.M11,
      entryIds.M12,
    ]);
    expect(arAll.totals.closingBalanceUsdCents).toBe(55000);
    expect(arAll.rows[3].partyName).toBeNull();

    // Missing demand account for another party.
    const nobody = await getReport<LedgerReport>(
      db,
      `/api/accounting/reports/ledger?accountId=${accountIds.ar}&partyName=Nobody`,
    );
    expect(nobody.rows).toEqual([]);
    expect(nobody.totals).toEqual({
      debitUsdCents: 0,
      creditUsdCents: 0,
      closingBalanceUsdCents: 0,
    });
  });

  it('validates accountId and date/party params', async () => {
    const { db } = scenario;
    const missing = await getReportResponse(db, '/api/accounting/reports/ledger');
    expect(missing.status).toBe(422);
    expect((await errorOf(missing)).code).toBe('VALIDATION_ERROR');

    for (const query of ['?accountId=abc', '?accountId=0', '?accountId=-1']) {
      const response = await getReportResponse(db, `/api/accounting/reports/ledger${query}`);
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }

    const notFound = await getReportResponse(
      db,
      '/api/accounting/reports/ledger?accountId=999999',
    );
    expect(notFound.status).toBe(404);
    expect((await errorOf(notFound)).code).toBe('ACCOUNT_NOT_FOUND');

    const badRange = await getReportResponse(
      db,
      `/api/accounting/reports/ledger?accountId=${scenario.accountIds.cash}&from=${scenario.todayDate}&to=${scenario.prevDay}`,
    );
    expect(badRange.status).toBe(422);
    expect((await errorOf(badRange)).code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------------------ */
/* Income statement                                                   */
/* ------------------------------------------------------------------ */

describe('income statement report', () => {
  it('lists revenue and expense rows with contra revenue and COGS math', async () => {
    const { db } = scenario;
    const report = await getReport<IncomeStatement>(
      db,
      '/api/accounting/reports/income-statement',
    );
    expect(report.from).toBe(scenario.monthStart);
    expect(report.to).toBe(scenario.todayDate);
    expect(report.revenue.map((row) => row.code)).toEqual(['4000', '4010']);
    expect(report.revenue[0]).toMatchObject({
      nameEn: 'Sales revenue',
      nameAr: 'إيرادات المبيعات',
      amountUsdCents: 180000,
    });
    expect(report.revenue[1]).toMatchObject({
      nameEn: 'Sales returns',
      amountUsdCents: -8000,
    });
    expect(report.totalRevenueUsdCents).toBe(172000);
    expect(report.expenses.map((row) => row.code)).toEqual(['5000', '5100', '5190']);
    expect(report.expenses.map((row) => row.amountUsdCents)).toEqual([40000, 15000, 5000]);
    expect(report.expenses[0].nameEn).toBe('Cost of goods sold');
    expect(report.totalExpensesUsdCents).toBe(60000);
    expect(report.costOfGoodsUsdCents).toBe(40000);
    expect(report.grossProfitUsdCents).toBe(132000);
    expect(report.netIncomeUsdCents).toBe(112000);
  });

  it('honors explicit date ranges', async () => {
    const { db } = scenario;
    const report = await getReport<IncomeStatement>(
      db,
      `/api/accounting/reports/income-statement?from=${scenario.prevDay}&to=${scenario.prevDay}`,
    );
    expect(report.revenue.map((row) => ({ code: row.code, amount: row.amountUsdCents }))).toEqual([
      { code: '4000', amount: 20000 },
    ]);
    expect(report.expenses).toEqual([]);
    expect(report.totalRevenueUsdCents).toBe(20000);
    expect(report.totalExpensesUsdCents).toBe(0);
    expect(report.costOfGoodsUsdCents).toBe(0);
    expect(report.grossProfitUsdCents).toBe(20000);
    expect(report.netIncomeUsdCents).toBe(20000);

    const bad = await getReportResponse(
      db,
      '/api/accounting/reports/income-statement?from=bad',
    );
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------------------ */
/* Balance sheet                                                      */
/* ------------------------------------------------------------------ */

describe('balance sheet report', () => {
  it('balances assets against liabilities plus equity including current earnings', async () => {
    const { db } = scenario;
    const report = await getReport<BalanceSheet>(
      db,
      '/api/accounting/reports/balance-sheet',
    );
    expect(report.asOf).toBe(scenario.todayDate);
    expect(report.assets.map((row) => [row.code, row.amountUsdCents])).toEqual([
      ['1000', 522000],
      ['1100', 55000],
      ['1200', 30000],
      ['1300', 80000],
      ['1390', -5000],
    ]);
    expect(report.totalAssetsUsdCents).toBe(682000);
    expect(report.liabilities.map((row) => [row.code, row.amountUsdCents])).toEqual([
      ['2100', 20000],
    ]);
    expect(report.totalLiabilitiesUsdCents).toBe(20000);
    expect(report.equity.map((row) => [row.code, row.amountUsdCents])).toEqual([
      ['3100', 540000],
      ['3300', -10000],
    ]);
    expect(report.equityAccountsTotalUsdCents).toBe(530000);
    expect(report.currentEarningsUsdCents).toBe(132000);
    expect(report.totalEquityUsdCents).toBe(662000);
    expect(report.balanced).toBe(true);
    expect(report.differenceUsdCents).toBe(0);
  });

  it('supports asOf in the past and validates asOf', async () => {
    const { db } = scenario;
    const report = await getReport<BalanceSheet>(
      db,
      `/api/accounting/reports/balance-sheet?asOf=${scenario.prevDay}`,
    );
    expect(report.asOf).toBe(scenario.prevDay);
    expect(report.assets.map((row) => [row.code, row.amountUsdCents])).toEqual([
      ['1000', 520000],
      ['1200', 40000],
    ]);
    expect(report.totalAssetsUsdCents).toBe(560000);
    expect(report.liabilities).toEqual([]);
    expect(report.totalLiabilitiesUsdCents).toBe(0);
    expect(report.equity.map((row) => [row.code, row.amountUsdCents])).toEqual([['3100', 540000]]);
    expect(report.equityAccountsTotalUsdCents).toBe(540000);
    expect(report.currentEarningsUsdCents).toBe(20000);
    expect(report.totalEquityUsdCents).toBe(560000);
    expect(report.balanced).toBe(true);
    expect(report.differenceUsdCents).toBe(0);

    const bad = await getReportResponse(
      db,
      '/api/accounting/reports/balance-sheet?asOf=2026-02-30',
    );
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------------------ */
/* Cash flow                                                          */
/* ------------------------------------------------------------------ */

describe('cash flow report', () => {
  it('classifies operating, investing and financing entries and reconciles closing cash', async () => {
    const { db } = scenario;
    const report = await getReport<CashFlow>(db, '/api/accounting/reports/cash-flow');
    expect(report.from).toBe(scenario.monthStart);
    expect(report.to).toBe(scenario.todayDate);
    expect(report.openingCashUsdCents).toBe(520000);
    expect(report.operatingUsdCents).toBe(92000);
    expect(report.investingUsdCents).toBe(-80000);
    expect(report.financingUsdCents).toBe(-10000);
    expect(report.netChangeUsdCents).toBe(2000);
    expect(report.closingCashUsdCents).toBe(522000);

    expect(report.cashAccounts.map((row) => [row.code, row.systemKey])).toEqual([
      ['1000', 'cash'],
      ['1010', 'shamcash'],
      ['1020', 'bank'],
      ['1030', 'wallet'],
      ['1040', 'safe'],
    ]);
    expect(report.cashAccounts.map((row) => row.balanceUsdCents)).toEqual([
      522000, 0, 0, 0, 0,
    ]);
    expect(report.cashAccounts[0]).toMatchObject({
      accountId: scenario.accountIds.cash,
      nameAr: 'النقدية بالدرج',
      nameEn: 'Cash on hand',
    });
    const sumBalances = report.cashAccounts.reduce(
      (sum, row) => sum + row.balanceUsdCents,
      0,
    );
    expect(sumBalances).toBe(report.closingCashUsdCents);
  });

  it('computes a previous-period cash flow with zero opening cash', async () => {
    const { db } = scenario;
    const report = await getReport<CashFlow>(
      db,
      `/api/accounting/reports/cash-flow?from=${scenario.prevDay}&to=${scenario.prevDay}`,
    );
    expect(report.openingCashUsdCents).toBe(0);
    expect(report.operatingUsdCents).toBe(20000);
    expect(report.investingUsdCents).toBe(0);
    expect(report.financingUsdCents).toBe(500000);
    expect(report.netChangeUsdCents).toBe(520000);
    expect(report.closingCashUsdCents).toBe(520000);
    expect(report.cashAccounts.map((row) => row.balanceUsdCents)).toEqual([
      520000, 0, 0, 0, 0,
    ]);

    const bad = await getReportResponse(
      db,
      `/api/accounting/reports/cash-flow?from=${scenario.todayDate}&to=${scenario.prevDay}`,
    );
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------------------ */
/* Parties                                                            */
/* ------------------------------------------------------------------ */

describe('parties (receivables / payables) report', () => {
  it('groups customer and supplier balances by party name including null parties', async () => {
    const { db } = scenario;
    const report = await getReport<PartiesReport>(db, '/api/accounting/reports/parties');
    expect(report.asOf).toBe(scenario.todayDate);
    expect(report.customers).toEqual([
      {
        partyName: 'Acme',
        debitUsdCents: 60000,
        creditUsdCents: 25000,
        balanceUsdCents: 35000,
      },
      {
        partyName: 'Beta',
        debitUsdCents: 15000,
        creditUsdCents: 0,
        balanceUsdCents: 15000,
      },
      {
        partyName: null,
        debitUsdCents: 5000,
        creditUsdCents: 0,
        balanceUsdCents: 5000,
      },
    ]);
    expect(report.totalReceivableUsdCents).toBe(55000);
    expect(report.suppliers).toEqual([
      {
        partyName: 'SupplierX',
        debitUsdCents: 10000,
        creditUsdCents: 30000,
        balanceUsdCents: 20000,
      },
    ]);
    expect(report.totalPayableUsdCents).toBe(20000);
    for (const row of [...report.customers, ...report.suppliers]) {
      expect(Object.keys(row).sort()).toEqual(
        ['partyName', 'debitUsdCents', 'creditUsdCents', 'balanceUsdCents'].sort(),
      );
    }
  });

  it('filters by type while keeping both arrays and validates type', async () => {
    const { db } = scenario;
    const customerOnly = await getReport<PartiesReport>(
      db,
      '/api/accounting/reports/parties?type=customer',
    );
    expect(customerOnly.customers).toHaveLength(3);
    expect(customerOnly.suppliers).toEqual([]);
    expect(customerOnly.totalReceivableUsdCents).toBe(55000);
    expect(customerOnly.totalPayableUsdCents).toBe(0);

    const supplierOnly = await getReport<PartiesReport>(
      db,
      '/api/accounting/reports/parties?type=supplier',
    );
    expect(supplierOnly.customers).toEqual([]);
    expect(supplierOnly.suppliers).toHaveLength(1);
    expect(supplierOnly.totalReceivableUsdCents).toBe(0);
    expect(supplierOnly.totalPayableUsdCents).toBe(20000);

    const all = await getReport<PartiesReport>(db, '/api/accounting/reports/parties?type=all');
    expect(all.customers).toHaveLength(3);
    expect(all.suppliers).toHaveLength(1);

    const bad = await getReportResponse(db, '/api/accounting/reports/parties?type=vendor');
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------------------ */
/* Dispatcher + validation + sync                                     */
/* ------------------------------------------------------------------ */

describe('reports dispatcher, validation and sync', () => {
  it('returns 404 NOT_FOUND for unknown report paths', async () => {
    const { db } = scenario;
    for (const path of [
      '/api/accounting/reports',
      '/api/accounting/reports/',
      '/api/accounting/reports/unknown',
      '/api/accounting/reports/trial-balance/extra',
      '/api/accounting/other',
    ]) {
      const response = await getReportResponse(db, path);
      expect(response.status).toBe(404);
      expect((await errorOf(response)).code).toBe('NOT_FOUND');
    }
  });

  it('validates summary asOf', async () => {
    const { db } = scenario;
    const response = await reportsApi.onRequestSummary(
      ctx(db, getReq(`${BASE}/api/accounting/summary?asOf=not-a-date`)),
    );
    expect(response.status).toBe(422);
    expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
  });

  it('syncs and reports entry counts (empty DB and after manual entries)', async () => {
    const handle = await createMigratedDb();
    perTestDbs.push(handle);
    const db = handle.db;
    const syncUrl = `${BASE}/api/accounting/sync`;

    const first = await reportsApi.onRequestSync(
      ctx(db, new Request(syncUrl, { method: 'POST' })),
    );
    expect(first.status).toBe(200);
    const firstBody = await readJson<{
      ok: boolean;
      posted: number;
      skipped: number;
      entriesCount: number;
    }>(first);
    expect(Object.keys(firstBody).sort()).toEqual(
      ['ok', 'posted', 'skipped', 'entriesCount'].sort(),
    );
    expect(firstBody.ok).toBe(true);
    expect(firstBody.posted).toBe(0);
    expect(firstBody.skipped).toBe(0);
    expect(firstBody.entriesCount).toBe(0);

    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');
    const todayDate = await today(db);
    await postEntry(db, todayDate, 'Sync manual entry', [
      { accountId: cashId, debitUsdCents: 1200 },
      { accountId: capitalId, creditUsdCents: 1200 },
    ]);

    const second = await reportsApi.onRequestSync(
      ctx(db, new Request(syncUrl, { method: 'POST' })),
    );
    expect(second.status).toBe(200);
    const secondBody = await readJson<{
      ok: boolean;
      posted: number;
      skipped: number;
      entriesCount: number;
    }>(second);
    expect(secondBody.ok).toBe(true);
    expect(secondBody.posted).toBe(0);
    expect(secondBody.skipped).toBe(0);
    expect(secondBody.entriesCount).toBe(1);

    const auditRows = await db
      .prepare("SELECT action FROM audit_log WHERE action = 'accounting.sync'")
      .bind()
      .all<{ action: string }>();
    expect(auditRows.results).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* Reversal exclusion from reports                                    */
/* ------------------------------------------------------------------ */

describe('reversal exclusion in reports', () => {
  it('reversed entries and their reversal lines net to zero across all reports', async () => {
    const handle = await createMigratedDb();
    perTestDbs.push(handle);
    const db = handle.db;
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');
    const arId = await systemAccountId(db, 'ar');
    const revenueId = await systemAccountId(db, 'sales_revenue');

    const capitalEntry = await postEntry(db, todayDate, 'Capital to reverse', [
      { accountId: cashId, debitUsdCents: 10000 },
      { accountId: capitalId, creditUsdCents: 10000 },
    ]);
    await postEntry(db, todayDate, 'Credit sale stays', [
      { accountId: arId, debitUsdCents: 5000, partyType: 'customer', partyName: 'X' },
      { accountId: revenueId, creditUsdCents: 5000 },
    ]);
    await postEntry(db, todayDate, 'Cash sale stays', [
      { accountId: cashId, debitUsdCents: 3000 },
      { accountId: revenueId, creditUsdCents: 3000 },
    ]);

    const reverseResponse = await journalApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/journal/${capitalEntry}/reverse`, {
          reason: 'wrong entry',
        }),
      ),
    );
    expect(reverseResponse.status).toBe(201);
    const reversal = await readJson<JournalEntryDto>(reverseResponse);
    expect(reversal.isReversal).toBe(true);

    // Summary: only the credit sale (5000) and cash sale (3000) remain.
    const summary = await getSummary(db);
    expect(summary.cashAndBankUsdCents).toBe(3000);
    expect(summary.receivablesUsdCents).toBe(5000);
    expect(summary.equityAccountsUsdCents).toBe(0);
    expect(summary.assetsUsdCents).toBe(8000);
    expect(summary.liabilitiesUsdCents).toBe(0);
    expect(summary.revenueUsdCents).toBe(8000);
    expect(summary.expensesUsdCents).toBe(0);
    expect(summary.netIncomeUsdCents).toBe(8000);
    expect(summary.currentEarningsUsdCents).toBe(8000);
    expect(summary.totalEquityUsdCents).toBe(8000);
    expect(summary.balanceCheckUsdCents).toBe(0);
    expect(summary.trialBalance).toEqual({
      totalDebitUsdCents: 8000,
      totalCreditUsdCents: 8000,
      balanced: true,
    });
    expect(summary.entriesCount).toBe(2);
    expect(summary.recentEntries.every((entry) => !entry.isReversal)).toBe(true);
    const systemByKey = new Map(summary.systemBalances.map((row) => [row.systemKey, row]));
    expect(systemByKey.get('cash')?.balanceUsdCents).toBe(3000);
    expect(systemByKey.get('capital')?.balanceUsdCents).toBe(0);
    expect(systemByKey.get('ar')?.balanceUsdCents).toBe(5000);
    expect(systemByKey.get('sales_revenue')?.balanceUsdCents).toBe(-8000);

    // Account balances also net to zero for the reversed cash/capital lines.
    const accountsResponse = await accountsApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/accounts`)),
    );
    expect(accountsResponse.status).toBe(200);
    const accounts = await readJson<
      Array<{
        id: number;
        debitUsdCents: number;
        creditUsdCents: number;
        balanceUsdCents: number;
      }>
    >(accountsResponse);
    const cashAccount = accounts.find((account) => account.id === cashId);
    const capitalAccount = accounts.find((account) => account.id === capitalId);
    expect(cashAccount?.debitUsdCents).toBe(3000);
    expect(cashAccount?.creditUsdCents).toBe(0);
    expect(cashAccount?.balanceUsdCents).toBe(3000);
    expect(capitalAccount?.debitUsdCents).toBe(0);
    expect(capitalAccount?.creditUsdCents).toBe(0);
    expect(capitalAccount?.balanceUsdCents).toBe(0);

    // Ledger excludes both the voided original and its reversal entry.
    const cashLedger = await getReport<LedgerReport>(
      db,
      `/api/accounting/reports/ledger?accountId=${cashId}`,
    );
    expect(cashLedger.openingBalanceUsdCents).toBe(0);
    expect(cashLedger.rows).toHaveLength(1);
    expect(cashLedger.rows[0]).toMatchObject({
      description: 'Cash sale stays',
      debitUsdCents: 3000,
      creditUsdCents: 0,
      runningBalanceUsdCents: 3000,
    });
    expect(cashLedger.totals).toEqual({
      debitUsdCents: 3000,
      creditUsdCents: 0,
      closingBalanceUsdCents: 3000,
    });

    const trial = await getReport<TrialBalanceReport>(
      db,
      '/api/accounting/reports/trial-balance',
    );
    expect(trial.rows.map((row) => row.code)).toEqual(['1000', '1100', '4000']);
    expect(trial.totals.closingDebitUsdCents).toBe(8000);
    expect(trial.totals.closingCreditUsdCents).toBe(8000);
    expect(trial.balanced).toBe(true);

    const income = await getReport<IncomeStatement>(
      db,
      '/api/accounting/reports/income-statement',
    );
    expect(income.revenue.map((row) => [row.code, row.amountUsdCents])).toEqual([
      ['4000', 8000],
    ]);
    expect(income.totalRevenueUsdCents).toBe(8000);
    expect(income.netIncomeUsdCents).toBe(8000);

    const sheet = await getReport<BalanceSheet>(
      db,
      '/api/accounting/reports/balance-sheet',
    );
    expect(sheet.assets.map((row) => [row.code, row.amountUsdCents])).toEqual([
      ['1000', 3000],
      ['1100', 5000],
    ]);
    expect(sheet.totalAssetsUsdCents).toBe(8000);
    expect(sheet.liabilities).toEqual([]);
    expect(sheet.equity).toEqual([]);
    expect(sheet.equityAccountsTotalUsdCents).toBe(0);
    expect(sheet.currentEarningsUsdCents).toBe(8000);
    expect(sheet.totalEquityUsdCents).toBe(8000);
    expect(sheet.balanced).toBe(true);
    expect(sheet.differenceUsdCents).toBe(0);

    const flow = await getReport<CashFlow>(db, '/api/accounting/reports/cash-flow');
    expect(flow.openingCashUsdCents).toBe(0);
    expect(flow.operatingUsdCents).toBe(3000);
    expect(flow.investingUsdCents).toBe(0);
    expect(flow.financingUsdCents).toBe(0);
    expect(flow.netChangeUsdCents).toBe(3000);
    expect(flow.closingCashUsdCents).toBe(3000);
    expect(flow.cashAccounts[0].balanceUsdCents).toBe(3000);

    const parties = await getReport<PartiesReport>(db, '/api/accounting/reports/parties');
    expect(parties.customers).toEqual([
      {
        partyName: 'X',
        debitUsdCents: 5000,
        creditUsdCents: 0,
        balanceUsdCents: 5000,
      },
    ]);
    expect(parties.totalReceivableUsdCents).toBe(5000);
  });
});

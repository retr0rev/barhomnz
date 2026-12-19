import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiRequestError, accountingApi } from '../../src/lib/api'
import type {
  AccountDto,
  AccountInput,
  AccountPatchInput,
  AccountingSummaryDto,
  BalanceSheetReportDto,
  CashFlowReportDto,
  ChequeDto,
  ChequeInput,
  ChequeStatusInput,
  DepreciateResultDto,
  FixedAssetDto,
  FixedAssetInput,
  IncomeStatementReportDto,
  JournalEntryDto,
  JournalEntryInput,
  LedgerReportDto,
  PartiesReportDto,
  TrialBalanceReportDto,
} from '../../src/lib/api'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function mockFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => jsonResponse(body, status))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function callOf(fetchMock: ReturnType<typeof vi.fn>, index = 0) {
  const call = fetchMock.mock.calls[index] as unknown as [string, RequestInit?]
  const init = call[1] ?? {}
  return {
    url: String(call[0]),
    method: init.method ?? 'GET',
    body: init.body,
    headers: init.headers,
    init,
  }
}

function expectJsonBody(body: BodyInit | null | undefined, expected: unknown): void {
  expect(JSON.parse(String(body))).toEqual(expected)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const entryFixture: JournalEntryDto = {
  id: 11,
  entryNo: 'JE-20261219-000011',
  entryDate: '2026-12-19',
  description: 'Opening cash balance',
  note: null,
  sourceType: null,
  sourceId: null,
  sourceRef: null,
  reversesEntryId: null,
  voidedByEntryId: null,
  voided: false,
  isReversal: false,
  createdBy: 'owner',
  createdAt: '2026-12-19T08:00:00Z',
  totalDebitUsdCents: 10000,
  totalCreditUsdCents: 10000,
  lines: [
    {
      id: 1,
      entryId: 11,
      accountId: 1,
      accountCode: '1000',
      accountNameAr: 'النقدية بالدرج',
      accountNameEn: 'Cash on hand',
      accountType: 'asset',
      debitUsdCents: 10000,
      creditUsdCents: 0,
      memo: null,
      partyType: null,
      partyId: null,
      partyName: null,
      currency: null,
      amountMinor: null,
    },
    {
      id: 2,
      entryId: 11,
      accountId: 14,
      accountCode: '3900',
      accountNameAr: 'الأرصدة الافتتاحية',
      accountNameEn: 'Opening balance equity',
      accountType: 'equity',
      debitUsdCents: 0,
      creditUsdCents: 10000,
      memo: null,
      partyType: null,
      partyId: null,
      partyName: null,
      currency: null,
      amountMinor: null,
    },
  ],
}

const accountFixture: AccountDto = {
  id: 1,
  code: '1000',
  nameAr: 'النقدية بالدرج',
  nameEn: 'Cash on hand',
  type: 'asset',
  parentId: null,
  systemKey: 'cash',
  isSystem: true,
  active: true,
  note: null,
  debitUsdCents: 10000,
  creditUsdCents: 2500,
  balanceUsdCents: 7500,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}

const summaryFixture: AccountingSummaryDto = {
  asOf: '2026-12-19',
  currency: 'USD',
  trialBalance: { totalDebitUsdCents: 15000, totalCreditUsdCents: 15000, balanced: true },
  assetsUsdCents: 12000,
  liabilitiesUsdCents: 2000,
  equityAccountsUsdCents: 5000,
  currentEarningsUsdCents: 5000,
  totalEquityUsdCents: 10000,
  balanceCheckUsdCents: 0,
  revenueUsdCents: 8000,
  expensesUsdCents: 3000,
  netIncomeUsdCents: 5000,
  month: {
    from: '2026-12-01',
    to: '2026-12-19',
    revenueUsdCents: 8000,
    expensesUsdCents: 3000,
    netIncomeUsdCents: 5000,
  },
  cashAndBankUsdCents: 9000,
  receivablesUsdCents: 1000,
  payablesUsdCents: 2000,
  inventoryUsdCents: 2000,
  entriesCount: 4,
  accountsCount: 33,
  activeAccountsCount: 31,
  recentEntries: [entryFixture],
  systemBalances: [
    {
      systemKey: 'cash',
      accountId: 1,
      code: '1000',
      nameAr: 'النقدية بالدرج',
      nameEn: 'Cash on hand',
      balanceUsdCents: 9000,
    },
  ],
}

const trialBalanceFixture: TrialBalanceReportDto = {
  from: '2026-12-01',
  to: '2026-12-31',
  rows: [
    {
      accountId: 1,
      code: '1000',
      nameAr: 'النقدية بالدرج',
      nameEn: 'Cash on hand',
      type: 'asset',
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 0,
      periodDebitUsdCents: 10000,
      periodCreditUsdCents: 2500,
      closingDebitUsdCents: 7500,
      closingCreditUsdCents: 0,
    },
  ],
  totals: {
    openingDebitUsdCents: 0,
    openingCreditUsdCents: 0,
    periodDebitUsdCents: 10000,
    periodCreditUsdCents: 10000,
    closingDebitUsdCents: 7500,
    closingCreditUsdCents: 7500,
  },
  balanced: true,
}

const ledgerFixture: LedgerReportDto = {
  account: {
    id: 1,
    code: '1000',
    nameAr: 'النقدية بالدرج',
    nameEn: 'Cash on hand',
    type: 'asset',
    systemKey: 'cash',
  },
  from: '2026-12-01',
  to: '2026-12-31',
  openingBalanceUsdCents: 0,
  rows: [
    {
      entryId: 11,
      entryNo: 'JE-20261219-000011',
      entryDate: '2026-12-19',
      description: 'Opening cash balance',
      sourceType: null,
      sourceRef: null,
      memo: null,
      partyName: null,
      debitUsdCents: 10000,
      creditUsdCents: 0,
      runningBalanceUsdCents: 10000,
    },
  ],
  totals: { debitUsdCents: 10000, creditUsdCents: 0, closingBalanceUsdCents: 10000 },
}

const incomeFixture: IncomeStatementReportDto = {
  from: '2026-12-01',
  to: '2026-12-31',
  revenue: [
    {
      accountId: 18,
      code: '4000',
      nameAr: 'إيرادات المبيعات',
      nameEn: 'Sales revenue',
      amountUsdCents: 8000,
    },
  ],
  totalRevenueUsdCents: 8000,
  expenses: [
    {
      accountId: 22,
      code: '5000',
      nameAr: 'تكلفة المبيعات',
      nameEn: 'Cost of goods sold',
      amountUsdCents: 3000,
    },
  ],
  totalExpensesUsdCents: 3000,
  costOfGoodsUsdCents: 3000,
  grossProfitUsdCents: 5000,
  netIncomeUsdCents: 5000,
}

const balanceSheetFixture: BalanceSheetReportDto = {
  asOf: '2026-12-19',
  assets: [
    {
      accountId: 1,
      code: '1000',
      nameAr: 'النقدية بالدرج',
      nameEn: 'Cash on hand',
      amountUsdCents: 9000,
    },
  ],
  totalAssetsUsdCents: 12000,
  liabilities: [
    {
      accountId: 11,
      code: '2100',
      nameAr: 'الذمم الدائنة (الموردون)',
      nameEn: 'Accounts payable',
      amountUsdCents: 2000,
    },
  ],
  totalLiabilitiesUsdCents: 2000,
  equity: [
    {
      accountId: 14,
      code: '3100',
      nameAr: 'رأس المال',
      nameEn: 'Capital',
      amountUsdCents: 5000,
    },
  ],
  equityAccountsTotalUsdCents: 5000,
  currentEarningsUsdCents: 5000,
  totalEquityUsdCents: 10000,
  balanced: true,
  differenceUsdCents: 0,
}

const cashFlowFixture: CashFlowReportDto = {
  from: '2026-12-01',
  to: '2026-12-31',
  openingCashUsdCents: 0,
  operatingUsdCents: 6000,
  investingUsdCents: -1000,
  financingUsdCents: 4000,
  netChangeUsdCents: 9000,
  closingCashUsdCents: 9000,
  cashAccounts: [
    {
      accountId: 1,
      systemKey: 'cash',
      code: '1000',
      nameAr: 'النقدية بالدرج',
      nameEn: 'Cash on hand',
      balanceUsdCents: 9000,
    },
  ],
}

const partiesFixture: PartiesReportDto = {
  asOf: '2026-12-19',
  customers: [{ partyName: 'أحمد', debitUsdCents: 5000, creditUsdCents: 1000, balanceUsdCents: 4000 }],
  suppliers: [
    { partyName: 'شركة النور', debitUsdCents: 500, creditUsdCents: 2500, balanceUsdCents: 2000 },
  ],
  totalReceivableUsdCents: 4000,
  totalPayableUsdCents: 2000,
}

const chequeFixture: ChequeDto = {
  id: 5,
  chequeNo: 'CH-100',
  direction: 'incoming',
  partyType: 'customer',
  partyName: 'أحمد',
  bankName: 'Bank',
  currency: 'USD',
  amountMinor: 10000,
  amountUsdCents: 10000,
  dueDate: '2026-12-25',
  issueDate: '2026-12-01',
  status: 'pending',
  notes: null,
  reference: 'INV-1',
  createdBy: 'owner',
  clearedAt: null,
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  isOverdue: false,
}

const assetFixture: FixedAssetDto = {
  id: 3,
  code: 'FA-1',
  nameAr: 'لابتوب',
  nameEn: 'Laptop',
  category: 'Electronics',
  purchaseDate: '2026-01-15',
  costUsdCents: 120000,
  salvageUsdCents: 0,
  usefulLifeMonths: 24,
  monthlyDepreciationUsdCents: 5000,
  accumulatedDepreciationUsdCents: 10000,
  netBookValueUsdCents: 110000,
  fundingAccountId: 1,
  fundingAccountCode: '1000',
  fundingAccountNameAr: 'النقدية بالدرج',
  fundingAccountNameEn: 'Cash on hand',
  status: 'active',
  notes: null,
  createdBy: 'owner',
  createdAt: '2026-01-15T09:00:00Z',
  updatedAt: '2026-02-28T09:00:00Z',
  depreciations: [
    {
      id: 1,
      period: '2026-01',
      amountUsdCents: 5000,
      journalEntryId: 21,
      createdAt: '2026-01-31T23:59:59Z',
    },
  ],
}

const depreciateFixture: DepreciateResultDto = {
  period: '2026-12',
  periodEndDate: '2026-12-31',
  processed: [
    {
      assetId: 3,
      amountUsdCents: 5000,
      depreciationId: 2,
      journalEntryId: 31,
      entryNo: 'JE-20261231-000031',
    },
  ],
  skipped: [{ assetId: 4, reason: 'FULLY_DEPRECIATED' }],
}

describe('accountingApi summary & sync', () => {
  it('summary() GETs /accounting/summary without a query and returns the parsed DTO', async () => {
    const fetchMock = mockFetch(summaryFixture)
    const result = await accountingApi.summary()

    expect(result).toEqual(summaryFixture)
    expect(result.recentEntries[0].lines[0].accountCode).toBe('1000')
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/summary')
    expect(call.method).toBe('GET')
    expect(call.body).toBeUndefined()
    expect(call.headers).toBeUndefined()
    expect(call.init.credentials).toBe('same-origin')
  })

  it('summary(asOf) sends asOf and omits an empty one', async () => {
    const fetchMock = mockFetch(summaryFixture)
    await accountingApi.summary('2026-12-19')
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/summary?asOf=2026-12-19')
    await accountingApi.summary('')
    expect(callOf(fetchMock, 1).url).toBe('/api/accounting/summary')
  })

  it('sync() POSTs JSON to /accounting/sync and returns the counts', async () => {
    const payload = { ok: true, posted: 2, skipped: 1, entriesCount: 7 }
    const fetchMock = mockFetch(payload)
    const result = await accountingApi.sync()

    expect(result).toEqual(payload)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/sync')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, {})
  })
})

describe('accountingApi.accounts', () => {
  it('list() GETs /accounting/accounts without a query and returns rows', async () => {
    const fetchMock = mockFetch([accountFixture])
    const rows = await accountingApi.accounts.list()

    expect(rows).toEqual([accountFixture])
    expect(callOf(fetchMock).url).toBe('/api/accounting/accounts')
  })

  it('list({active}) sends only the active filter and tolerates malformed bodies', async () => {
    const fetchMock = mockFetch([accountFixture])
    await accountingApi.accounts.list({ active: '1' })
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/accounts?active=1')
    await accountingApi.accounts.list({ active: '0' })
    expect(callOf(fetchMock, 1).url).toBe('/api/accounting/accounts?active=0')
    await accountingApi.accounts.list({ active: 'all' })
    expect(callOf(fetchMock, 2).url).toBe('/api/accounting/accounts?active=all')

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ unexpected: true })))
    await expect(accountingApi.accounts.list()).resolves.toEqual([])
  })

  it('create() POSTs AccountInput and returns the created DTO', async () => {
    const input: AccountInput = {
      code: '5300',
      nameAr: 'مصروف جديد',
      nameEn: 'New expense',
      type: 'expense',
      parentId: null,
      note: 'x',
      active: true,
    }
    const created: AccountDto = {
      ...accountFixture,
      id: 40,
      code: '5300',
      nameAr: input.nameAr,
      nameEn: input.nameEn,
      type: 'expense',
      systemKey: null,
      isSystem: false,
      note: 'x',
      debitUsdCents: 0,
      creditUsdCents: 0,
      balanceUsdCents: 0,
    }
    const fetchMock = mockFetch(created)
    const result = await accountingApi.accounts.create(input)

    expect(result).toEqual(created)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/accounts')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, input)
  })

  it('update() PATCHes /accounting/accounts/:id', async () => {
    const patch: AccountPatchInput = { nameEn: 'Cash drawer', active: false }
    const updated: AccountDto = { ...accountFixture, nameEn: 'Cash drawer', active: false }
    const fetchMock = mockFetch(updated)
    const result = await accountingApi.accounts.update(1, patch)

    expect(result).toEqual(updated)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/accounts/1')
    expect(call.method).toBe('PATCH')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, patch)
  })

  it('remove() DELETEs /accounting/accounts/:id', async () => {
    const fetchMock = mockFetch({ deleted: 1 })
    await expect(accountingApi.accounts.remove(1)).resolves.toEqual({ deleted: 1 })
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/accounts/1')
    expect(call.method).toBe('DELETE')
  })
})

describe('accountingApi.journal', () => {
  it('list() GETs /accounting/journal without a query and normalizes the envelope', async () => {
    const fetchMock = mockFetch({ total: 1, limit: 100, offset: 0, entries: [entryFixture] })
    const result = await accountingApi.journal.list()

    expect(result).toEqual({ total: 1, limit: 100, offset: 0, entries: [entryFixture] })
    expect(result.entries[0].lines).toHaveLength(2)
    expect(callOf(fetchMock).url).toBe('/api/accounting/journal')

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({})))
    await expect(accountingApi.journal.list()).resolves.toEqual({
      total: 0,
      limit: 0,
      offset: 0,
      entries: [],
    })
  })

  it('list(params) encodes filters, trims q, and omits empty/undefined params', async () => {
    const fetchMock = mockFetch({ total: 1, limit: 50, offset: 100, entries: [entryFixture] })
    const result = await accountingApi.journal.list({
      from: '2026-12-01',
      to: '2026-12-31',
      accountId: 1,
      sourceType: 'sale',
      q: '  JE 1/2&x  ',
      limit: 50,
      offset: 100,
    })

    expect(result).toEqual({ total: 1, limit: 50, offset: 100, entries: [entryFixture] })
    const call = callOf(fetchMock)
    const parsed = new URL(call.url, 'http://localhost')
    expect(parsed.pathname).toBe('/api/accounting/journal')
    expect(parsed.searchParams.get('from')).toBe('2026-12-01')
    expect(parsed.searchParams.get('to')).toBe('2026-12-31')
    expect(parsed.searchParams.get('accountId')).toBe('1')
    expect(parsed.searchParams.get('sourceType')).toBe('sale')
    expect(parsed.searchParams.get('q')).toBe('JE 1/2&x')
    expect(call.url).toContain('q=JE+1%2F2%26x')
    expect(parsed.searchParams.get('limit')).toBe('50')
    expect(parsed.searchParams.get('offset')).toBe('100')

    await accountingApi.journal.list({
      from: '',
      to: undefined,
      sourceType: '',
      q: '   ',
      limit: undefined,
      offset: 0,
    })
    expect(callOf(fetchMock, 1).url).toBe('/api/accounting/journal?offset=0')
  })

  it('get() GETs /accounting/journal/:id', async () => {
    const fetchMock = mockFetch(entryFixture)
    const result = await accountingApi.journal.get(11)

    expect(result).toEqual(entryFixture)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/journal/11')
    expect(call.method).toBe('GET')
    expect(call.body).toBeUndefined()
  })

  it('create() POSTs a manual JournalEntryInput', async () => {
    const input: JournalEntryInput = {
      entryDate: '2026-12-19',
      description: 'Manual entry',
      note: 'memo',
      lines: [
        { accountId: 1, debitUsdCents: 500, memo: 'in' },
        { accountId: 14, creditUsdCents: 500 },
      ],
    }
    const fetchMock = mockFetch(entryFixture)
    const result = await accountingApi.journal.create(input)

    expect(result).toEqual(entryFixture)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/journal')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, input)
  })

  it('reverse() POSTs JSON to /accounting/journal/:id/reverse', async () => {
    const reversal: JournalEntryDto = {
      ...entryFixture,
      id: 12,
      entryNo: 'JE-20261220-000012',
      entryDate: '2026-12-20',
      description: 'Reversal',
      sourceType: 'reversal',
      sourceId: 11,
      reversesEntryId: 11,
      isReversal: true,
    }
    const fetchMock = mockFetch(reversal)
    const result = await accountingApi.journal.reverse(11)

    expect(result).toEqual(reversal)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/journal/11/reverse')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, {})

    await accountingApi.journal.reverse(11, { entryDate: '2026-12-20', reason: 'خطأ في القيد' })
    const call2 = callOf(fetchMock, 1)
    expect(call2.url).toBe('/api/accounting/journal/11/reverse')
    expectJsonBody(call2.body, { entryDate: '2026-12-20', reason: 'خطأ في القيد' })
  })
})

describe('accountingApi.reports', () => {
  it('trialBalance() GETs with optional from/to', async () => {
    const fetchMock = mockFetch(trialBalanceFixture)
    await expect(accountingApi.reports.trialBalance()).resolves.toEqual(trialBalanceFixture)
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/reports/trial-balance')
    await accountingApi.reports.trialBalance({ from: '2026-12-01', to: '2026-12-31' })
    expect(callOf(fetchMock, 1).url).toBe(
      '/api/accounting/reports/trial-balance?from=2026-12-01&to=2026-12-31',
    )
    await accountingApi.reports.trialBalance({ from: '2026-12-01' })
    expect(callOf(fetchMock, 2).url).toBe(
      '/api/accounting/reports/trial-balance?from=2026-12-01',
    )
  })

  it('ledger() requires accountId and sends encoded optional filters', async () => {
    const fetchMock = mockFetch(ledgerFixture)
    await expect(accountingApi.reports.ledger({ accountId: 1 })).resolves.toEqual(ledgerFixture)
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/reports/ledger?accountId=1')

    await accountingApi.reports.ledger({
      accountId: 1,
      from: '2026-12-01',
      to: '2026-12-31',
      partyName: ' شركة النور ',
    })
    const parsed = new URL(callOf(fetchMock, 1).url, 'http://localhost')
    expect(parsed.pathname).toBe('/api/accounting/reports/ledger')
    expect(parsed.searchParams.get('accountId')).toBe('1')
    expect(parsed.searchParams.get('from')).toBe('2026-12-01')
    expect(parsed.searchParams.get('to')).toBe('2026-12-31')
    expect(parsed.searchParams.get('partyName')).toBe('شركة النور')
  })

  it('incomeStatement() GETs with optional from/to', async () => {
    const fetchMock = mockFetch(incomeFixture)
    await expect(accountingApi.reports.incomeStatement()).resolves.toEqual(incomeFixture)
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/reports/income-statement')
    await accountingApi.reports.incomeStatement({ from: '2026-12-01', to: '2026-12-31' })
    expect(callOf(fetchMock, 1).url).toBe(
      '/api/accounting/reports/income-statement?from=2026-12-01&to=2026-12-31',
    )
  })

  it('balanceSheet() GETs with optional asOf', async () => {
    const fetchMock = mockFetch(balanceSheetFixture)
    await expect(accountingApi.reports.balanceSheet()).resolves.toEqual(balanceSheetFixture)
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/reports/balance-sheet')
    await accountingApi.reports.balanceSheet('2026-12-19')
    expect(callOf(fetchMock, 1).url).toBe(
      '/api/accounting/reports/balance-sheet?asOf=2026-12-19',
    )
    await accountingApi.reports.balanceSheet('')
    expect(callOf(fetchMock, 2).url).toBe('/api/accounting/reports/balance-sheet')
  })

  it('cashFlow() GETs with optional from/to', async () => {
    const fetchMock = mockFetch(cashFlowFixture)
    await expect(accountingApi.reports.cashFlow()).resolves.toEqual(cashFlowFixture)
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/reports/cash-flow')
    await accountingApi.reports.cashFlow({ from: '2026-12-01', to: '2026-12-31' })
    expect(callOf(fetchMock, 1).url).toBe(
      '/api/accounting/reports/cash-flow?from=2026-12-01&to=2026-12-31',
    )
  })

  it('parties() GETs with an optional type', async () => {
    const fetchMock = mockFetch(partiesFixture)
    await expect(accountingApi.reports.parties()).resolves.toEqual(partiesFixture)
    expect(callOf(fetchMock, 0).url).toBe('/api/accounting/reports/parties')
    await accountingApi.reports.parties('supplier')
    expect(callOf(fetchMock, 1).url).toBe('/api/accounting/reports/parties?type=supplier')
    await accountingApi.reports.parties('all')
    expect(callOf(fetchMock, 2).url).toBe('/api/accounting/reports/parties?type=all')
  })
})

describe('accountingApi.cheques', () => {
  it('list() GETs /accounting/cheques without a query and returns rows', async () => {
    const fetchMock = mockFetch([chequeFixture])
    const rows = await accountingApi.cheques.list()

    expect(rows).toEqual([chequeFixture])
    expect(callOf(fetchMock).url).toBe('/api/accounting/cheques')
  })

  it('list(params) encodes filters and maps overdue to 1 only when true', async () => {
    const fetchMock = mockFetch([chequeFixture])
    const rows = await accountingApi.cheques.list({
      direction: 'incoming',
      status: 'pending',
      partyType: 'customer',
      q: ' CH-100 ',
      from: '2026-12-01',
      to: '2026-12-31',
      overdue: true,
    })

    expect(rows).toEqual([chequeFixture])
    const parsed = new URL(callOf(fetchMock, 0).url, 'http://localhost')
    expect(parsed.pathname).toBe('/api/accounting/cheques')
    expect(parsed.searchParams.get('direction')).toBe('incoming')
    expect(parsed.searchParams.get('status')).toBe('pending')
    expect(parsed.searchParams.get('partyType')).toBe('customer')
    expect(parsed.searchParams.get('q')).toBe('CH-100')
    expect(parsed.searchParams.get('from')).toBe('2026-12-01')
    expect(parsed.searchParams.get('to')).toBe('2026-12-31')
    expect(parsed.searchParams.get('overdue')).toBe('1')

    await accountingApi.cheques.list({ overdue: false, q: '   ' })
    expect(callOf(fetchMock, 1).url).toBe('/api/accounting/cheques')
  })

  it('create() POSTs ChequeInput and returns the created DTO', async () => {
    const input: ChequeInput = {
      chequeNo: 'CH-200',
      direction: 'outgoing',
      partyType: 'supplier',
      partyName: 'شركة النور',
      bankName: 'Bank',
      currency: 'TL',
      amountMinor: 100000,
      amountUsdCents: 2600,
      dueDate: '2026-12-30',
      issueDate: '2026-12-10',
      reference: 'PO-1',
      notes: 'note',
    }
    const created: ChequeDto = {
      ...chequeFixture,
      id: 6,
      chequeNo: input.chequeNo,
      direction: 'outgoing',
      partyType: 'supplier',
      partyName: input.partyName,
      currency: 'TL',
      amountMinor: 100000,
      amountUsdCents: 2600,
      dueDate: input.dueDate,
      issueDate: '2026-12-10',
      reference: 'PO-1',
      notes: 'note',
    }
    const fetchMock = mockFetch(created)
    const result = await accountingApi.cheques.create(input)

    expect(result).toEqual(created)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/cheques')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, input)
  })

  it('update() PATCHes /accounting/cheques/:id', async () => {
    const patch = { partyName: 'سارة', notes: null }
    const updated: ChequeDto = { ...chequeFixture, partyName: 'سارة', notes: null }
    const fetchMock = mockFetch(updated)
    const result = await accountingApi.cheques.update(5, patch)

    expect(result).toEqual(updated)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/cheques/5')
    expect(call.method).toBe('PATCH')
    expectJsonBody(call.body, patch)
  })

  it('remove() DELETEs /accounting/cheques/:id', async () => {
    const fetchMock = mockFetch({ deleted: 5 })
    await expect(accountingApi.cheques.remove(5)).resolves.toEqual({ deleted: 5 })
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/cheques/5')
    expect(call.method).toBe('DELETE')
  })

  it('setStatus() POSTs the transition body to /accounting/cheques/:id/status', async () => {
    const input: ChequeStatusInput = { status: 'cleared', date: '2026-12-19', note: 'ok' }
    const cleared: ChequeDto = {
      ...chequeFixture,
      status: 'cleared',
      clearedAt: '2026-12-19',
      updatedAt: '2026-12-19T10:00:00Z',
    }
    const fetchMock = mockFetch(cleared)
    const result = await accountingApi.cheques.setStatus(5, input)

    expect(result).toEqual(cleared)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/cheques/5/status')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, input)
  })
})

describe('accountingApi.fixedAssets', () => {
  it('list() GETs /accounting/fixed-assets without a query and returns rows', async () => {
    const fetchMock = mockFetch([assetFixture])
    const rows = await accountingApi.fixedAssets.list()

    expect(rows).toEqual([assetFixture])
    expect(rows[0].depreciations).toHaveLength(1)
    expect(callOf(fetchMock).url).toBe('/api/accounting/fixed-assets')
  })

  it('list(params) sends status/q and omits blanks', async () => {
    const fetchMock = mockFetch([assetFixture])
    await accountingApi.fixedAssets.list({ status: 'active', q: ' lap ' })
    const parsed = new URL(callOf(fetchMock, 0).url, 'http://localhost')
    expect(parsed.pathname).toBe('/api/accounting/fixed-assets')
    expect(parsed.searchParams.get('status')).toBe('active')
    expect(parsed.searchParams.get('q')).toBe('lap')
    await accountingApi.fixedAssets.list({ status: '', q: '   ' })
    expect(callOf(fetchMock, 1).url).toBe('/api/accounting/fixed-assets')
  })

  it('create() POSTs FixedAssetInput and returns the created DTO', async () => {
    const input: FixedAssetInput = {
      code: 'FA-2',
      nameAr: 'طابعة',
      nameEn: 'Printer',
      category: 'Electronics',
      purchaseDate: '2026-12-01',
      costUsdCents: 50000,
      salvageUsdCents: 5000,
      usefulLifeMonths: 36,
      fundingAccountId: 1,
      notes: null,
    }
    const created: FixedAssetDto = {
      ...assetFixture,
      id: 4,
      code: 'FA-2',
      nameAr: input.nameAr,
      nameEn: input.nameEn,
      costUsdCents: 50000,
      salvageUsdCents: 5000,
      usefulLifeMonths: 36,
      monthlyDepreciationUsdCents: 1250,
      accumulatedDepreciationUsdCents: 0,
      netBookValueUsdCents: 50000,
      purchaseDate: '2026-12-01',
      depreciations: [],
    }
    const fetchMock = mockFetch(created)
    const result = await accountingApi.fixedAssets.create(input)

    expect(result).toEqual(created)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/fixed-assets')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, input)
  })

  it('update() PATCHes /accounting/fixed-assets/:id', async () => {
    const patch = { nameEn: 'Laptop Pro', notes: 'updated' }
    const updated: FixedAssetDto = { ...assetFixture, nameEn: 'Laptop Pro', notes: 'updated' }
    const fetchMock = mockFetch(updated)
    const result = await accountingApi.fixedAssets.update(3, patch)

    expect(result).toEqual(updated)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/fixed-assets/3')
    expect(call.method).toBe('PATCH')
    expectJsonBody(call.body, patch)
  })

  it('remove() DELETEs /accounting/fixed-assets/:id', async () => {
    const fetchMock = mockFetch({ deleted: 3 })
    await expect(accountingApi.fixedAssets.remove(3)).resolves.toEqual({ deleted: 3 })
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/fixed-assets/3')
    expect(call.method).toBe('DELETE')
  })

  it('depreciate() POSTs the period (and optional assetIds) and returns the result', async () => {
    const fetchMock = mockFetch(depreciateFixture)
    const result = await accountingApi.fixedAssets.depreciate({ period: '2026-12' })

    expect(result).toEqual(depreciateFixture)
    const call = callOf(fetchMock)
    expect(call.url).toBe('/api/accounting/fixed-assets/depreciate')
    expect(call.method).toBe('POST')
    expect(call.headers).toMatchObject({ 'content-type': 'application/json' })
    expectJsonBody(call.body, { period: '2026-12' })

    await accountingApi.fixedAssets.depreciate({ period: '2026-12', assetIds: [3, 4] })
    expectJsonBody(callOf(fetchMock, 1).body, { period: '2026-12', assetIds: [3, 4] })
  })
})

describe('accountingApi errors', () => {
  it('throws ApiRequestError preserving code/status/message/details from the envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: 'ACCOUNT_CODE_TAKEN',
              message: 'Account code already exists',
              details: { code: '1000' },
            },
          },
          409,
        ),
      ),
    )
    const attempt = accountingApi.accounts.create({
      code: '1000',
      nameAr: 'نقدية',
      nameEn: 'Cash',
      type: 'asset',
    })
    await expect(attempt).rejects.toMatchObject({
      name: 'ApiRequestError',
      code: 'ACCOUNT_CODE_TAKEN',
      status: 409,
      message: 'Account code already exists',
      details: { code: '1000' },
    })
    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError)
  })

  it('preserves details for journal, cheque, and fixed-asset failures', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            code: 'INVALID_CHEQUE_STATUS',
            message: 'Invalid transition',
            details: { from: 'cancelled', to: 'pending' },
          },
        },
        422,
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    let caught: unknown
    try {
      await accountingApi.cheques.setStatus(5, { status: 'pending' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ApiRequestError)
    expect(caught).toMatchObject({
      code: 'INVALID_CHEQUE_STATUS',
      status: 422,
      details: { from: 'cancelled', to: 'pending' },
    })

    await expect(accountingApi.journal.get(99)).rejects.toMatchObject({
      code: 'INVALID_CHEQUE_STATUS',
      details: { from: 'cancelled', to: 'pending' },
    })
    await expect(accountingApi.fixedAssets.depreciate({ period: '2099-01' })).rejects.toMatchObject(
      {
        code: 'INVALID_CHEQUE_STATUS',
        details: { from: 'cancelled', to: 'pending' },
      },
    )
  })

  it('maps fetch rejections to NETWORK_ERROR with status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
    )
    await expect(accountingApi.journal.get(1)).rejects.toMatchObject({
      name: 'ApiRequestError',
      code: 'NETWORK_ERROR',
      status: 0,
      message: 'Network request failed',
    })
  })

  it('falls back to HTTP_ERROR for non-JSON error responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 502,
        text: async () => '',
      })),
    )
    await expect(accountingApi.summary()).rejects.toMatchObject({
      name: 'ApiRequestError',
      code: 'HTTP_ERROR',
      status: 502,
      message: 'Request failed with status 502',
    })
  })
})

/**
 * v4 double-entry accounting API client: chart of accounts, journal entries,
 * financial reports, party statements, vouchers, opening/closing entries,
 * cheques, and fixed assets.
 */
import type { CurrencyCode } from '../../../shared/types'
import { finiteNumber, objectOrNull, requestJson } from './core'

/* ------------------------------------------------------------------ */
/* v4: accounting                                                     */
/*                                                                    */
/* DTOs mirror `server/api/accounting*.ts` field-for-field (camelCase) */
/* and are read straight by the accounting page; query strings use      */
/* URLSearchParams. Paths omit the `/api` prefix (API_BASE adds it).    */
/* ------------------------------------------------------------------ */

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'

export interface AccountDto {
  id: number
  code: string
  nameAr: string
  nameEn: string
  type: AccountType
  parentId: number | null
  systemKey: string | null
  isSystem: boolean
  /** v4.1 group header accounts cannot receive journal lines. */
  isGroup?: boolean
  active: boolean
  note: string | null
  debitUsdCents: number
  creditUsdCents: number
  balanceUsdCents: number
  createdAt: string
  updatedAt: string
}

export interface AccountInput {
  code: string
  nameAr: string
  nameEn: string
  type: AccountType
  parentId?: number | null
  note?: string | null
  active?: boolean
}

export type AccountPatchInput = Partial<AccountInput>

export interface JournalLineDto {
  id: number
  entryId: number
  accountId: number
  accountCode: string
  accountNameAr: string
  accountNameEn: string
  accountType: AccountType
  debitUsdCents: number
  creditUsdCents: number
  memo: string | null
  partyType: string | null
  partyId: number | null
  partyName: string | null
  currency: CurrencyCode | null
  amountMinor: number | null
  costCenterId?: number | null
  costCenterCode?: string | null
  costCenterNameAr?: string | null
  costCenterNameEn?: string | null
}

export interface JournalEntryDto {
  id: number
  entryNo: string
  entryDate: string
  description: string
  note: string | null
  sourceType: string | null
  sourceId: number | null
  sourceRef: string | null
  reversesEntryId: number | null
  voidedByEntryId: number | null
  voided: boolean
  isReversal: boolean
  createdBy: string | null
  createdAt: string
  totalDebitUsdCents: number
  totalCreditUsdCents: number
  lines: JournalLineDto[]
}

export interface JournalEntryListResponse {
  total: number
  limit: number
  offset: number
  entries: JournalEntryDto[]
}

export interface JournalLineInput {
  accountId: number
  debitUsdCents?: number
  creditUsdCents?: number
  memo?: string | null
  partyType?: 'customer' | 'supplier' | 'other' | null
  partyName?: string | null
  partyId?: number | null
  currency?: CurrencyCode | null
  amountMinor?: number | null
  costCenterId?: number | null
}

export interface JournalEntryInput {
  entryDate: string
  description: string
  note?: string | null
  lines: JournalLineInput[]
}

export interface TrialBalanceRowDto {
  accountId: number
  code: string
  nameAr: string
  nameEn: string
  type: AccountType
  openingDebitUsdCents: number
  openingCreditUsdCents: number
  periodDebitUsdCents: number
  periodCreditUsdCents: number
  closingDebitUsdCents: number
  closingCreditUsdCents: number
}

export interface TrialBalanceReportDto {
  from: string
  to: string
  rows: TrialBalanceRowDto[]
  totals: {
    openingDebitUsdCents: number
    openingCreditUsdCents: number
    periodDebitUsdCents: number
    periodCreditUsdCents: number
    closingDebitUsdCents: number
    closingCreditUsdCents: number
  }
  balanced: boolean
  openingBalanced?: boolean
  periodBalanced?: boolean
  closingBalanced?: boolean
}

export interface LedgerReportDto {
  account: {
    id: number
    code: string
    nameAr: string
    nameEn: string
    type: AccountType
    systemKey: string | null
  }
  from: string
  to: string
  openingBalanceUsdCents: number
  rows: Array<{
    entryId: number
    entryNo: string
    entryDate: string
    description: string
    sourceType: string | null
    sourceRef: string | null
    memo: string | null
    partyName: string | null
    debitUsdCents: number
    creditUsdCents: number
    runningBalanceUsdCents: number
  }>
  totals: {
    debitUsdCents: number
    creditUsdCents: number
    closingBalanceUsdCents: number
  }
}

export interface IncomeStatementReportDto {
  from: string
  to: string
  revenue: Array<{
    accountId: number
    code: string
    nameAr: string
    nameEn: string
    amountUsdCents: number
  }>
  totalRevenueUsdCents: number
  expenses: Array<{
    accountId: number
    code: string
    nameAr: string
    nameEn: string
    amountUsdCents: number
  }>
  totalExpensesUsdCents: number
  costOfGoodsUsdCents: number
  grossProfitUsdCents: number
  netIncomeUsdCents: number
}

export interface BalanceSheetReportDto {
  asOf: string
  assets: Array<{
    accountId: number
    code: string
    nameAr: string
    nameEn: string
    amountUsdCents: number
  }>
  totalAssetsUsdCents: number
  liabilities: Array<{
    accountId: number
    code: string
    nameAr: string
    nameEn: string
    amountUsdCents: number
  }>
  totalLiabilitiesUsdCents: number
  equity: Array<{
    accountId: number
    code: string
    nameAr: string
    nameEn: string
    amountUsdCents: number
  }>
  equityAccountsTotalUsdCents: number
  currentEarningsUsdCents: number
  totalEquityUsdCents: number
  balanced: boolean
  differenceUsdCents: number
}

export interface CashFlowReportDto {
  from: string
  to: string
  openingCashUsdCents: number
  operatingUsdCents: number
  investingUsdCents: number
  financingUsdCents: number
  netChangeUsdCents: number
  closingCashUsdCents: number
  cashAccounts: Array<{
    accountId: number
    systemKey: string
    code: string
    nameAr: string
    nameEn: string
    balanceUsdCents: number
  }>
}

export interface PartyBalanceDto {
  partyName: string | null
  debitUsdCents: number
  creditUsdCents: number
  balanceUsdCents: number
}

export interface PartiesReportDto {
  asOf: string
  customers: PartyBalanceDto[]
  suppliers: PartyBalanceDto[]
  totalReceivableUsdCents: number
  totalPayableUsdCents: number
}

export interface PartyStatementItemDto {
  sku: string | null
  nameAr: string | null
  nameEn: string | null
  qty: number
  unit: string | null
  unitPriceUsdCents?: number | null
  unitCostUsdCents?: number | null
  lineTotalUsdCents: number
}

export interface PartyStatementSaleDetailDto {
  receiptNo: string
  saleId: number
  customerName: string | null
  items: PartyStatementItemDto[]
  payments?: Array<{
    method: string
    currency: string | null
    amountMinor: number
    usdCents: number
  }>
}

export interface PartyStatementPurchaseDetailDto {
  purchaseId: number
  invoiceRef: string | null
  supplierName: string | null
  items: PartyStatementItemDto[]
}

export interface PartyStatementVoucherDetailDto {
  voucherNo: string
  kind: 'receipt' | 'payment'
  voucherDate: string
  partyType: string | null
  partyId: number | null
  partyName: string | null
  contraAccountId: number
  method: string
  currency: string
  amountMinor: number
  amountUsdCents: number
  shiftId: number | null
  reference: string | null
  description: string
  note: string | null
}

export type PartyStatementDetailDto =
  | PartyStatementSaleDetailDto
  | PartyStatementPurchaseDetailDto
  | PartyStatementVoucherDetailDto

export interface PartyStatementRowDto {
  entryId: number
  entryNo: string
  entryDate: string
  sourceType: string | null
  sourceRef: string | null
  description: string
  memo: string | null
  debitUsdCents: number
  creditUsdCents: number
  runningBalanceUsdCents: number
  detail?: PartyStatementDetailDto | null
}

export interface PartyStatementDto {
  partyType: 'customer' | 'supplier'
  party: {
    id: number
    name: string
    phone: string | null
    email: string | null
    address: string | null
  }
  from: string
  to: string
  openingBalanceUsdCents: number
  closingBalanceUsdCents: number
  totalDebitUsdCents: number
  totalCreditUsdCents: number
  rows: PartyStatementRowDto[]
  storedLegacyBalanceUsdCents: number | null
  ledgerDifferenceUsdCents: number | null
  reconciled?: boolean | null
}

export type VoucherKind = 'receipt' | 'payment'
export type VoucherMethod = 'cash' | 'shamcash' | 'card' | 'wallet'
export type VoucherCurrency = 'USD' | 'SYP'
export type VoucherStatus = 'active' | 'reversed'

export interface VoucherDto {
  id: number
  voucherNo: string
  kind: VoucherKind
  voucherDate: string
  partyType: 'customer' | 'supplier' | 'other' | null
  partyId: number | null
  partyName: string | null
  contraAccountId: number
  contraAccountCode: string
  contraAccountNameAr: string
  contraAccountNameEn: string
  method: VoucherMethod
  currency: VoucherCurrency
  amountMinor: number
  rateId: number | null
  rateUnitsPerUsd: string | null
  amountUsdCents: number
  shiftId: number | null
  reference: string | null
  description: string
  note: string | null
  status: VoucherStatus
  entryId: number
  entryNo: string
  reversalEntryId: number | null
  createdBy: string | null
  createdAt: string
  reversedBy: string | null
  reversedAt: string | null
  costCenterId?: number | null
  costCenterCode?: string | null
  costCenterNameAr?: string | null
  costCenterNameEn?: string | null
}

export interface VoucherListResponse {
  rows: VoucherDto[]
  total: number
}

export interface VoucherInput {
  kind: VoucherKind
  voucherDate: string
  partyType?: 'customer' | 'supplier' | 'other' | null
  partyId?: number | null
  partyName?: string | null
  contraAccountId: number
  method: VoucherMethod
  currency: VoucherCurrency
  amountMinor: number
  reference?: string | null
  description: string
  note?: string | null
  clientRequestId?: string
  costCenterId?: number | null
}

export interface OpeningEntryLineDto {
  accountId: number
  accountCode: string
  accountNameAr: string
  accountNameEn: string
  accountType: AccountType
  debitUsdCents: number
  creditUsdCents: number
  memo: string | null
  partyType: string | null
  partyId: number | null
  partyName: string | null
  currency: string | null
  amountMinor: number | null
}

export interface OpeningEntryDto {
  id: number
  entryNo: string
  entryDate: string
  description: string
  note: string | null
  lines: OpeningEntryLineDto[]
  totalDebitUsdCents: number
  totalCreditUsdCents: number
  active: boolean
  voided: boolean
  reversed: boolean
  sourceType: string
  sourceId: number | null
  sourceRef: string | null
  reversesEntryId: number | null
  voidedByEntryId: number | null
  reversalEntryId: number | null
  createdBy: string | null
  createdAt: string
}

export interface OpeningEntryInput {
  entryDate: string
  description?: string | null
  note?: string | null
  lines: JournalLineInput[]
}

export interface ClosingAccountLineDto {
  accountId: number
  code: string
  nameAr: string
  nameEn: string
  amountUsdCents: number
}

export interface ClosingPreviewDto {
  revenue: ClosingAccountLineDto[]
  expense: ClosingAccountLineDto[]
  totalRevenueUsdCents: number
  totalExpensesUsdCents: number
  netIncomeUsdCents: number
}

export interface ClosingDto {
  id: number
  fiscalYear: number
  fromDate: string
  toDate: string
  entryId: number
  entryNo: string
  netIncomeUsdCents: number
  revenueTotalUsdCents: number
  expenseTotalUsdCents: number
  status: 'active' | 'reversed'
  reversalEntryId: number | null
  createdBy: string | null
  createdAt: string
  reversedBy: string | null
  reversedAt: string | null
}

export interface ClosingPreviewResponseDto {
  year: number
  from: string
  to: string
  active: ClosingDto | null
  preview: ClosingPreviewDto
  history: ClosingDto[]
}

export interface AccountingSummaryDto {
  asOf: string
  currency: 'USD'
  trialBalance: {
    totalDebitUsdCents: number
    totalCreditUsdCents: number
    balanced: boolean
  }
  assetsUsdCents: number
  liabilitiesUsdCents: number
  equityAccountsUsdCents: number
  currentEarningsUsdCents: number
  totalEquityUsdCents: number
  balanceCheckUsdCents: number
  revenueUsdCents: number
  expensesUsdCents: number
  netIncomeUsdCents: number
  month: {
    from: string
    to: string
    revenueUsdCents: number
    expensesUsdCents: number
    netIncomeUsdCents: number
  }
  cashAndBankUsdCents: number
  receivablesUsdCents: number
  payablesUsdCents: number
  inventoryUsdCents: number
  entriesCount: number
  accountsCount: number
  activeAccountsCount: number
  recentEntries: JournalEntryDto[]
  systemBalances: Array<{
    systemKey: string
    accountId: number
    code: string
    nameAr: string
    nameEn: string
    balanceUsdCents: number
  }>
}

export type ChequeDirection = 'incoming' | 'outgoing'
export type ChequeStatus = 'pending' | 'deposited' | 'cleared' | 'bounced' | 'cancelled'

export interface ChequeDto {
  id: number
  chequeNo: string
  direction: ChequeDirection
  partyType: 'customer' | 'supplier' | 'other'
  partyName: string
  bankName: string | null
  currency: CurrencyCode
  amountMinor: number
  amountUsdCents: number
  dueDate: string
  issueDate: string | null
  status: ChequeStatus
  notes: string | null
  reference: string | null
  createdBy: string | null
  clearedAt: string | null
  createdAt: string
  updatedAt: string
  isOverdue: boolean
}

export interface ChequeInput {
  chequeNo: string
  direction: ChequeDirection
  partyType?: 'customer' | 'supplier' | 'other'
  partyName: string
  bankName?: string | null
  currency?: CurrencyCode
  amountMinor: number
  amountUsdCents: number
  dueDate: string
  issueDate?: string | null
  reference?: string | null
  notes?: string | null
}

export type ChequePatchInput = Partial<ChequeInput>

export interface ChequeStatusInput {
  status: ChequeStatus
  date?: string
  note?: string
}

export interface FixedAssetDepreciationDto {
  id: number
  period: string
  amountUsdCents: number
  journalEntryId: number | null
  createdAt: string
}

export interface FixedAssetDto {
  id: number
  code: string | null
  nameAr: string
  nameEn: string
  category: string | null
  purchaseDate: string
  costUsdCents: number
  salvageUsdCents: number
  usefulLifeMonths: number
  monthlyDepreciationUsdCents: number
  accumulatedDepreciationUsdCents: number
  netBookValueUsdCents: number
  fundingAccountId: number
  fundingAccountCode?: string | null
  fundingAccountNameAr?: string | null
  fundingAccountNameEn?: string | null
  status: 'active' | 'disposed'
  notes: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  depreciations: FixedAssetDepreciationDto[]
}

export interface FixedAssetInput {
  code?: string | null
  nameAr: string
  nameEn: string
  category?: string | null
  purchaseDate: string
  costUsdCents: number
  salvageUsdCents?: number
  usefulLifeMonths: number
  fundingAccountId: number
  notes?: string | null
}

export type FixedAssetPatchInput = Partial<FixedAssetInput>

export interface DepreciateResultDto {
  period: string
  periodEndDate: string
  processed: Array<{
    assetId: number
    amountUsdCents: number
    depreciationId: number
    journalEntryId: number | null
    entryNo?: string | null
  }>
  skipped: Array<{
    assetId: number
    reason: string
  }>
}

/** Minimal query builder for optional accounting filters (skips empty values). */
function accountingQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'number') {
      search.set(key, String(value))
    } else if (typeof value === 'string') {
      const trimmed = key === 'q' || key === 'partyName' ? value.trim() : value
      if (trimmed !== '') search.set(key, trimmed)
    }
  }
  return search.toString()
}

export const accountingApi = {
  /** GET `/api/accounting/summary?asOf=` — overview cards + system balances. */
  summary(asOf?: string): Promise<AccountingSummaryDto> {
    const qs = accountingQuery({ asOf })
    return requestJson<AccountingSummaryDto>(`/accounting/summary${qs ? `?${qs}` : ''}`)
  },

  /** POST `/api/accounting/sync` — backfill missing journal entries. */
  sync(): Promise<{ ok: boolean; posted: number; skipped: number; entriesCount: number }> {
    return requestJson<{ ok: boolean; posted: number; skipped: number; entriesCount: number }>(
      '/accounting/sync',
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    )
  },

  accounts: {
    /** GET `/api/accounting/accounts?active=all|1|0` — sorted by code. */
    async list(params: { active?: 'all' | '1' | '0' } = {}): Promise<AccountDto[]> {
      const qs = accountingQuery({ active: params.active })
      const rows = await requestJson<unknown[]>(`/accounting/accounts${qs ? `?${qs}` : ''}`)
      return Array.isArray(rows) ? (rows as AccountDto[]) : []
    },

    /** POST `/api/accounting/accounts` → 201 `AccountDto`. */
    create(input: AccountInput): Promise<AccountDto> {
      return requestJson<AccountDto>('/accounting/accounts', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    /** PATCH `/api/accounting/accounts/:id` → updated `AccountDto`. */
    update(id: number, input: AccountPatchInput): Promise<AccountDto> {
      return requestJson<AccountDto>(`/accounting/accounts/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },

    /** DELETE `/api/accounting/accounts/:id` → `{ deleted }`. */
    remove(id: number): Promise<{ deleted: number }> {
      return requestJson<{ deleted: number }>(`/accounting/accounts/${id}`, {
        method: 'DELETE',
        body: JSON.stringify({}),
      })
    },
  },

  journal: {
    /** GET `/api/accounting/journal?from=&to=&accountId=&sourceType=&q=&limit=&offset=`. */
    async list(
      params: {
        from?: string
        to?: string
        accountId?: number
        sourceType?: string
        q?: string
        limit?: number
        offset?: number
      } = {},
    ): Promise<JournalEntryListResponse> {
      const qs = accountingQuery({
        from: params.from,
        to: params.to,
        accountId: params.accountId,
        sourceType: params.sourceType,
        q: params.q,
        limit: params.limit,
        offset: params.offset,
      })
      const raw =
        objectOrNull(await requestJson<unknown>(`/accounting/journal${qs ? `?${qs}` : ''}`)) ?? {}
      return {
        total: finiteNumber(raw.total),
        limit: finiteNumber(raw.limit),
        offset: finiteNumber(raw.offset),
        entries: Array.isArray(raw.entries) ? (raw.entries as JournalEntryDto[]) : [],
      }
    },

    /** GET `/api/accounting/journal/:id` — one entry with lines (`404 ENTRY_NOT_FOUND`). */
    get(id: number): Promise<JournalEntryDto> {
      return requestJson<JournalEntryDto>(`/accounting/journal/${id}`)
    },

    /** POST `/api/accounting/journal` — manual balanced entry. */
    create(input: JournalEntryInput): Promise<JournalEntryDto> {
      return requestJson<JournalEntryDto>('/accounting/journal', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    /** POST `/api/accounting/journal/:id/reverse` — reverse a manual entry. */
    reverse(
      id: number,
      input: { entryDate?: string; reason?: string } = {},
    ): Promise<JournalEntryDto> {
      return requestJson<JournalEntryDto>(`/accounting/journal/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },

  reports: {
    /** GET `/api/accounting/reports/trial-balance?from=&to=`. */
    trialBalance(params: { from?: string; to?: string } = {}): Promise<TrialBalanceReportDto> {
      const qs = accountingQuery({ from: params.from, to: params.to })
      return requestJson<TrialBalanceReportDto>(
        `/accounting/reports/trial-balance${qs ? `?${qs}` : ''}`,
      )
    },

    /** GET `/api/accounting/reports/ledger?accountId=&from=&to=&partyName=`. */
    ledger(params: {
      accountId: number
      from?: string
      to?: string
      partyName?: string
    }): Promise<LedgerReportDto> {
      const qs = accountingQuery({
        accountId: params.accountId,
        from: params.from,
        to: params.to,
        partyName: params.partyName,
      })
      return requestJson<LedgerReportDto>(`/accounting/reports/ledger?${qs}`)
    },

    /** GET `/api/accounting/reports/income-statement?from=&to=`. */
    incomeStatement(params: { from?: string; to?: string } = {}): Promise<IncomeStatementReportDto> {
      const qs = accountingQuery({ from: params.from, to: params.to })
      return requestJson<IncomeStatementReportDto>(
        `/accounting/reports/income-statement${qs ? `?${qs}` : ''}`,
      )
    },

    /** GET `/api/accounting/reports/balance-sheet?asOf=`. */
    balanceSheet(asOf?: string): Promise<BalanceSheetReportDto> {
      const qs = accountingQuery({ asOf })
      return requestJson<BalanceSheetReportDto>(
        `/accounting/reports/balance-sheet${qs ? `?${qs}` : ''}`,
      )
    },

    /** GET `/api/accounting/reports/cash-flow?from=&to=`. */
    cashFlow(params: { from?: string; to?: string } = {}): Promise<CashFlowReportDto> {
      const qs = accountingQuery({ from: params.from, to: params.to })
      return requestJson<CashFlowReportDto>(
        `/accounting/reports/cash-flow${qs ? `?${qs}` : ''}`,
      )
    },

    /** GET `/api/accounting/reports/parties?type=all|customer|supplier`. */
    parties(type?: 'all' | 'customer' | 'supplier'): Promise<PartiesReportDto> {
      const qs = accountingQuery({ type })
      return requestJson<PartiesReportDto>(
        `/accounting/reports/parties${qs ? `?${qs}` : ''}`,
      )
    },

    /** GET `/api/accounting/reports/statement?partyType=&partyId=&from=&to=`. */
    statement(params: {
      partyType: 'customer' | 'supplier'
      partyId: number
      from?: string
      to?: string
    }): Promise<PartyStatementDto> {
      const qs = accountingQuery({
        partyType: params.partyType,
        partyId: params.partyId,
        from: params.from,
        to: params.to,
      })
      return requestJson<PartyStatementDto>(`/accounting/reports/statement?${qs}`)
    },
  },

  vouchers: {
    /** GET `/api/accounting/vouchers?kind=&from=&to=&partyType=&query=&limit=&offset=`. */
    async list(
      params: {
        kind?: VoucherKind
        from?: string
        to?: string
        partyType?: 'customer' | 'supplier' | 'other'
        query?: string
        limit?: number
        offset?: number
      } = {},
    ): Promise<VoucherListResponse> {
      const qs = accountingQuery({
        kind: params.kind,
        from: params.from,
        to: params.to,
        partyType: params.partyType,
        query: params.query,
        limit: params.limit,
        offset: params.offset,
      })
      const raw = objectOrNull(await requestJson<unknown>(`/accounting/vouchers${qs ? `?${qs}` : ''}`)) ?? {}
      const rows = Array.isArray(raw.rows) ? (raw.rows as VoucherDto[]) : []
      return { rows, total: finiteNumber(raw.total, rows.length) }
    },

    get(id: number): Promise<VoucherDto> {
      return requestJson<VoucherDto>(`/accounting/vouchers/${id}`)
    },

    create(input: VoucherInput): Promise<VoucherDto> {
      return requestJson<VoucherDto>('/accounting/vouchers', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    reverse(
      id: number,
      input: { entryDate?: string; note?: string | null } = {},
    ): Promise<VoucherDto> {
      return requestJson<VoucherDto>(`/accounting/vouchers/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },

  opening: {
    /** GET `/api/accounting/opening-entry` — newest first. */
    async list(): Promise<OpeningEntryDto[]> {
      const rows = await requestJson<unknown[]>('/accounting/opening-entry')
      return Array.isArray(rows) ? (rows as OpeningEntryDto[]) : []
    },

    create(input: OpeningEntryInput): Promise<OpeningEntryDto> {
      return requestJson<OpeningEntryDto>('/accounting/opening-entry', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    reverse(
      id: number,
      input: { entryDate?: string; note?: string | null } = {},
    ): Promise<OpeningEntryDto> {
      return requestJson<OpeningEntryDto>(`/accounting/opening-entry/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },

  closing: {
    /** GET `/api/accounting/closing?year=&to=` — preview + active + history. */
    preview(params: { year: number; to?: string }): Promise<ClosingPreviewResponseDto> {
      const qs = accountingQuery({ year: params.year, to: params.to })
      return requestJson<ClosingPreviewResponseDto>(
        `/accounting/closing${qs ? `?${qs}` : ''}`,
      )
    },

    create(input: { year: number; to?: string; clientRequestId?: string }): Promise<ClosingDto> {
      return requestJson<ClosingDto>('/accounting/closing', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    reverse(
      id: number,
      input: { entryDate?: string; note?: string | null } = {},
    ): Promise<ClosingDto> {
      return requestJson<ClosingDto>(`/accounting/closing/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },

  cheques: {
    /** GET `/api/accounting/cheques?direction=&status=&partyType=&q=&from=&to=&overdue=1`. */
    async list(
      params: {
        direction?: ChequeDirection
        status?: ChequeStatus
        partyType?: string
        q?: string
        from?: string
        to?: string
        overdue?: boolean
      } = {},
    ): Promise<ChequeDto[]> {
      const search = new URLSearchParams()
      if (params.direction) search.set('direction', params.direction)
      if (params.status) search.set('status', params.status)
      if (params.partyType) search.set('partyType', params.partyType)
      if (params.from) search.set('from', params.from)
      if (params.to) search.set('to', params.to)
      if (params.overdue === true) search.set('overdue', '1')
      const q = params.q?.trim()
      if (q) search.set('q', q)
      const qs = search.toString()
      const rows = await requestJson<unknown[]>(`/accounting/cheques${qs ? `?${qs}` : ''}`)
      return Array.isArray(rows) ? (rows as ChequeDto[]) : []
    },

    /** POST `/api/accounting/cheques` → 201 `ChequeDto` (status pending). */
    create(input: ChequeInput): Promise<ChequeDto> {
      return requestJson<ChequeDto>('/accounting/cheques', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    /** PATCH `/api/accounting/cheques/:id` — only while pending/deposited. */
    update(id: number, input: ChequePatchInput): Promise<ChequeDto> {
      return requestJson<ChequeDto>(`/accounting/cheques/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },

    /** DELETE `/api/accounting/cheques/:id` → `{ deleted }`. */
    remove(id: number): Promise<{ deleted: number }> {
      return requestJson<{ deleted: number }>(`/accounting/cheques/${id}`, {
        method: 'DELETE',
        body: JSON.stringify({}),
      })
    },

    /** POST `/api/accounting/cheques/:id/status` — transition the cheque. */
    setStatus(id: number, input: ChequeStatusInput): Promise<ChequeDto> {
      return requestJson<ChequeDto>(`/accounting/cheques/${id}/status`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },

  fixedAssets: {
    /** GET `/api/accounting/fixed-assets?status=&q=` — newest first. */
    async list(params: { status?: string; q?: string } = {}): Promise<FixedAssetDto[]> {
      const qs = accountingQuery({ status: params.status, q: params.q })
      const rows = await requestJson<unknown[]>(
        `/accounting/fixed-assets${qs ? `?${qs}` : ''}`,
      )
      return Array.isArray(rows) ? (rows as FixedAssetDto[]) : []
    },

    /** POST `/api/accounting/fixed-assets` → 201 `FixedAssetDto`. */
    create(input: FixedAssetInput): Promise<FixedAssetDto> {
      return requestJson<FixedAssetDto>('/accounting/fixed-assets', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    /** PATCH `/api/accounting/fixed-assets/:id` → updated `FixedAssetDto`. */
    update(id: number, input: FixedAssetPatchInput): Promise<FixedAssetDto> {
      return requestJson<FixedAssetDto>(`/accounting/fixed-assets/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },

    /** DELETE `/api/accounting/fixed-assets/:id` → `{ deleted }`. */
    remove(id: number): Promise<{ deleted: number }> {
      return requestJson<{ deleted: number }>(`/accounting/fixed-assets/${id}`, {
        method: 'DELETE',
        body: JSON.stringify({}),
      })
    },

    /** POST `/api/accounting/fixed-assets/depreciate` `{ period, assetIds? }`. */
    depreciate(input: { period: string; assetIds?: number[] }): Promise<DepreciateResultDto> {
      return requestJson<DepreciateResultDto>('/accounting/fixed-assets/depreciate', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },
}


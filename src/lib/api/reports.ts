/**
 * Reporting, CSV exports, local backups, PIN lock, system administration,
 * X/Z shift reports, and ESC/POS printing API client.
 */
import type {
  CurrencyCode,
  PaymentMethod,
  ShiftCurrencyTotalDto,
  ShiftDto,
} from '../../../shared/types'
import {
  pinStatus,
  removePin as authRemovePin,
  setPin as authSetPin,
  verifyPin as authVerifyPin,
} from '../auth'
import {
  API_BASE,
  finiteNumber,
  nullableFiniteNumber,
  nullableText,
  objectOrNull,
  okResult,
  requestJson,
  stringList,
  textOr,
} from './core'
import {
  mapProduct,
  mapSaleDto,
  type ProductSummary,
  type SaleDtoV2,
  type ShiftBucketsByCurrency,
} from './catalogAndSales'
import { mapExpense, type ExpenseDto } from './operations'

/* ------------------------------------------------------------------ */
/* Reports + CSV export (Task 15)                                     */
/*                                                                    */
/* DTOs mirror `server/api/reports.ts` field-for-field; the page   */
/* reads them straight, so a rename there is a compile error here.    */
/* They are NOT defensively mapped (review M8): every report cell is  */
/* rendered through `formatMoneyMinor`/`formatUsdCents`, whose         */
/* non-finite → 0 guard keeps a malformed payload from white-screening */
/* the page.                                                          */
/* ------------------------------------------------------------------ */

/** C14 stock status: out = 0, low = `0 < on_hand <= reorder`, else in. */
export type StockStatus = 'in' | 'low' | 'out'

/** One `method × currency` bucket of the daily report. */
export interface DailyBucket {
  paymentMethod: PaymentMethod
  paymentCurrency: CurrencyCode
  /** Sum of `sales.total_due_minor` for the bucket. */
  grossDueMinor: number
  refundsDueMinor: number
  netDueMinor: number
  grossUsdCents: number
  refundsUsdCents: number
  netUsdCents: number
  /** Sale receipts in the bucket (refund-only buckets stay 0). */
  count: number
}

/** Canonical USD echo of the daily buckets. */
export interface DailyTotalsUsd {
  grossUsdCents: number
  refundsUsdCents: number
  netUsdCents: number
  receiptCount: number
}

/** `GET /api/reports/daily?date=` */
export interface DailyReport {
  date: string
  receiptCount: number
  buckets: DailyBucket[]
  totalsUsd: DailyTotalsUsd
}

/** One day of the profit report. */
export interface ProfitDay {
  date: string
  netRevenueUsdCents: number
  costUsdCents: number
  grossProfitUsdCents: number
  expensesUsdCents: number
  profitUsdCents: number
}

/** `GET /api/reports/profit?from=&to=` */
export interface ProfitReport {
  from: string
  to: string
  netRevenueUsdCents: number
  costUsdCents: number
  grossProfitUsdCents: number
  expensesUsdCents: number
  profitUsdCents: number
  /** Integer basis points (`profit × 10000 / netRevenue`), 0 when no revenue. */
  marginBps: number
  byDay: ProfitDay[]
}

/** One row of `GET /api/reports/top-sellers?from=&to=&limit=`. */
export interface TopSellerRow {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  qtySold: number
  netUsdCents: number
  profitUsdCents: number
}

/** One row of `GET /api/reports/stock`. */
export interface StockRow {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  categoryId: number | null
  binLabel: string | null
  onHand: number
  unit: string
  costUsdCents: number
  stockValueUsdCents: number
  status: StockStatus
}

/** One row of `GET /api/reports/low-stock` (stock row + reorder point). */
export interface LowStockRow extends StockRow {
  reorderPoint: number
}

/** `GET /api/reports/reconciliation?shiftId=` */
export interface ReconciliationReport {
  shiftId: number
  businessDate: string
  status: 'open' | 'closed'
  openedAt: string
  closedAt: string | null
  currencyTotals: ShiftCurrencyTotalDto[]
}

/** One row of `GET /api/reports/purchases?from=&to=`. */
export interface PurchaseReportRow {
  id: number
  receivedAt: string
  supplierId: number
  supplierName: string
  invoiceRef: string | null
  totalCostUsdCents: number
  actor: string | null
  lineCount: number
  totalQty: number
}

/** One row of `GET /api/reports/reorder` (v3). */
export interface ReorderRowDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  onHand: number
  unit: string
  baseUnit: string
  reorderPoint: number
  lowStockThreshold: number | null
  sold30: number
  avgDaily: number
  daysLeft: number | null
  onOrder: number
  suggestedQty: number
  unitCostUsdCents: number
  estimatedCostUsdCents: number
  supplierId: number | null
  supplierName: string | null
}

/** `GET /api/reports/reorder` (v3). */
export interface ReorderReportDto {
  leadDays: number
  coverDays: number
  generatedAt: string
  rows: ReorderRowDto[]
}

/** One row of `GET /api/reports/dead-stock` (v3). */
export interface DeadStockRowDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  onHand: number
  unit: string
  baseUnit: string
  unitCostUsdCents: number
  stockValueUsdCents: number
  retailValueUsdCents: number
  lastSoldDate: string | null
  daysSinceLastSale: number | null
}

/** `GET /api/reports/dead-stock?days=` (v3). */
export interface DeadStockReportDto {
  days: number
  totals: {
    count: number
    stockValueUsdCents: number
    retailValueUsdCents: number
  }
  rows: DeadStockRowDto[]
}

export type InventoryAgeBucketKey = '0_30' | '31_60' | '61_90' | '90_plus'

/** One inventory-age bucket summary (v3). */
export interface InventoryAgeBucketDto {
  key: InventoryAgeBucketKey
  units: number
  productsCount: number
  stockValueUsdCents: number
}

/** One row of `GET /api/reports/inventory-age` (v3). */
export interface InventoryAgeRowDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  onHand: number
  unit: string
  baseUnit: string
  unitCostUsdCents: number
  stockValueUsdCents: number
  lastSoldDate: string | null
  ageDays: number
  bucket: InventoryAgeBucketKey
}

/** `GET /api/reports/inventory-age` (v3). */
export interface InventoryAgeReportDto {
  buckets: InventoryAgeBucketDto[]
  rows: InventoryAgeRowDto[]
}

/** v4.1 detailed inventory statement (per product movements/costs). */
export interface InventoryStatementRowDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  categoryId: number | null
  categoryNameEn: string | null
  categoryNameAr: string | null
  unit: string
  baseUnit: string
  openingQty: number
  inQty: number
  outQty: number
  closingQty: number
  costUsdCents: number
  openingValueUsdCents: number
  closingValueUsdCents: number
}

export interface InventoryStatementDto {
  from: string
  to: string
  rows: InventoryStatementRowDto[]
  totals: {
    openingQty: number
    inQty: number
    outQty: number
    closingQty: number
    openingValueUsdCents: number
    closingValueUsdCents: number
  }
}

export interface InventoryStatementMovementDto {
  id: number
  date: string
  createdAt: string
  rawType: string
  kind: string
  reason: string | null
  qtyDelta: number
  direction: 'in' | 'out'
  runningQty: number
  referenceType: string | null
  referenceId: number | null
  refNo: string | null
  description: string | null
  partyName: string | null
  note: string | null
  actor: string | null
  unitCostUsdCents: number | null
  valueUsdCents: number | null
}

export interface InventoryStatementMovementsDto {
  product: {
    productId?: number
    id?: number
    sku: string
    nameEn: string | null
    nameAr: string | null
    categoryId?: number | null
    categoryNameEn?: string | null
    categoryNameAr?: string | null
    unit: string
    baseUnit: string
    costUsdCents?: number
  }
  from: string
  to: string
  openingQty: number
  rows: InventoryStatementMovementDto[]
  totals: {
    inQty: number
    outQty: number
    closingQty: number
  }
}

/** Every CSV the backend can flatten (`type` query param). */
export type ReportExportType =
  | 'daily'
  | 'profit'
  | 'top-sellers'
  | 'stock'
  | 'low-stock'
  | 'reconciliation'
  | 'purchases'
  | 'products'
  | 'customers'
  | 'sales'
  | 'inventory'
  | 'returns'
  | 'expenses'
  | 'reorder'
  | 'dead-stock'
  | 'inventory-age'

/* ------------------------------------------------------------------ */
/* v2 overview / dashboard DTOs (API.md)                              */
/* ------------------------------------------------------------------ */

export interface PeriodStatsDto {
  revenue: number
  grossSales: number
  refunds: number
  orders: number
  avgOrder: number
  profit: number
  cogs: number
  tax: number
  expenses: number
  discounts: number
  itemsSold: number
  marginBp: number
  subtotal: number
}

export interface DayPointDto {
  date: string
  revenue: number
  profit: number
  orders: number
}

export interface TopProductDto {
  productId: number | null
  nameEn: string | null
  nameAr: string | null
  sku: string
  qty: number
  revenue: number
}

export interface CategorySliceDto {
  categoryId: number | null
  nameEn: string
  nameAr: string
  color: string
  revenue: number
  share: number
}

export interface PaymentSliceDto {
  method: string
  amount: number
  count: number
}

export interface HourPointDto {
  hour: number
  orders: number
  revenue: number
}

export interface ReportOverviewDto {
  rangeDays: number
  from: string
  to: string
  summary: PeriodStatsDto
  salesSeries: DayPointDto[]
  topProducts: TopProductDto[]
  categoryBreakdown: CategorySliceDto[]
  paymentBreakdown: PaymentSliceDto[]
  hourly: HourPointDto[]
  expenses: ExpenseDto[]
}

export interface DashboardDto {
  today: PeriodStatsDto
  month: PeriodStatsDto
  salesSeries: DayPointDto[]
  lowStock: ProductSummary[]
  topProducts: TopProductDto[]
  recentSales: SaleDtoV2[]
  paymentBreakdown: PaymentSliceDto[]
  inventoryCostValueUsdCents: number
  inventoryRetailValueUsdCents: number
  totalProducts: number
  totalCustomers: number
  lowStockCount: number
  outOfStockCount: number
}

function emptyPeriodStats(): PeriodStatsDto {
  return {
    revenue: 0,
    grossSales: 0,
    refunds: 0,
    orders: 0,
    avgOrder: 0,
    profit: 0,
    cogs: 0,
    tax: 0,
    expenses: 0,
    discounts: 0,
    itemsSold: 0,
    marginBp: 0,
    subtotal: 0,
  }
}

function mapPeriodStats(raw: unknown): PeriodStatsDto {
  const row = objectOrNull(raw) ?? {}
  const base = emptyPeriodStats()
  return {
    revenue: finiteNumber(row.revenue),
    grossSales: finiteNumber(row.grossSales),
    refunds: finiteNumber(row.refunds),
    orders: finiteNumber(row.orders),
    avgOrder: finiteNumber(row.avgOrder),
    profit: finiteNumber(row.profit),
    cogs: finiteNumber(row.cogs),
    tax: finiteNumber(row.tax),
    expenses: finiteNumber(row.expenses),
    discounts: finiteNumber(row.discounts),
    itemsSold: finiteNumber(row.itemsSold),
    marginBp: finiteNumber(row.marginBp),
    subtotal: finiteNumber(row.subtotal, base.subtotal),
  }
}

/** Shared filters; each report reads only the ones it understands. */
export interface ReportParams {
  /** Daily only, `YYYY-MM-DD`; empty = today in the store timezone. */
  date?: string
  /** Inclusive range, `YYYY-MM-DD`; empty = today. */
  from?: string
  to?: string
  /** Top sellers only; server defaults to 10, clamps to 1..100. */
  limit?: number
  /** Reconciliation only; empty = most recently closed shift. */
  shiftId?: number
  /** Dead-stock / inventory-age only; empty = server default window. */
  days?: number
}

/** Append only the params that are set, so server defaults still apply. */
function reportQuery(type: ReportExportType, params: ReportParams): string {
  const search = new URLSearchParams({ type })
  if (params.date) search.set('date', params.date)
  if (params.from) search.set('from', params.from)
  if (params.to) search.set('to', params.to)
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  if (params.shiftId !== undefined) search.set('shiftId', String(params.shiftId))
  if (params.days !== undefined) search.set('days', String(params.days))
  return search.toString()
}

export const reportsApi = {
  /** GET `/api/reports/daily?date=` (server defaults to today). */
  async daily(date?: string): Promise<DailyReport> {
    const query = date ? `?date=${encodeURIComponent(date)}` : ''
    return requestJson<DailyReport>(`/reports/daily${query}`)
  },

  /** GET `/api/reports/profit?from=&to=` (empty = today..today). */
  async profit(from?: string, to?: string): Promise<ProfitReport> {
    const search = new URLSearchParams()
    if (from) search.set('from', from)
    if (to) search.set('to', to)
    const query = search.toString()
    return requestJson<ProfitReport>(`/reports/profit${query ? `?${query}` : ''}`)
  },

  /** GET `/api/reports/top-sellers?from=&to=&limit=` (server default limit 10). */
  async topSellers(from?: string, to?: string, limit?: number): Promise<TopSellerRow[]> {
    const search = new URLSearchParams()
    if (from) search.set('from', from)
    if (to) search.set('to', to)
    if (limit !== undefined) search.set('limit', String(limit))
    const query = search.toString()
    return requestJson<TopSellerRow[]>(`/reports/top-sellers${query ? `?${query}` : ''}`)
  },

  /** GET `/api/reports/stock` — active products, ordered by SKU. */
  async stock(): Promise<StockRow[]> {
    return requestJson<StockRow[]>('/reports/stock')
  },

  /** GET `/api/reports/low-stock` — C14 low + out, out-of-stock first. */
  async lowStock(): Promise<LowStockRow[]> {
    return requestJson<LowStockRow[]>('/reports/low-stock')
  },

  /**
   * GET `/api/reports/reconciliation?shiftId=` — a closed shift's frozen
   * snapshot, or live expected buckets for an open shift. Omit `shiftId`
   * for the most recently closed shift (`404 NO_SHIFT` when none).
   */
  async reconciliation(shiftId?: number): Promise<ReconciliationReport> {
    const query = shiftId !== undefined ? `?shiftId=${shiftId}` : ''
    return requestJson<ReconciliationReport>(`/reports/reconciliation${query}`)
  },

  /** GET `/api/reports/purchases?from=&to=` — newest first. */
  async purchases(from?: string, to?: string): Promise<PurchaseReportRow[]> {
    const search = new URLSearchParams()
    if (from) search.set('from', from)
    if (to) search.set('to', to)
    const query = search.toString()
    return requestJson<PurchaseReportRow[]>(`/reports/purchases${query ? `?${query}` : ''}`)
  },

  /** GET `/api/reports/overview?days=` — period stats, series and breakdowns. */
  async overview(days?: number): Promise<ReportOverviewDto> {
    const query = days !== undefined ? `?days=${encodeURIComponent(String(days))}` : ''
    const body = (await requestJson<unknown>(`/reports/overview${query}`)) as Record<
      string,
      unknown
    >
    const summary = mapPeriodStats(body?.summary)
    return {
      rangeDays: finiteNumber(body?.rangeDays),
      from: textOr(body?.from),
      to: textOr(body?.to),
      summary,
      salesSeries: Array.isArray(body?.salesSeries)
        ? (body.salesSeries as Record<string, unknown>[]).map((row) => ({
            date: textOr(row?.date),
            revenue: finiteNumber(row?.revenue),
            profit: finiteNumber(row?.profit),
            orders: finiteNumber(row?.orders),
          }))
        : [],
      topProducts: Array.isArray(body?.topProducts)
        ? (body.topProducts as Record<string, unknown>[]).map((row) => ({
            productId: nullableFiniteNumber(row?.productId),
            nameEn: nullableText(row?.nameEn),
            nameAr: nullableText(row?.nameAr),
            sku: textOr(row?.sku),
            qty: finiteNumber(row?.qty),
            revenue: finiteNumber(row?.revenue),
          }))
        : [],
      categoryBreakdown: Array.isArray(body?.categoryBreakdown)
        ? (body.categoryBreakdown as Record<string, unknown>[]).map((row) => ({
            categoryId: nullableFiniteNumber(row?.categoryId),
            nameEn: textOr(row?.nameEn, 'Uncategorized'),
            nameAr: textOr(row?.nameAr, 'غير مصنف'),
            color: textOr(row?.color, '#94A3B8'),
            revenue: finiteNumber(row?.revenue),
            share: finiteNumber(row?.share),
          }))
        : [],
      paymentBreakdown: Array.isArray(body?.paymentBreakdown)
        ? (body.paymentBreakdown as Record<string, unknown>[]).map((row) => ({
            method: textOr(row?.method),
            amount: finiteNumber(row?.amount),
            count: finiteNumber(row?.count),
          }))
        : [],
      hourly: Array.isArray(body?.hourly)
        ? (body.hourly as Record<string, unknown>[]).map((row) => ({
            hour: finiteNumber(row?.hour),
            orders: finiteNumber(row?.orders),
            revenue: finiteNumber(row?.revenue),
          }))
        : [],
      expenses: Array.isArray(body?.expenses) ? body.expenses.map(mapExpense) : [],
    }
  },

  /** GET `/api/reports/dashboard` — home-screen aggregates. */
  async dashboard(): Promise<DashboardDto> {
    const body = (await requestJson<unknown>('/reports/dashboard')) as Record<string, unknown>
    const stats = (key: string): PeriodStatsDto => mapPeriodStats(body?.[key])
    return {
      today: stats('today'),
      month: stats('month'),
      salesSeries: Array.isArray(body?.salesSeries)
        ? (body.salesSeries as Record<string, unknown>[]).map((row) => ({
            date: textOr(row?.date),
            revenue: finiteNumber(row?.revenue),
            profit: finiteNumber(row?.profit),
            orders: finiteNumber(row?.orders),
          }))
        : [],
      lowStock: Array.isArray(body?.lowStock) ? body.lowStock.map(mapProduct) : [],
      topProducts: Array.isArray(body?.topProducts)
        ? (body.topProducts as Record<string, unknown>[]).map((row) => ({
            productId: nullableFiniteNumber(row?.productId),
            nameEn: nullableText(row?.nameEn),
            nameAr: nullableText(row?.nameAr),
            sku: textOr(row?.sku),
            qty: finiteNumber(row?.qty),
            revenue: finiteNumber(row?.revenue),
          }))
        : [],
      recentSales: Array.isArray(body?.recentSales) ? body.recentSales.map(mapSaleDto) : [],
      paymentBreakdown: Array.isArray(body?.paymentBreakdown)
        ? (body.paymentBreakdown as Record<string, unknown>[]).map((row) => ({
            method: textOr(row?.method),
            amount: finiteNumber(row?.amount),
            count: finiteNumber(row?.count),
          }))
        : [],
      inventoryCostValueUsdCents: finiteNumber(body?.inventoryCostValueUsdCents),
      inventoryRetailValueUsdCents: finiteNumber(body?.inventoryRetailValueUsdCents),
      totalProducts: finiteNumber(body?.totalProducts),
      totalCustomers: finiteNumber(body?.totalCustomers),
      lowStockCount: finiteNumber(body?.lowStockCount),
      outOfStockCount: finiteNumber(body?.outOfStockCount),
    }
  },

  /** GET `/api/reports/reorder` — reorder suggestions (v3). */
  reorder(): Promise<ReorderReportDto> {
    return requestJson<ReorderReportDto>('/reports/reorder')
  },

  /** GET `/api/reports/dead-stock?days=` — slow-moving stock (v3). */
  deadStock(days?: number): Promise<DeadStockReportDto> {
    const query = days !== undefined ? `?days=${encodeURIComponent(String(days))}` : ''
    return requestJson<DeadStockReportDto>(`/reports/dead-stock${query}`)
  },

  /** GET `/api/reports/inventory-age` — stock age buckets (v3). */
  inventoryAge(): Promise<InventoryAgeReportDto> {
    return requestJson<InventoryAgeReportDto>('/reports/inventory-age')
  },

  /** GET `/api/reports/inventory-statement?from=&to=&categoryId=&q=&includeZero=`. */
  inventoryStatement(params: {
    from?: string
    to?: string
    categoryId?: number
    q?: string
    includeZero?: boolean
  } = {}): Promise<InventoryStatementDto> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.categoryId !== undefined) search.set('categoryId', String(params.categoryId))
    const q = params.q?.trim()
    if (q) search.set('q', q)
    if (params.includeZero) search.set('includeZero', '1')
    const query = search.toString()
    return requestJson<InventoryStatementDto>(
      `/reports/inventory-statement${query ? `?${query}` : ''}`,
    )
  },

  /** GET `/api/reports/inventory-statement/movements?productId=&from=&to=` — one product ledger. */
  inventoryStatementMovements(params: {
    productId: number
    from?: string
    to?: string
  }): Promise<InventoryStatementMovementsDto> {
    const search = new URLSearchParams()
    search.set('productId', String(params.productId))
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    return requestJson<InventoryStatementMovementsDto>(
      `/reports/inventory-statement/movements?${search.toString()}`,
    )
  },

  /**
   * Same-origin CSV download URL (`GET /api/reports/export.csv`) for the
   * same rows the screen shows. Use directly as an `<a href download>`:
   * the Access cookie rides along in production, set by the server.
   */
  exportCsvUrl(type: ReportExportType, params: ReportParams = {}): string {
    return `${API_BASE}/reports/export.csv?${reportQuery(type, params)}`
  },
}

/** Standalone CSV URL helper for any export type (`products`, `sales`, …). */
export function exportCsvUrl(type: ReportExportType, params: ReportParams = {}): string {
  return `${API_BASE}/reports/export.csv?${reportQuery(type, params)}`
}

/* ------------------------------------------------------------------ */
/* Local backups (desktop app; see server/backup.mjs)                 */
/* ------------------------------------------------------------------ */

export interface BackupFileDto {
  file: string
  sizeBytes: number
  createdAt: string
}

export interface BackupStatusDto {
  dir: string
  dbPath: string
  dbSizeBytes: number
  backups: BackupFileDto[]
}

export interface BackupRestoreDto {
  restoredFrom: string
  safetyFile: string
  reloadRequired: boolean
}

export interface BackupPreviewDto {
  file: string
  sizeBytes: number
  integrity: string
  counts: {
    products: number
    sales: number
    customers: number
    users: number
    shifts: number
  }
  latestSaleAt: string | null
  latestShiftClosedAt: string | null
}

export const backupApi = {
  /** `GET /api/backup` — folder, live database size and existing snapshots. */
  status(): Promise<BackupStatusDto> {
    return requestJson<BackupStatusDto>('/backup')
  },

  /** `POST /api/backup` — take a snapshot now. */
  create(): Promise<BackupFileDto> {
    return requestJson<BackupFileDto>('/backup', { method: 'POST' })
  },

  /** `GET /api/backup/preview?file=...` — read-only preview before restoring. */
  preview(file: string): Promise<BackupPreviewDto> {
    return requestJson<BackupPreviewDto>(`/backup/preview?file=${encodeURIComponent(file)}`)
  },

  /** `POST /api/backup/restore` — swap the live database (signs everyone out). */
  restore(file: string): Promise<BackupRestoreDto> {
    return requestJson<BackupRestoreDto>('/backup/restore', {
      method: 'POST',
      body: JSON.stringify({ file }),
    })
  },

  /** `POST /api/backup/delete` — remove one snapshot file. */
  remove(file: string): Promise<{ file: string; removed: boolean }> {
    return requestJson<{ file: string; removed: boolean }>('/backup/delete', {
      method: 'POST',
      body: JSON.stringify({ file }),
    })
  },

  /** Same-origin URL for saving a copy outside the app data folder. */
  downloadUrl(file: string): string {
    return `${API_BASE}/backup/download?file=${encodeURIComponent(file)}`
  },
}

/* ------------------------------------------------------------------ */
/* v2: PIN lock (delegates to the auth helpers)                       */
/* ------------------------------------------------------------------ */

export const pinApi = {
  /** `GET /api/auth/pin` → `{ enabled }` → boolean. */
  status(): Promise<boolean> {
    return pinStatus()
  },

  /** `POST /api/auth/pin/verify` → `true`/`false` (never throws for wrong pin). */
  verify(pin: string): Promise<boolean> {
    return authVerifyPin(pin)
  },

  /** `POST /api/auth/pin/set` — `currentPin` required when a PIN already exists. */
  async set(newPin: string, currentPin?: string | null): Promise<void> {
    await authSetPin(newPin, currentPin ?? null)
  },

  /** `POST /api/auth/pin/remove`. */
  async remove(currentPin: string): Promise<void> {
    await authRemovePin(currentPin)
  },
}

/* ------------------------------------------------------------------ */
/* v2: system (db info + reset)                                       */
/* ------------------------------------------------------------------ */

export interface DbInfoDto {
  path: string
  sizeBytes: number
  productCount: number
  salesCount: number
  customerCount: number
}

export type SystemResetMode = 'clear' | 'demo'

export interface SystemResetResult {
  ok: boolean
  backupFile: string | null
}

export const systemApi = {
  /** `GET /api/system/db-info`. */
  async dbInfo(): Promise<DbInfoDto> {
    const body = (await requestJson<unknown>('/system/db-info')) as Record<string, unknown>
    return {
      path: textOr(body?.path),
      sizeBytes: finiteNumber(body?.sizeBytes),
      productCount: finiteNumber(body?.productCount),
      salesCount: finiteNumber(body?.salesCount),
      customerCount: finiteNumber(body?.customerCount),
    }
  },

  /** `POST /api/system/reset` — password re-check, safety backup, clear/demo. */
  async reset(mode: SystemResetMode, password: string): Promise<SystemResetResult> {
    const body = (await requestJson<unknown>('/system/reset', {
      method: 'POST',
      body: JSON.stringify({ mode, password }),
    })) as Record<string, unknown>
    return {
      ok: body?.ok !== false,
      backupFile: nullableText(body?.backupFile),
    }
  },
}

/* ------------------------------------------------------------------ */
/* v3: shift reports (X/Z)                                            */
/* ------------------------------------------------------------------ */

export interface ShiftReportStoreDto {
  nameAr: string
  nameEn: string
  phone: string
  address: string
  taxNumber: string
}

export interface ShiftReportTotalsDto {
  salesCount: number
  grossSalesUsdCents: number
  discountsUsdCents: number
  refundsUsdCents: number
  expensesUsdCents: number
  netSalesUsdCents: number
  promoDiscountsUsdCents: number
}

export interface ShiftReportPaymentTotalDto {
  method: string
  currency: CurrencyCode
  amountMinor: number
  count: number
}

export interface ShiftReportCashMovementsDto {
  payIn: Record<CurrencyCode, number>
  payOut: Record<CurrencyCode, number>
  drop: Record<CurrencyCode, number>
  noSaleCount: number
}

export interface ShiftReportDto {
  kind: 'x' | 'z'
  shift: ShiftDto
  generatedAt: string
  store: ShiftReportStoreDto
  totals: ShiftReportTotalsDto
  paymentTotals: ShiftReportPaymentTotalDto[]
  cashMovements: ShiftReportCashMovementsDto
  opening: Record<CurrencyCode, number>
  expected: ShiftBucketsByCurrency
  counted: ShiftBucketsByCurrency | null
  variance: ShiftBucketsByCurrency | null
  notes: string | null
  text: string
}

/** `GET /api/shifts/:id/report?kind=x|z` — X/Z report payload. */
export function fetchShiftReport(
  shiftId: number,
  kind: 'x' | 'z',
): Promise<ShiftReportDto> {
  return requestJson<ShiftReportDto>(
    `/shifts/${shiftId}/report?kind=${encodeURIComponent(kind)}`,
  )
}

/* ------------------------------------------------------------------ */
/* v3: ESC/POS printing                                               */
/* ------------------------------------------------------------------ */
export const printApi = {
  /** `POST /api/print/test` — print a test receipt. */
  async test(): Promise<{ ok: boolean }> {
    return okResult(
      await requestJson<unknown>('/print/test', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    )
  },

  /** `POST /api/print/receipt` `{saleId, openDrawer?}` — print a receipt copy. */
  async printReceipt(
    saleId: number,
    opts: { openDrawer?: boolean } = {},
  ): Promise<{ ok: boolean }> {
    const payload: { saleId: number; openDrawer?: boolean } = { saleId }
    if (opts.openDrawer !== undefined) payload.openDrawer = opts.openDrawer === true
    return okResult(
      await requestJson<unknown>('/print/receipt', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    )
  },

  /** `POST /api/print/open-drawer` — kick the cash drawer. */
  async openDrawer(): Promise<{ ok: boolean }> {
    return okResult(
      await requestJson<unknown>('/print/open-drawer', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    )
  },

  /** `POST /api/print/shift-report` `{shiftId, kind}` — print X/Z report. */
  async printShiftReport(
    shiftId: number,
    kind: 'x' | 'z',
  ): Promise<{ ok: boolean }> {
    return okResult(
      await requestJson<unknown>('/print/shift-report', {
        method: 'POST',
        body: JSON.stringify({ shiftId, kind }),
      }),
    )
  },

  /** `GET /api/print/printers` → Windows printer names. */
  async listPrinters(): Promise<{ printers: string[] }> {
    const body = await requestJson<unknown>('/print/printers')
    const row = objectOrNull(body) ?? {}
    return { printers: stringList(row.printers) }
  },
}

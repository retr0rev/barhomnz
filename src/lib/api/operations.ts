/**
 * Store operations API client: expenses, customers, held carts, promotions,
 * users, audit log, stocktakes, and drawer cash movements.
 */
import type {
  BaseUnit,
  CurrencyCode,
  ExpenseCategory,
  ExpenseDto as SharedExpenseDto,
  PaymentMethod,
  ProductUnit,
} from '../../../shared/types'
import {
  API_BASE,
  currencyOf,
  finiteNumber,
  nullableFiniteNumber,
  nullableText,
  nullableTextOr,
  objectOrNull,
  paymentMethodOf,
  productUnit,
  requestJson,
  textOr,
} from './core'

export type ExpenseDto = SharedExpenseDto

/* ------------------------------------------------------------------ */
/* Drawer expenses (1.5)                                              */
/* ------------------------------------------------------------------ */

export interface ExpenseInput {
  clientRequestId: string
  category: ExpenseCategory
  amountMinor: number
  currency: CurrencyCode
  paymentMethod: PaymentMethod
  note?: string | null
}

export interface ExpenseListParams {
  from?: string
  to?: string
  category?: ExpenseCategory
  currency?: CurrencyCode
  method?: PaymentMethod
}

export function mapExpense(raw: unknown): ExpenseDto {
  const row = objectOrNull(raw) ?? {}
  const category =
    typeof row.category === 'string' && row.category.trim() !== ''
      ? (row.category as ExpenseCategory)
      : 'other'
  return {
    id: finiteNumber(row.id),
    shiftId: finiteNumber(row.shiftId),
    businessDate: textOr(row.businessDate),
    category,
    note: nullableText(row.note),
    amountMinor: finiteNumber(row.amountMinor),
    currency: currencyOf(row.currency, 'USD'),
    rateId: nullableFiniteNumber(row.rateId),
    rateUnitsPerUsd: nullableTextOr(row.rateUnitsPerUsd),
    amountUsdCents: finiteNumber(row.amountUsdCents),
    paymentMethod: paymentMethodOf(row.paymentMethod),
    actor: nullableText(row.actor),
    clientRequestId: textOr(row.clientRequestId),
    voidedAt: nullableTextOr(row.voidedAt),
    voidedBy: nullableTextOr(row.voidedBy),
    voidReason: nullableText(row.voidReason),
    createdAt: textOr(row.createdAt),
  }
}

export const expensesApi = {
  /** `GET /api/expenses?from=&to=&category=&currency=&method=` — newest first. */
  async list(params: ExpenseListParams = {}): Promise<ExpenseDto[]> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.category) search.set('category', params.category)
    if (params.currency) search.set('currency', params.currency)
    if (params.method) search.set('method', params.method)
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/expenses${query ? `?${query}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapExpense) : []
  },

  async create(input: ExpenseInput): Promise<ExpenseDto> {
    return mapExpense(
      await requestJson<unknown>('/expenses', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  /** Soft void of an expense from the currently open shift (idempotent). */
  async voidExpense(
    id: number,
    input: { clientRequestId: string; reason?: string | null },
  ): Promise<ExpenseDto> {
    return mapExpense(
      await requestJson<unknown>(`/expenses/${id}`, {
        method: 'DELETE',
        body: JSON.stringify(input),
      }),
    )
  },
}

/* ------------------------------------------------------------------ */
/* v2: customers                                                      */
/* ------------------------------------------------------------------ */

export interface CustomerDto {
  id: number
  name: string
  phone: string | null
  email: string | null
  address: string | null
  notes: string | null
  loyaltyPoints: number
  creditBalanceUsdCents: number
  totalSpentUsdCents: number
  visits: number
  createdAt: string
  updatedAt: string | null
  /** v4.1 ledger-derived fields (additive). */
  ledgerBalanceUsdCents?: number
  hasLedgerActivity?: boolean
  /** v5.0 credit terms & limit (additive). */
  creditLimitUsdCents?: number | null
  paymentTermDays?: number
  /** Customer <-> Supplier contra-offset link metadata. */
  linkedSupplierId?: number | null
  matchedSupplierId?: number | null
  matchedSupplierName?: string | null
  supplierUnpaidUsdCents?: number
}

export interface CustomerSupplierPurchaseDto {
  id: number
  supplierId: number
  supplierName: string
  invoiceRef: string | null
  receivedAt: string
  totalDueUsdCents: number
  paidUsdCents: number
  returnsTotalUsdCents: number
  balanceUsdCents: number
}

export interface CustomerSupplierPurchasesDto {
  supplierId: number | null
  supplierName: string | null
  linkedExplicitly: boolean
  totalUnpaidUsdCents: number
  purchases: CustomerSupplierPurchaseDto[]
}

export interface CustomerInput {
  name: string
  phone?: string | null
  email?: string | null
  address?: string | null
  notes?: string | null
  creditLimitUsdCents?: number | null
  paymentTermDays?: number
  linkedSupplierId?: number | null
}

export type DebtCollectMethod = 'cash' | 'shamcash' | 'card' | 'wallet'

export interface DebtCollectInput {
  clientRequestId?: string
  amountUsdCents: number
  method: DebtCollectMethod
  note?: string | null
}

export interface DebtPaymentDto {
  id: number
  customerId: number
  amountUsdCents: number
  method: DebtCollectMethod
  note: string | null
  actor: string | null
  createdAt: string
}

function mapCustomer(raw: unknown): CustomerDto {
  const row = objectOrNull(raw) ?? {}
  const dto: CustomerDto = {
    id: finiteNumber(row.id),
    name: textOr(row.name),
    phone: nullableText(row.phone),
    email: nullableText(row.email),
    address: nullableText(row.address),
    notes: nullableText(row.notes),
    loyaltyPoints: finiteNumber(row.loyaltyPoints),
    creditBalanceUsdCents: finiteNumber(row.creditBalanceUsdCents),
    totalSpentUsdCents: finiteNumber(row.totalSpentUsdCents),
    visits: finiteNumber(row.visits),
    createdAt: textOr(row.createdAt),
    updatedAt: nullableText(row.updatedAt),
  }
  const ledger = nullableFiniteNumber(row.ledgerBalanceUsdCents)
  if (ledger !== null) dto.ledgerBalanceUsdCents = ledger
  if (typeof row.hasLedgerActivity === 'boolean') dto.hasLedgerActivity = row.hasLedgerActivity
  if ('creditLimitUsdCents' in row) dto.creditLimitUsdCents = nullableFiniteNumber(row.creditLimitUsdCents)
  if (typeof row.paymentTermDays === 'number' && Number.isFinite(row.paymentTermDays)) {
    dto.paymentTermDays = row.paymentTermDays
  }
  if ('linkedSupplierId' in row) {
    dto.linkedSupplierId = nullableFiniteNumber(row.linkedSupplierId)
  }
  if ('matchedSupplierId' in row) {
    dto.matchedSupplierId = nullableFiniteNumber(row.matchedSupplierId)
  }
  if ('matchedSupplierName' in row) {
    dto.matchedSupplierName = nullableText(row.matchedSupplierName)
  }
  if (
    typeof row.supplierUnpaidUsdCents === 'number' &&
    Number.isFinite(row.supplierUnpaidUsdCents)
  ) {
    dto.supplierUnpaidUsdCents = row.supplierUnpaidUsdCents
  }
  return dto
}

export const customersApi = {
  /** `GET /api/customers?query=` — ordered by name. */
  async list(params: { query?: string } | string = {}): Promise<CustomerDto[]> {
    const query = typeof params === 'string' ? params : (params.query ?? '')
    const search = new URLSearchParams()
    const trimmed = query.trim()
    if (trimmed) search.set('query', trimmed)
    const qs = search.toString()
    const rows = await requestJson<unknown[]>(`/customers${qs ? `?${qs}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapCustomer) : []
  },

  async create(input: CustomerInput): Promise<CustomerDto> {
    return mapCustomer(
      await requestJson<unknown>('/customers', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async update(id: number, patch: Partial<CustomerInput>): Promise<CustomerDto> {
    return mapCustomer(
      await requestJson<unknown>(`/customers/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    )
  },

  async remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`/customers/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },

  /** `POST /api/customers/:id/collect-debt` → updated customer. */
  async collectDebt(id: number, input: DebtCollectInput): Promise<CustomerDto> {
    return mapCustomer(
      await requestJson<unknown>(`/customers/${id}/collect-debt`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  /** `GET /api/customers/:id/supplier-purchases` → unpaid purchase invoices for matched supplier. */
  async supplierPurchases(id: number): Promise<CustomerSupplierPurchasesDto> {
    return requestJson<CustomerSupplierPurchasesDto>(`/customers/${id}/supplier-purchases`)
  },
}

/* ------------------------------------------------------------------ */
/* v2: held carts                                                     */
/* ------------------------------------------------------------------ */

export interface HeldCartDto {
  id: number
  label: string
  customerId: number | null
  customerName: string | null
  payload: string
  totalMinor: number
  currency: CurrencyCode
  itemCount: number
  createdAt: string
}

export interface HeldCartInput {
  label: string
  customerId?: number | null
  payload: string
  totalMinor: number
  currency: CurrencyCode
  itemCount: number
}

function mapHeldCart(raw: unknown): HeldCartDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    label: textOr(row.label),
    customerId: nullableFiniteNumber(row.customerId),
    customerName: nullableText(row.customerName),
    payload: textOr(row.payload),
    totalMinor: finiteNumber(row.totalMinor),
    currency: currencyOf(row.currency, 'USD'),
    itemCount: finiteNumber(row.itemCount),
    createdAt: textOr(row.createdAt),
  }
}

export const heldCartsApi = {
  /** `GET /api/held-carts` — newest first. */
  async list(): Promise<HeldCartDto[]> {
    const rows = await requestJson<unknown[]>('/held-carts')
    return Array.isArray(rows) ? rows.map(mapHeldCart) : []
  },

  async create(input: HeldCartInput): Promise<HeldCartDto> {
    return mapHeldCart(
      await requestJson<unknown>('/held-carts', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`/held-carts/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },
}

/* ------------------------------------------------------------------ */
/* v3: promotions                                                     */
/* ------------------------------------------------------------------ */

export type PromotionType = 'percent_off' | 'amount_off' | 'buy_x_get_y'
export type PromotionTargetType = 'all' | 'product' | 'category'

export interface PromotionDto {
  id: number
  name: string
  type: PromotionType
  targetType: PromotionTargetType
  productId: number | null
  categoryId: number | null
  percentBp: number
  amountUsdCents: number
  minQty: number
  buyQty: number
  getQty: number
  active: boolean
  startsAt: number | null
  endsAt: number | null
  createdAt: string
  updatedAt: string
}

export interface PromotionInput {
  name: string
  type: PromotionType
  targetType?: PromotionTargetType
  productId?: number | null
  categoryId?: number | null
  percentBp?: number
  amountUsdCents?: number
  minQty?: number
  buyQty?: number
  getQty?: number
  active?: boolean
  startsAt?: number | null
  endsAt?: number | null
}

export type PromotionUpdateInput = Partial<PromotionInput>

function promotionTypeOf(value: unknown): PromotionType {
  return value === 'amount_off' || value === 'buy_x_get_y' ? value : 'percent_off'
}

function promotionTargetOf(value: unknown): PromotionTargetType {
  return value === 'product' || value === 'category' ? value : 'all'
}

function mapPromotion(raw: unknown): PromotionDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    name: textOr(row.name),
    type: promotionTypeOf(row.type),
    targetType: promotionTargetOf(row.targetType),
    productId: nullableFiniteNumber(row.productId),
    categoryId: nullableFiniteNumber(row.categoryId),
    percentBp: finiteNumber(row.percentBp),
    amountUsdCents: finiteNumber(row.amountUsdCents),
    minQty: Math.max(1, Math.trunc(finiteNumber(row.minQty, 1))),
    buyQty: Math.max(1, Math.trunc(finiteNumber(row.buyQty, 1))),
    getQty: Math.max(1, Math.trunc(finiteNumber(row.getQty, 1))),
    active: row.active !== false,
    startsAt: nullableFiniteNumber(row.startsAt),
    endsAt: nullableFiniteNumber(row.endsAt),
    createdAt: textOr(row.createdAt),
    updatedAt: textOr(row.updatedAt),
  }
}

export const promotionsApi = {
  /** `GET /api/promotions?activeNow=1` — all rules, or only active now. */
  async list(params: { activeNow?: boolean } = {}): Promise<PromotionDto[]> {
    const rows = await requestJson<unknown[]>(
      `/promotions${params.activeNow ? '?activeNow=1' : ''}`,
    )
    return Array.isArray(rows) ? rows.map(mapPromotion) : []
  },

  async create(input: PromotionInput): Promise<PromotionDto> {
    return mapPromotion(
      await requestJson<unknown>('/promotions', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async update(id: number, input: PromotionUpdateInput): Promise<PromotionDto> {
    return mapPromotion(
      await requestJson<unknown>(`/promotions/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    )
  },

  async remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`/promotions/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },
}

/* ------------------------------------------------------------------ */
/* v3: users                                                          */
/* ------------------------------------------------------------------ */

export type UserRole = 'owner' | 'manager' | 'cashier' | 'stockkeeper'

export interface UserDto {
  id: number
  username: string
  role: UserRole
  active: boolean
  maxDiscountPercent: number
  hasApprovalPin: boolean
  createdAt: string
  updatedAt: string | null
}

export interface UserCreateInput {
  username: string
  password: string
  role: UserRole
  maxDiscountPercent?: number
  approvalPin?: string | null
}

export interface UserUpdateInput {
  role?: UserRole
  active?: boolean
  maxDiscountPercent?: number
  password?: string
  approvalPin?: string | null
}

function userRoleOf(value: unknown): UserRole {
  return value === 'manager' || value === 'cashier' || value === 'stockkeeper'
    ? value
    : 'owner'
}

function mapUser(raw: unknown): UserDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    username: textOr(row.username),
    role: userRoleOf(row.role),
    active: row.active !== false,
    maxDiscountPercent: Math.min(
      100,
      Math.max(0, Math.trunc(finiteNumber(row.maxDiscountPercent))),
    ),
    hasApprovalPin: row.hasApprovalPin === true,
    createdAt: textOr(row.createdAt),
    updatedAt: nullableText(row.updatedAt),
  }
}

export const usersApi = {
  async list(): Promise<UserDto[]> {
    const rows = await requestJson<unknown[]>('/users')
    return Array.isArray(rows) ? rows.map(mapUser) : []
  },

  async create(input: UserCreateInput): Promise<UserDto> {
    return mapUser(
      await requestJson<unknown>('/users', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async update(id: number, input: UserUpdateInput): Promise<UserDto> {
    return mapUser(
      await requestJson<unknown>(`/users/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    )
  },
}

/* ------------------------------------------------------------------ */
/* v3: audit log                                                      */
/* ------------------------------------------------------------------ */

export interface AuditRowDto {
  id: number
  userId: number | null
  username: string | null
  role: string | null
  action: string
  entityType: string | null
  entityId: string | null
  summary: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  metadata: Record<string, unknown> | null
  createdAt: string
}

export interface AuditListParams {
  action?: string
  entityType?: string
  username?: string
  from?: string
  to?: string
  q?: string
  limit?: number
}

function mapAuditRow(raw: unknown): AuditRowDto {
  const row = objectOrNull(raw) ?? {}
  const entityId =
    typeof row.entityId === 'string'
      ? row.entityId
      : typeof row.entityId === 'number' && Number.isFinite(row.entityId)
        ? String(row.entityId)
        : null
  return {
    id: finiteNumber(row.id),
    userId: nullableFiniteNumber(row.userId),
    username: nullableText(row.username),
    role: nullableText(row.role),
    action: textOr(row.action),
    entityType: nullableText(row.entityType),
    entityId,
    summary: nullableText(row.summary),
    before: objectOrNull(row.before),
    after: objectOrNull(row.after),
    metadata: objectOrNull(row.metadata),
    createdAt: textOr(row.createdAt),
  }
}

function auditQuery(params: AuditListParams): string {
  const search = new URLSearchParams()
  if (params.action) search.set('action', params.action)
  if (params.entityType) search.set('entityType', params.entityType)
  if (params.username) search.set('username', params.username)
  if (params.from) search.set('from', params.from)
  if (params.to) search.set('to', params.to)
  const q = params.q?.trim()
  if (q) search.set('q', q)
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  return search.toString()
}

export const auditApi = {
  /** `GET /api/audit?action=&entityType=&username=&from=&to=&q=&limit=` — newest. */
  async list(params: AuditListParams = {}): Promise<AuditRowDto[]> {
    const qs = auditQuery(params)
    const rows = await requestJson<unknown[]>(`/audit${qs ? `?${qs}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapAuditRow) : []
  },

  /** Same-origin CSV URL (`GET /api/audit/export.csv`). */
  exportCsvUrl(params: AuditListParams = {}): string {
    const qs = auditQuery(params)
    return `${API_BASE}/audit/export.csv${qs ? `?${qs}` : ''}`
  },
}

/* ------------------------------------------------------------------ */
/* v3: stocktakes                                                     */
/* ------------------------------------------------------------------ */

export type StocktakeStatus = 'counting' | 'completed' | 'cancelled'

export interface StocktakeSummaryDto {
  id: number
  name: string
  status: StocktakeStatus
  categoryId: number | null
  categoryName: string | null
  categoryNameEn: string | null
  blindCount: boolean
  note: string | null
  itemCount: number
  countedCount: number
  createdBy: string | null
  createdAt: string
  completedAt: string | null
}

export interface StocktakeItemDto {
  id: number
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  categoryId: number | null
  categoryColor: string | null
  categoryIcon: string | null
  unit: ProductUnit
  baseUnit: BaseUnit
  expectedQty: number
  countedQty: number | null
  variance: number | null
  unitCostUsdCents: number
  varianceValueUsdCents: number
  note: string | null
}

export interface StocktakeDetailDto {
  session: StocktakeSummaryDto
  items: StocktakeItemDto[]
}

export interface StocktakeCreateInput {
  clientRequestId: string
  name: string
  categoryId?: number | null
  blindCount?: boolean
  note?: string | null
}

export interface StocktakeScannedDto {
  productId: number
  nameAr: string | null
  nameEn: string | null
  sku: string
  countedQty: number
}

export interface StocktakeScanResult extends StocktakeDetailDto {
  scanned?: StocktakeScannedDto
}

export interface StocktakeSetItemInput {
  countedQty: number | null
  note?: string | null
}

export interface StocktakeVarianceDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  expectedQty: number
  countedQty: number
  variance: number
  unitCostUsdCents: number
  varianceValueUsdCents: number
}

export interface StocktakeCompleteResult extends StocktakeDetailDto {
  variances?: StocktakeVarianceDto[]
}

function stocktakeStatusOf(value: unknown): StocktakeStatus {
  return value === 'completed' || value === 'cancelled' ? value : 'counting'
}

function mapStocktakeSummary(raw: unknown): StocktakeSummaryDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    name: textOr(row.name),
    status: stocktakeStatusOf(row.status),
    categoryId: nullableFiniteNumber(row.categoryId),
    categoryName: nullableText(row.categoryName),
    categoryNameEn: nullableText(row.categoryNameEn),
    blindCount: row.blindCount !== false && row.blindCount !== 0,
    note: nullableText(row.note),
    itemCount: finiteNumber(row.itemCount),
    countedCount: finiteNumber(row.countedCount),
    createdBy: nullableText(row.createdBy),
    createdAt: textOr(row.createdAt),
    completedAt: nullableText(row.completedAt),
  }
}

function mapStocktakeItem(raw: unknown): StocktakeItemDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    productId: finiteNumber(row.productId),
    sku: textOr(row.sku),
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    categoryId: nullableFiniteNumber(row.categoryId),
    categoryColor: nullableText(row.categoryColor),
    categoryIcon: nullableText(row.categoryIcon),
    unit: productUnit(row.unit),
    baseUnit: row.baseUnit === 'kg' ? 'kg' : 'piece',
    expectedQty: finiteNumber(row.expectedQty),
    countedQty: nullableFiniteNumber(row.countedQty),
    variance: nullableFiniteNumber(row.variance),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    varianceValueUsdCents: finiteNumber(row.varianceValueUsdCents),
    note: nullableText(row.note),
  }
}

function mapStocktakeDetail(raw: unknown): StocktakeDetailDto {
  const row = objectOrNull(raw) ?? {}
  return {
    session: mapStocktakeSummary(row.session ?? row),
    items: Array.isArray(row.items) ? row.items.map(mapStocktakeItem) : [],
  }
}

function mapStocktakeVariance(raw: unknown): StocktakeVarianceDto {
  const row = objectOrNull(raw) ?? {}
  return {
    productId: finiteNumber(row.productId),
    sku: textOr(row.sku),
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    expectedQty: finiteNumber(row.expectedQty),
    countedQty: finiteNumber(row.countedQty),
    variance: finiteNumber(row.variance),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    varianceValueUsdCents: finiteNumber(row.varianceValueUsdCents),
  }
}

export const stocktakesApi = {
  /** `GET /api/stocktakes` — newest first. */
  async list(): Promise<StocktakeSummaryDto[]> {
    const rows = await requestJson<unknown[]>('/stocktakes')
    return Array.isArray(rows) ? rows.map(mapStocktakeSummary) : []
  },

  /** `GET /api/stocktakes/:id` — session + items. */
  async get(id: number): Promise<StocktakeDetailDto> {
    return mapStocktakeDetail(await requestJson<unknown>(`/stocktakes/${id}`))
  },

  /** `POST /api/stocktakes` — create session with all active products. */
  async create(input: StocktakeCreateInput): Promise<StocktakeDetailDto> {
    return mapStocktakeDetail(
      await requestJson<unknown>('/stocktakes', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  /** `POST /api/stocktakes/:id/scan` `{code}` → detail + optional `scanned`. */
  async scan(id: number, code: string): Promise<StocktakeScanResult> {
    const raw = await requestJson<unknown>(`/stocktakes/${id}/scan`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    })
    const detail = mapStocktakeDetail(raw)
    const row = objectOrNull(raw) ?? {}
    const scannedRow = objectOrNull(row.scanned)
    if (scannedRow === null) return detail
    return {
      ...detail,
      scanned: {
        productId: finiteNumber(scannedRow.productId),
        nameAr: nullableText(scannedRow.nameAr),
        nameEn: nullableText(scannedRow.nameEn),
        sku: textOr(scannedRow.sku),
        countedQty: finiteNumber(scannedRow.countedQty),
      },
    }
  },

  /** `PATCH /api/stocktakes/:id/items/:itemId` `{countedQty, note?}`. */
  async setItem(
    sessionId: number,
    itemId: number,
    input: StocktakeSetItemInput,
  ): Promise<StocktakeDetailDto> {
    return mapStocktakeDetail(
      await requestJson<unknown>(`/stocktakes/${sessionId}/items/${itemId}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    )
  },

  /** `POST /api/stocktakes/:id/complete` `{clientRequestId}` → detail + variances. */
  async complete(id: number, clientRequestId: string): Promise<StocktakeCompleteResult> {
    const raw = await requestJson<unknown>(`/stocktakes/${id}/complete`, {
      method: 'POST',
      body: JSON.stringify({ clientRequestId }),
    })
    const detail = mapStocktakeDetail(raw)
    const row = objectOrNull(raw) ?? {}
    if (!Array.isArray(row.variances)) return detail
    return {
      ...detail,
      variances: row.variances.map(mapStocktakeVariance),
    }
  },

  /** `POST /api/stocktakes/:id/cancel` → cancelled detail. */
  async cancel(id: number): Promise<StocktakeDetailDto> {
    return mapStocktakeDetail(
      await requestJson<unknown>(`/stocktakes/${id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    )
  },
}

/* ------------------------------------------------------------------ */
/* v3: cash movements                                                 */
/* ------------------------------------------------------------------ */

export type CashMovementKind = 'pay_in' | 'pay_out' | 'drop' | 'no_sale'

export interface CashMovementDto {
  id: number
  shiftId: number
  businessDate: string
  kind: CashMovementKind
  currency: CurrencyCode
  amountMinor: number
  reason: string
  note: string | null
  actor: string | null
  clientRequestId: string | null
  createdAt: string
}

export interface CashMovementInput {
  clientRequestId?: string
  kind: CashMovementKind
  currency: CurrencyCode
  amountMinor: number
  reason: string
  note?: string | null
}

function cashMovementKindOf(value: unknown): CashMovementKind {
  return value === 'pay_out' || value === 'drop' || value === 'no_sale' ? value : 'pay_in'
}

function mapCashMovement(raw: unknown): CashMovementDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    shiftId: finiteNumber(row.shiftId),
    businessDate: textOr(row.businessDate),
    kind: cashMovementKindOf(row.kind),
    currency: currencyOf(row.currency, 'USD'),
    amountMinor: finiteNumber(row.amountMinor),
    reason: textOr(row.reason),
    note: nullableText(row.note),
    actor: nullableText(row.actor),
    clientRequestId: nullableText(row.clientRequestId),
    createdAt: textOr(row.createdAt),
  }
}

export const cashMovementsApi = {
  /** `GET /api/cash-movements?shiftId=&limit=` — newest first. */
  async list(
    params: { shiftId?: number; limit?: number } = {},
  ): Promise<CashMovementDto[]> {
    const search = new URLSearchParams()
    if (params.shiftId !== undefined) search.set('shiftId', String(params.shiftId))
    if (params.limit !== undefined) search.set('limit', String(params.limit))
    const qs = search.toString()
    const rows = await requestJson<unknown[]>(`/cash-movements${qs ? `?${qs}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapCashMovement) : []
  },

  async create(input: CashMovementInput): Promise<CashMovementDto> {
    return mapCashMovement(
      await requestJson<unknown>('/cash-movements', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },
}

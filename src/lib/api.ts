/**
 * Browser API client.
 *
 * Task 6/7: the catalog stubs are real implementations —
 * `GET/POST/PATCH /api/products`, `GET/POST/PATCH /api/categories`,
 * `GET /api/inventory/kpis` and `POST /api/products/:id/adjust`.
 * The exported names and the no-arg `list()` call compatibility are
 * preserved so the POS shell and Purchases page keep working unchanged.
 * Task 8's suppliers/purchases sections below are untouched.
 */
import type {
  AdjustmentReason,
  BaseUnit,
  CurrencyCode,
  ErrorEnvelope,
  ExpenseCategory,
  ExpenseDto as SharedExpenseDto,
  FxRate,
  KpiDto,
  PaymentMethod,
  ProductUnit,
  PurchasePaymentStatus,
  RefundDto as CanonicalRefundDto,
  ReturnReason,
  SaleDto,
  SaleLineDto,
  SaleRequest,
  SecondaryUnit,
  ShiftDto,
  ShopSnapshot,
} from '../../shared/types'

export type ExpenseDto = SharedExpenseDto

/** Base path for every API endpoint. */
export const API_BASE = '/api'

/** One product row as the POS grid needs it (`GET /api/products`). */
export interface ProductSummary {
  id: number
  sku: string
  /** `null` when only one language is filled in; UI falls back. */
  nameEn: string | null
  nameAr: string | null
  /**
   * Backend always sends this; optional so lightweight fixtures (e.g.
   * cart tests) can build a `ProductSummary` without a cost. Readers
   * that need it should fall back to `0`.
   */
  costUsdCents?: number
  /** Reference weight in grams; only set for kilogram products. */
  weightGrams?: number | null
  onHand: number
  reorderPoint: number
  /** Default selling/purchase unit (1.5 multi-unit). */
  unit: ProductUnit
  /** Base unit inventory is tracked in (1.5): piece or kg. */
  baseUnit?: BaseUnit
  /** Factors of secondary units relative to the base unit (1.5). */
  unitFactors?: Partial<Record<SecondaryUnit, number>>
  categoryId: number | null
  binLabel: string | null
  /** Backend always sends this; optional for the same fixture reason as cost. */
  active?: boolean
}

/** One category tab (`GET /api/categories`). At least one name is set. */
export interface CategorySummary {
  id: number
  nameEn: string | null
  nameAr: string | null
  active: boolean
}

/** `POST /api/products` payload (mirrors the shared `productCreate` schema). */
export interface ProductInput {
  /** Blank/omitted → the server assigns the next `A-0001` code. */
  sku?: string
  nameEn?: string | null
  nameAr?: string | null
  categoryId?: number | null
  costUsdCents: number
  weightGrams?: number | null
  /** Opening stock; recorded server-side as a count-correction movement. */
  onHand?: number
  binLabel?: string | null
  reorderPoint?: number
  unit?: ProductUnit
  unitFactors?: Partial<Record<SecondaryUnit, number>>
  active?: boolean
}

/**
 * `PATCH /api/products/:id` payload. `onHand` is deliberately absent:
 * quantities change only via purchases, sales/refunds and adjustments.
 */
export type ProductPatchInput = Omit<ProductInput, 'sku' | 'onHand' | 'costUsdCents'> & {
  sku?: string
  costUsdCents?: number
}

/** `POST /api/products/:id/adjust` payload (Task 7). */
export interface AdjustInput {
  /** Idempotency key: a retry reuses it so stock moves at most once. */
  clientRequestId: string
  delta: number
  reason: AdjustmentReason
  note?: string | null
}

/** List filters for `GET /api/products`; `active` defaults to `'1'`. */
export interface ProductListParams {
  q?: string
  categoryId?: number | null
  /** `'1'` (default) / `'0'` / `'all'`, or a boolean for 1/0. */
  active?: string | boolean
}

/** `POST /api/categories` payload. */
export interface CategoryInput {
  nameEn?: string | null
  nameAr?: string | null
  active?: boolean
}

/** `PATCH /api/categories/:id` payload (partial). */
export type CategoryPatchInput = Partial<CategoryInput>

function nullableText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function nullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function textOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableTextOr(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function currencyOf(value: unknown, fallback: CurrencyCode): CurrencyCode {
  return value === 'USD' || value === 'TL' || value === 'SYP' ? value : fallback
}

function paymentMethodOf(value: unknown): PaymentMethod {
  return value === 'shamcash' ? 'shamcash' : 'cash'
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null
}

function productUnit(value: unknown): ProductUnit {
  return value === 'dozen' || value === 'set' || value === 'pack' || value === 'kg' || value === 'carton'
    ? value
    : 'piece'
}

/** Defensive map of a backend product DTO (`null` names stay null). */
function mapProduct(raw: unknown): ProductSummary {
  const row = (raw ?? {}) as Record<string, unknown>
  return {
    id: finiteNumber(row.id),
    sku: typeof row.sku === 'string' ? row.sku : '',
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    costUsdCents: finiteNumber(row.costUsdCents),
    weightGrams: nullableFiniteNumber(row.weightGrams),
    onHand: finiteNumber(row.onHand),
    reorderPoint: finiteNumber(row.reorderPoint),
    unit: productUnit(row.unit),
    baseUnit: row.baseUnit === 'kg' ? 'kg' : 'piece',
    unitFactors: (() => {
      const raw = objectOrNull(row.unitFactors)
      if (raw === null) return undefined
      const factors: Partial<Record<SecondaryUnit, number>> = {}
      for (const key of ['dozen', 'set', 'pack', 'carton'] as const) {
        const value = raw[key]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
          factors[key] = value
        }
      }
      return factors
    })(),
    categoryId: typeof row.categoryId === 'number' ? row.categoryId : null,
    binLabel: nullableText(row.binLabel),
    active: row.active !== false,
  }
}

/** Defensive map of a backend category DTO; `active` defaults to true. */
function mapCategory(raw: unknown): CategorySummary {
  const row = (raw ?? {}) as Record<string, unknown>
  return {
    id: finiteNumber(row.id),
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    active: row.active !== false,
  }
}

/** Defensive map of the frozen `shop` snapshot (extra flat fields kept). */
function mapShop(value: unknown): ShopSnapshot | undefined {
  const row = objectOrNull(value)
  if (row === null) return undefined
  return {
    shop_name_en: textOr(row.shop_name_en, 'Barhomnz'),
    shop_name_ar: textOr(row.shop_name_ar, 'برهومنز'),
    shop_phone: nullableTextOr(row.shop_phone),
    shop_address_en: nullableTextOr(row.shop_address_en),
    shop_address_ar: nullableTextOr(row.shop_address_ar),
  }
}

/** One sale line with every money field coalesced to a finite number. */
function mapSaleLine(raw: unknown): SaleLineDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    productId: finiteNumber(row.productId),
    sku: textOr(row.sku),
    nameEn: nullableTextOr(row.nameEn),
    nameAr: nullableTextOr(row.nameAr),
    unit: productUnit(row.unit),
    unitFactor: Math.max(Math.trunc(finiteNumber(row.unitFactor, 1)), 1),
    baseQty: Math.max(Math.trunc(finiteNumber(row.baseQty)), 0),
    qty: finiteNumber(row.qty),
    unitPriceMinor: finiteNumber(row.unitPriceMinor),
    lineTotalMinor: finiteNumber(row.lineTotalMinor),
    unitPriceUsdCents: finiteNumber(row.unitPriceUsdCents),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    grossLineTotalUsdCents: finiteNumber(row.grossLineTotalUsdCents),
    allocatedDiscountUsdCents: finiteNumber(row.allocatedDiscountUsdCents),
    netLineTotalUsdCents: finiteNumber(row.netLineTotalUsdCents),
    profitUsdCents: finiteNumber(row.profitUsdCents),
    allocatedDiscountPaymentMinor: finiteNumber(row.allocatedDiscountPaymentMinor),
    netLineTotalMinor: finiteNumber(row.netLineTotalMinor),
  }
}

/** Runtime receipt snapshot keys some backends attach to a sale DTO. */
const SALE_RUNTIME_KEYS = [
  'receipt',
  'receiptSnapshot',
  'receipt_snapshot',
  'snapshot',
  'businessTime',
  'timeZone',
] as const

/**
 * Defensive map of a `SaleDto` (review M8). Every money field is
 * coalesced to a finite number, nullable money stays `null`, and
 * `warnings`/`lines` default to `[]` — a partial backend response renders
 * zeros instead of throwing. Runtime receipt-snapshot keys are preserved
 * so `receiptFromSale` keeps preferring the frozen snapshot.
 */
export function mapSaleDto(raw: unknown): SaleDto {
  const row = objectOrNull(raw) ?? {}
  const dto: SaleDto = {
    id: finiteNumber(row.id),
    receiptNo: textOr(row.receiptNo),
    shiftId: finiteNumber(row.shiftId),
    businessDate: textOr(row.businessDate),
    createdAt: textOr(row.createdAt),
    status: row.status === 'refunded' ? 'refunded' : 'completed',
    subtotalUsdCents: finiteNumber(row.subtotalUsdCents),
    discountUsdCents: finiteNumber(row.discountUsdCents),
    netUsdCents: finiteNumber(row.netUsdCents),
    paymentMethod: paymentMethodOf(row.paymentMethod),
    paymentCurrency: currencyOf(row.paymentCurrency, 'USD'),
    rateId: nullableFiniteNumber(row.rateId),
    rateUnitsPerUsd: nullableTextOr(row.rateUnitsPerUsd),
    convertedSubtotalMinor: finiteNumber(row.convertedSubtotalMinor),
    discountPaymentMinor: finiteNumber(row.discountPaymentMinor),
    discountCurrency: currencyOf(row.discountCurrency, 'USD'),
    totalDueMinor: finiteNumber(row.totalDueMinor),
    tenderedMinor: nullableFiniteNumber(row.tenderedMinor),
    changeMinor: nullableFiniteNumber(row.changeMinor),
    shamcashReceiptNo: nullableTextOr(row.shamcashReceiptNo),
    duplicateAcknowledged: row.duplicateAcknowledged === true,
    warnings: stringList(row.warnings),
    lines: Array.isArray(row.lines) ? row.lines.map(mapSaleLine) : [],
  }
  const shop = mapShop(row.shop)
  if (shop !== undefined) dto.shop = shop
  const target = dto as unknown as Record<string, unknown>
  for (const key of SALE_RUNTIME_KEYS) {
    if (row[key] !== undefined) target[key] = row[key]
  }
  return dto
}

/**
 * Defensive map of a canonical `RefundDto` (review M8). Same coalescing
 * rule as {@link mapSaleDto}: missing/NaN money renders as 0, missing
 * `receiptSnapshot` renders as `null`.
 */
export function mapRefundDto(raw: unknown): CanonicalRefundDto {
  const row = objectOrNull(raw) ?? {}
  const receiptSnapshot = objectOrNull(row.receiptSnapshot)
  return {
    id: finiteNumber(row.id),
    saleId: finiteNumber(row.saleId),
    shiftId: finiteNumber(row.shiftId),
    businessDate: textOr(row.businessDate),
    createdAt: textOr(row.createdAt),
    subtotalUsdCents: finiteNumber(row.subtotalUsdCents),
    discountUsdCents: finiteNumber(row.discountUsdCents),
    netUsdCents: finiteNumber(row.netUsdCents),
    paymentMethod: paymentMethodOf(row.paymentMethod),
    paymentCurrency: currencyOf(row.paymentCurrency, 'USD'),
    rateId: nullableFiniteNumber(row.rateId),
    rateUnitsPerUsd: nullableTextOr(row.rateUnitsPerUsd),
    convertedSubtotalMinor: finiteNumber(row.convertedSubtotalMinor),
    discountPaymentMinor: finiteNumber(row.discountPaymentMinor),
    totalDueMinor: finiteNumber(row.totalDueMinor),
    externalRef: nullableTextOr(row.externalRef),
    reason:
      typeof row.reason === 'string' && row.reason.trim() !== ''
        ? (row.reason as ReturnReason)
        : null,
    note: nullableText(row.note),
    shamcashSentConfirmed: row.shamcashSentConfirmed === true,
    actor: nullableTextOr(row.actor),
    clientRequestId: textOr(row.clientRequestId),
    receiptSnapshot: receiptSnapshot as CanonicalRefundDto['receiptSnapshot'],
    items: Array.isArray(row.items)
      ? row.items.map((rawItem) => {
          const item = objectOrNull(rawItem) ?? {}
          return {
            saleItemId: finiteNumber(item.saleItemId),
            productId: finiteNumber(item.productId),
            sku: textOr(item.sku),
            nameEn: nullableText(item.nameEn),
            nameAr: nullableText(item.nameAr),
            qty: finiteNumber(item.qty),
            unitPriceUsdCents: finiteNumber(item.unitPriceUsdCents),
            unitCostUsdCents: finiteNumber(item.unitCostUsdCents),
            refundUsdCents: finiteNumber(item.refundUsdCents),
            refundPaymentMinor: finiteNumber(item.refundPaymentMinor),
            costUsdCents: finiteNumber(item.costUsdCents),
            restock: item.restock !== false,
            reason: nullableText(item.reason),
          }
        })
      : [],
  }
}

/**
 * Idempotency key for every financial/stock POST (sales, refunds,
 * purchases, adjustments). Retries of the same intent reuse the id so the
 * server can return the original result instead of double-posting.
 */
export function newClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // randomUUID requires a secure context; plain-HTTP LAN dev falls back here.
  const random = () => Math.random().toString(16).slice(2, 10)
  return `${Date.now().toString(16)}-${random()}-${random()}`
}

export const productsApi = {
  /** GET `/api/products?active=1` (+ `q`/`categoryId` passthrough). */
  async list(params: ProductListParams = {}): Promise<ProductSummary[]> {
    const search = new URLSearchParams()
    const active =
      params.active === undefined
        ? '1'
        : typeof params.active === 'boolean'
          ? params.active
            ? '1'
            : '0'
          : params.active
    if (active) search.set('active', active)
    if (params.categoryId !== undefined && params.categoryId !== null) {
      search.set('categoryId', String(params.categoryId))
    }
    const q = params.q?.trim()
    if (q) search.set('q', q)
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/products${query ? `?${query}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapProduct) : []
  },

  async create(input: ProductInput): Promise<ProductSummary> {
    return mapProduct(
      await requestJson<unknown>('/products', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async update(id: number, patch: ProductPatchInput): Promise<ProductSummary> {
    return mapProduct(
      await requestJson<unknown>(`/products/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    )
  },

  /** Archive = `update(id, { active: false })` (referenced rows are never deleted). */
  async archive(id: number): Promise<ProductSummary> {
    return productsApi.update(id, { active: false })
  },

  /**
   * `DELETE /api/products/:id` — permanent removal, only for a product
   * that has never been sold or purchased. Throws `ApiRequestError` with
   * code `PRODUCT_IN_USE` (409) when history exists; archive instead.
   */
  async remove(id: number): Promise<void> {
    await requestJson<unknown>(`/products/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },

  /**
   * `POST /api/products/:id/adjust` (Task 7). Accepts either the bare
   * product DTO or a `{ product }` wrapper; a below-zero result surfaces
   * as `ApiRequestError` with code `INSUFFICIENT_STOCK` (422).
   */
  async adjust(id: number, input: AdjustInput): Promise<ProductSummary> {
    const body = await requestJson<unknown>(`/products/${id}/adjust`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
    const wrapped = (body ?? {}) as Record<string, unknown>
    return mapProduct(wrapped.product ?? body)
  },
}

export const categoriesApi = {
  /**
   * GET `/api/categories` — active only, unless `includeInactive` is set
   * (object form, or a bare boolean for convenience).
   */
  async list(params: { includeInactive?: boolean } | boolean = {}): Promise<CategorySummary[]> {
    const includeInactive = typeof params === 'boolean' ? params : params.includeInactive === true
    const rows = await requestJson<unknown[]>(
      `/categories${includeInactive ? '?includeInactive=1' : ''}`,
    )
    return Array.isArray(rows) ? rows.map(mapCategory) : []
  },

  async create(input: CategoryInput): Promise<CategorySummary> {
    return mapCategory(
      await requestJson<unknown>('/categories', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async update(id: number, patch: CategoryPatchInput): Promise<CategorySummary> {
    return mapCategory(
      await requestJson<unknown>(`/categories/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    )
  },

  /** Archive = `update(id, { active: false })`. */
  async archive(id: number): Promise<CategorySummary> {
    return categoriesApi.update(id, { active: false })
  },

  /**
   * `DELETE /api/categories/:id` — only when no product references it.
   * Throws `ApiRequestError` with code `CATEGORY_IN_USE` (409) otherwise.
   */
  async remove(id: number): Promise<void> {
    await requestJson<unknown>(`/categories/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },
}

export const inventoryApi = {
  /** GET `/api/inventory/kpis` → {@link KpiDto} (C14 low-stock definition). */
  async kpis(): Promise<KpiDto> {
    const row = (await requestJson<unknown>('/inventory/kpis')) as Record<string, unknown>
    return {
      totalSkus: finiteNumber(row?.totalSkus),
      lowStockCount: finiteNumber(row?.lowStockCount),
      binsInUse: finiteNumber(row?.binsInUse),
      totalUnits: finiteNumber(row?.totalUnits),
      stockValueUsdCents: finiteNumber(row?.stockValueUsdCents),
    }
  },
}

/** One supplier row (`GET/POST/PATCH /api/suppliers`, Task 8). */
export interface SupplierDto {
  id: number
  name: string
  phone: string | null
  notes: string | null
  active: boolean
}

/** Create/edit payload for a supplier; `active: false` archives it. */
export interface SupplierInput {
  name: string
  phone?: string | null
  notes?: string | null
  active?: boolean
}

/** One received line of a purchase (`GET/POST /api/purchases`, Task 8). */
export interface PurchaseLineDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  unit: ProductUnit
  unitFactor: number
  qty: number
  baseQty: number
  unitCostUsdCents: number
  lineTotalUsdCents: number
}

/**
 * One purchase receipt (`GET/POST /api/purchases`, Task 8).
 *
 * `totalCostUsdCents` is server-computed (`Σ qty × unitCostUsdCents`) and
 * the supplier name is joined at read time.
 */
export interface PurchaseDto {
  id: number
  supplierId: number
  supplierName: string
  invoiceRef: string | null
  note: string | null
  receivedAt: string
  totalCostUsdCents: number
  actor: string | null
  clientRequestId: string
  createdAt: string
  updatedAt: string | null
  updatedBy: string | null
  paidUsdCents: number
  balanceUsdCents: number
  paymentStatus: PurchasePaymentStatus
  lines: PurchaseLineDto[]
}

export interface PurchaseLineInput {
  productId: number
  qty: number
  unit?: ProductUnit
  unitCostUsdCents: number
}

/** `POST /api/purchases` payload (server computes all totals). */
export interface PurchaseInput {
  clientRequestId: string
  supplierId: number
  invoiceRef?: string | null
  note?: string | null
  receivedDate?: string
  lines: PurchaseLineInput[]
}

/** `PATCH /api/purchases/:id` payload — full target state. */
export interface PurchaseUpdateInput {
  clientRequestId: string
  supplierId: number
  invoiceRef?: string | null
  note?: string | null
  receivedDate?: string
  lines: PurchaseLineInput[]
}

/** One supplier payment voucher (`GET /api/supplier-payments`). */
export interface SupplierPaymentDto {
  id: number
  supplierId: number
  supplierName: string
  purchaseId: number
  amountUsdCents: number
  method: PaymentMethod
  reference: string | null
  note: string | null
  paidAt: string
  actor: string | null
  clientRequestId: string
  voidedAt: string | null
  createdAt: string
}

export interface SupplierPaymentInput {
  clientRequestId: string
  purchaseId: number
  amountUsdCents: number
  method: PaymentMethod
  reference?: string | null
  note?: string | null
}

/** Typed API failure carrying the server error envelope's `code`. */
export class ApiRequestError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiRequestError'
    this.code = code
    this.status = status
    this.details = details
  }
}

/** Fetch + parse JSON, raising {@link ApiRequestError} on failures. */
async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers:
        init?.body === undefined
          ? undefined
          : { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch {
    throw new ApiRequestError('NETWORK_ERROR', 0, 'Network request failed')
  }

  const text = await response.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }

  if (!response.ok) {
    const envelope = body as Partial<ErrorEnvelope> | null
    throw new ApiRequestError(
      envelope?.error?.code ?? 'HTTP_ERROR',
      response.status,
      envelope?.error?.message ?? `Request failed with status ${response.status}`,
      envelope?.error?.details,
    )
  }

  return body as T
}

export const suppliersApi = {
  /** GET `/api/suppliers` — active only unless `includeInactive`. */
  async list(includeInactive = false): Promise<SupplierDto[]> {
    return requestJson<SupplierDto[]>(
      `/suppliers${includeInactive ? '?includeInactive=1' : ''}`,
    )
  },

  async create(input: SupplierInput): Promise<SupplierDto> {
    return requestJson<SupplierDto>('/suppliers', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  async update(
    id: number,
    patch: Partial<SupplierInput> & { active?: boolean },
  ): Promise<SupplierDto> {
    return requestJson<SupplierDto>(`/suppliers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  },
}

export const purchasesApi = {
  /** GET `/api/purchases?supplierId=&from=&to=` — newest first. */
  async list(params: { supplierId?: number; from?: string; to?: string } = {}): Promise<
    PurchaseDto[]
  > {
    const search = new URLSearchParams()
    if (params.supplierId !== undefined) search.set('supplierId', String(params.supplierId))
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    const query = search.toString()
    return requestJson<PurchaseDto[]>(`/purchases${query ? `?${query}` : ''}`)
  },

  async create(input: PurchaseInput): Promise<PurchaseDto> {
    return requestJson<PurchaseDto>('/purchases', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  async update(id: number, input: PurchaseUpdateInput): Promise<PurchaseDto> {
    return requestJson<PurchaseDto>(`/purchases/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    })
  },

  async remove(id: number, clientRequestId: string): Promise<{ id: number; deleted: boolean }> {
    return requestJson<{ id: number; deleted: boolean }>(`/purchases/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ clientRequestId }),
    })
  },
}

export const supplierPaymentsApi = {
  async list(
    params: { purchaseId?: number; supplierId?: number } = {},
  ): Promise<SupplierPaymentDto[]> {
    const search = new URLSearchParams()
    if (params.purchaseId !== undefined) search.set('purchaseId', String(params.purchaseId))
    if (params.supplierId !== undefined) search.set('supplierId', String(params.supplierId))
    const query = search.toString()
    return requestJson<SupplierPaymentDto[]>(`/supplier-payments${query ? `?${query}` : ''}`)
  },

  async create(input: SupplierPaymentInput): Promise<SupplierPaymentDto> {
    return requestJson<SupplierPaymentDto>('/supplier-payments', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  async void(id: number): Promise<{ id: number; voided: boolean }> {
    return requestJson<{ id: number; voided: boolean }>(`/supplier-payments/${id}`, {
      method: 'DELETE',
    })
  },
}

/** `POST /api/import/opening` — bulk opening stock pasted from a sheet. */
export interface OpeningImportResult {
  suppliersCreated: number
  categoriesCreated: number
  productsCreated: number
  productsUpdated: number
  lines: number
  totalCostUsdCents: number
  purchases: Array<{
    id: number
    supplierId: number
    supplierName: string
    lines: number
    totalCostUsdCents: number
    replayed: boolean
  }>
}

export const openingImportApi = {
  async create(input: {
    clientRequestId: string
    invoiceRef?: string | null
    note?: string | null
    rows: Array<{
      supplier: string
      category?: string | null
      sku?: string | null
      nameAr?: string | null
      nameEn?: string | null
      unit?: ProductUnit
      qty: number
      unitCostUsdCents: number
    }>
  }): Promise<OpeningImportResult> {
    return requestJson<OpeningImportResult>('/import/opening', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },
}

/** `GET /api/sales` filters; dates are inclusive `YYYY-MM-DD` business dates. */
export interface SalesListParams {
  from?: string
  to?: string
  shiftId?: number
}

export const salesApi = {
  /** GET `/api/sales?from=&to=&shiftId=` — full sale DTOs, newest first. */
  async list(params: SalesListParams = {}): Promise<SaleDto[]> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.shiftId !== undefined) search.set('shiftId', String(params.shiftId))
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/sales${query ? `?${query}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapSaleDto) : []
  },

  /** GET `/api/sales/:id` — one sale with lines (`404 SALE_NOT_FOUND`). */
  async get(id: number): Promise<SaleDto> {
    return mapSaleDto(await requestJson<unknown>(`/sales/${id}`))
  },

  /**
   * POST `/api/sales` — server-authoritative checkout (Task 11). Errors
   * surface as {@link ApiRequestError} with `details` preserved, notably
   * `409 DUPLICATE_SHAMCASH` (`details.earlier`) and the 422 codes
   * (`NO_OPEN_SHIFT`, `RATE_NOT_SET`, `INSUFFICIENT_STOCK`,
   * `PRICE_NOT_ABOVE_COST`, `INSUFFICIENT_TENDER`,
   * `ZERO_TOTAL_SHAMCASH`). Replaying the same `clientRequestId`
   * returns the original sale (200).
   */
  async create(input: SaleRequest): Promise<SaleDto> {
    return mapSaleDto(
      await requestJson<unknown>('/sales', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },
}

/**
 * A recorded refund (`POST /api/sales/:id/refunds`, Task 14).
 * Canonical shape lives in `shared/types.ts` (frozen by the refunds
 * route); re-exported here for client callers.
 */
export type RefundDto = CanonicalRefundDto

/** `POST /api/sales/:id/refunds` payload (Task 14). */
export interface RefundCreateInput {
  clientRequestId: string
  lines?: Array<{
    saleItemId?: number
    productId?: number
    qty: number
    restock?: boolean
  }>
  reason?: ReturnReason
  note?: string | null
  shamcashSentConfirmed?: boolean
  externalRef?: string | null
}

export const refundsApi = {
  /**
   * Create a partial or full customer return. Omit `lines` to return all
   * remaining quantities. Errors surface as {@link ApiRequestError}.
   */
  async create(saleId: number, input: RefundCreateInput): Promise<RefundDto> {
    return mapRefundDto(
      await requestJson<unknown>(`/sales/${saleId}/refunds`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async list(
    params: { from?: string; to?: string; saleId?: number } = {},
  ): Promise<RefundDto[]> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.saleId !== undefined) search.set('saleId', String(params.saleId))
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/returns${query ? `?${query}` : ''}`)
    return (Array.isArray(rows) ? rows : []).map(mapRefundDto)
  },
}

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

function mapExpense(raw: unknown): ExpenseDto {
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
/* Rates / shifts / settings (folded from the temp shiftSettings      */
/* module; strings now live in the settings/shift catalog namespaces) */
/* ------------------------------------------------------------------ */

/** `GET /api/rates` response (`date` defaults to today in the store tz). */
export interface RatesResponse {
  date: string
  rates: { TL: FxRate | null; SYP: FxRate | null }
}

/** `GET /api/shifts/current` response. */
export interface CurrentShiftResponse {
  open: ShiftDto | null
}

/** `POST /api/shifts/:id/close` payload. */
export interface ShiftClosePayload {
  countedCash: Record<CurrencyCode, number>
  countedShamCash: Record<CurrencyCode, number>
  notes?: string
}

export type SettingsMap = Record<string, string>

/** `GET /api/settings` → every setting row as `key → value`. */
export function fetchSettings(): Promise<SettingsMap> {
  return requestJson<SettingsMap>('/settings')
}

/** `PUT /api/settings` → refreshed map. */
export function saveSettings(values: SettingsMap): Promise<SettingsMap> {
  return requestJson<SettingsMap>('/settings', {
    method: 'PUT',
    body: JSON.stringify({ values }),
  })
}

/** `GET /api/rates` (optionally for a specific `YYYY-MM-DD`). */
export function fetchRates(date?: string): Promise<RatesResponse> {
  const query = date ? `?date=${encodeURIComponent(date)}` : ''
  return requestJson<RatesResponse>(`/rates${query}`)
}

/** `POST /api/rates` — append-only revision; returns the new `FxRate`. */
export function saveRate(input: {
  currency: 'TL' | 'SYP'
  effectiveDate: string
  unitsPerUsd: string
}): Promise<FxRate> {
  return requestJson<FxRate>('/rates', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/** `GET /api/shifts/current` → `{ open: ShiftDto | null }`. */
export function fetchCurrentShift(): Promise<CurrentShiftResponse> {
  return requestJson<CurrentShiftResponse>('/shifts/current')
}

/** `POST /api/shifts/open` → `201 ShiftDto`. */
export function openShift(floats: Record<CurrencyCode, number>): Promise<ShiftDto> {
  return requestJson<ShiftDto>('/shifts/open', {
    method: 'POST',
    body: JSON.stringify({ floats }),
  })
}

/** `POST /api/shifts/:id/close` → `200 ShiftDto` with expected/variance. */
export function closeShift(id: number, payload: ShiftClosePayload): Promise<ShiftDto> {
  return requestJson<ShiftDto>(`/shifts/${id}/close`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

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

// Appended import keeps the block self-contained (the top import list is
// shared with every other section of this client).
import type { ShiftCurrencyTotalDto } from '../../shared/types'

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

/** Every CSV the backend can flatten (`type` query param). */
export type ReportExportType =
  | 'daily'
  | 'profit'
  | 'top-sellers'
  | 'stock'
  | 'low-stock'
  | 'reconciliation'
  | 'purchases'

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
}

/** Append only the params that are set, so server defaults still apply. */
function reportQuery(type: ReportExportType, params: ReportParams): string {
  const search = new URLSearchParams({ type })
  if (params.date) search.set('date', params.date)
  if (params.from) search.set('from', params.from)
  if (params.to) search.set('to', params.to)
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  if (params.shiftId !== undefined) search.set('shiftId', String(params.shiftId))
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

  /**
   * Same-origin CSV download URL (`GET /api/reports/export.csv`) for the
   * same rows the screen shows. Use directly as an `<a href download>`:
   * the Access cookie rides along in production, set by the server.
   */
  exportCsvUrl(type: ReportExportType, params: ReportParams = {}): string {
    return `${API_BASE}/reports/export.csv?${reportQuery(type, params)}`
  },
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

export const backupApi = {
  /** `GET /api/backup` — folder, live database size and existing snapshots. */
  status(): Promise<BackupStatusDto> {
    return requestJson<BackupStatusDto>('/backup')
  },

  /** `POST /api/backup` — take a snapshot now. */
  create(): Promise<BackupFileDto> {
    return requestJson<BackupFileDto>('/backup', { method: 'POST' })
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

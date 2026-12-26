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
  SaleLineDto as SharedSaleLineDto,
  SaleRequest,
  SecondaryUnit,
  ShiftDto,
  ShopSnapshot,
} from '../../shared/types'

/** Client sale line with the v3 optional promotion fields. */
export interface SaleLineDtoV2 extends SharedSaleLineDto {
  promoDiscountMinor?: number
  promoDiscountUsdCents?: number
}

/** Re-exported under the legacy name with additive optional v3 fields. */
export type SaleLineDto = SaleLineDtoV2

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
  /** v2 additions (optional so legacy fixtures keep compiling). */
  salePriceUsdCents?: number
  barcode?: string | null
  description?: string | null
  taxRateBp?: number | null
  isFavorite?: boolean
  lowStockThreshold?: number | null
  categoryNameEn?: string | null
  categoryNameAr?: string | null
  categoryColor?: string | null
  categoryIcon?: string | null
  /** v3 pricing fields (optional; null when unset). */
  wholesalePriceUsdCents?: number | null
  salePriceTlMinor?: number | null
  salePriceSypMinor?: number | null
  /** v3 product image metadata. */
  hasImage?: boolean
  imageUpdatedAt?: string | null
}

/** One category tab (`GET /api/categories`). At least one name is set. */
export interface CategorySummary {
  id: number
  nameEn: string | null
  nameAr: string | null
  active: boolean
  /** v2 additions (mapped with defaults for legacy rows). */
  color: string
  icon: string
  sortOrder: number
  /** v4.1 hierarchical categories (additive). */
  parentId?: number | null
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
  salePriceUsdCents?: number
  barcode?: string | null
  description?: string | null
  taxRateBp?: number | null
  isFavorite?: boolean
  lowStockThreshold?: number | null
  /** v3 pricing fields (nullable to clear). */
  wholesalePriceUsdCents?: number | null
  salePriceTlMinor?: number | null
  salePriceSypMinor?: number | null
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
  /** v2 adds `opening` and `other` to the adjustment reasons. */
  reason: AdjustmentReason | 'opening' | 'other'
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
  color?: string
  icon?: string
  sortOrder?: number
  parentId?: number | null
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
    salePriceUsdCents: finiteNumber(row.salePriceUsdCents),
    barcode: nullableText(row.barcode),
    description: nullableText(row.description),
    taxRateBp: nullableFiniteNumber(row.taxRateBp),
    isFavorite: row.isFavorite === true,
    lowStockThreshold: nullableFiniteNumber(row.lowStockThreshold),
    categoryNameEn: nullableText(row.categoryNameEn),
    categoryNameAr: nullableText(row.categoryNameAr),
    categoryColor: nullableText(row.categoryColor),
    categoryIcon: nullableText(row.categoryIcon),
    wholesalePriceUsdCents: nullableFiniteNumber(row.wholesalePriceUsdCents),
    salePriceTlMinor: nullableFiniteNumber(row.salePriceTlMinor),
    salePriceSypMinor: nullableFiniteNumber(row.salePriceSypMinor),
    hasImage: row.hasImage === true,
    imageUpdatedAt: nullableText(row.imageUpdatedAt),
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
    color: nullableText(row.color) ?? '#1f5bd8',
    icon: nullableText(row.icon) ?? 'package',
    sortOrder: finiteNumber(row.sortOrder),
    parentId: nullableFiniteNumber(row.parentId),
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

/** v2 sale/refund payment method unions (API.md). */
export type SalePaymentMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit' | 'points'
export type RefundMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit'
export type SaleState = 'completed' | 'partially_refunded' | 'refunded'

function salePaymentMethodOf(value: unknown, fallback: SalePaymentMethod = 'cash'): SalePaymentMethod {
  return value === 'cash' ||
    value === 'shamcash' ||
    value === 'card' ||
    value === 'wallet' ||
    value === 'credit' ||
    value === 'points'
    ? value
    : fallback
}

function refundMethodOf(value: unknown, fallback: RefundMethod = 'cash'): RefundMethod {
  return value === 'cash' ||
    value === 'shamcash' ||
    value === 'card' ||
    value === 'wallet' ||
    value === 'credit'
    ? value
    : fallback
}

function saleStateOf(value: unknown, status: unknown): SaleState {
  if (value === 'partially_refunded' || value === 'refunded' || value === 'completed') {
    return value
  }
  return status === 'refunded' ? 'refunded' : 'completed'
}

/**
 * One per-method payment row of a v2 sale (API.md `SalePaymentDto`).
 * v3 adds the per-row currency and invoice-currency applied/tendered/change
 * fields (all optional so legacy rows/fixtures keep compiling).
 */
export interface SalePaymentDto {
  id: number
  saleId: number
  method: SalePaymentMethod
  amountMinor: number
  tenderedMinor: number | null
  changeMinor: number | null
  usdCents: number
  points: number
  reference: string | null
  shamcashReceiptNo: string | null
  currency?: CurrencyCode
  rateId?: number | null
  rateUnitsPerUsd?: string | null
  appliedInvoiceMinor?: number
  tenderedInvoiceMinor?: number | null
  changeInvoiceMinor?: number | null
}

function mapSalePayment(raw: unknown): SalePaymentDto {
  const row = objectOrNull(raw) ?? {}
  const payment: SalePaymentDto = {
    id: finiteNumber(row.id),
    saleId: finiteNumber(row.saleId),
    method: salePaymentMethodOf(row.method),
    amountMinor: finiteNumber(row.amountMinor),
    tenderedMinor: nullableFiniteNumber(row.tenderedMinor),
    changeMinor: nullableFiniteNumber(row.changeMinor),
    usdCents: finiteNumber(row.usdCents),
    points: finiteNumber(row.points),
    reference: nullableText(row.reference),
    shamcashReceiptNo: nullableText(row.shamcashReceiptNo),
  }
  if (row.currency === 'USD' || row.currency === 'TL' || row.currency === 'SYP') {
    payment.currency = row.currency
  }
  if (row.rateId !== undefined) payment.rateId = nullableFiniteNumber(row.rateId)
  if (row.rateUnitsPerUsd !== undefined) {
    payment.rateUnitsPerUsd = nullableTextOr(row.rateUnitsPerUsd)
  }
  if (row.appliedInvoiceMinor !== undefined) {
    payment.appliedInvoiceMinor = finiteNumber(row.appliedInvoiceMinor)
  }
  if (row.tenderedInvoiceMinor !== undefined) {
    payment.tenderedInvoiceMinor = nullableFiniteNumber(row.tenderedInvoiceMinor)
  }
  if (row.changeInvoiceMinor !== undefined) {
    payment.changeInvoiceMinor = nullableFiniteNumber(row.changeInvoiceMinor)
  }
  return payment
}

/**
 * Attach the v3 optional fields to a synthesized legacy payment row without
 * changing its enumerable shape (existing apiV2 tests compare it with
 * `toEqual`); reading `payment.currency` etc. still returns the values.
 */
function attachLegacyPaymentHints(
  payment: SalePaymentDto,
  hints: {
    currency: CurrencyCode
    rateId: number | null
    rateUnitsPerUsd: string | null
    appliedInvoiceMinor: number
    tenderedInvoiceMinor: number | null
    changeInvoiceMinor: number | null
  },
): SalePaymentDto {
  for (const [key, value] of Object.entries(hints)) {
    Object.defineProperty(payment, key, {
      value,
      enumerable: false,
      configurable: true,
      writable: true,
    })
  }
  return payment
}

/** v2 fields added on top of the shared `SaleDto` (all optional/additive). */
export interface SaleDtoExtras {
  customerId?: number | null
  customerName?: string | null
  note?: string | null
  taxUsdCents?: number
  taxPaymentMinor?: number
  taxInclusive?: boolean
  pointsEarned?: number
  pointsRedeemed?: number
  pointsPaidUsdCents?: number
  refundState?: SaleState
  cashier?: string | null
  payments?: SalePaymentDto[]
  /** v3 promotion totals and snapshot (legacy rows default 0 / []). */
  promoDiscountUsdCents?: number
  promoDiscountPaymentMinor?: number
  appliedPromotions?: Array<{
    promotionId: number
    name: string
    type: string
    discountMinor: number
  }>
}

export type SaleDtoV2 = Omit<SaleDto, 'lines'> & SaleDtoExtras & { lines: SaleLineDtoV2[] }

/** One sale line with every money field coalesced to a finite number. */
function mapSaleLine(raw: unknown): SaleLineDtoV2 {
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
    taxRateBp: finiteNumber(row.taxRateBp),
    taxUsdCents: finiteNumber(row.taxUsdCents),
    taxPaymentMinor: finiteNumber(row.taxPaymentMinor),
    promoDiscountMinor: finiteNumber(row.promoDiscountMinor),
    promoDiscountUsdCents: finiteNumber(row.promoDiscountUsdCents),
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
export function mapSaleDto(raw: unknown): SaleDtoV2 {
  const row = objectOrNull(raw) ?? {}
  const id = finiteNumber(row.id)
  const paymentMethod = paymentMethodOf(row.paymentMethod)
  const paymentCurrency = currencyOf(row.paymentCurrency, 'USD')
  const totalDueMinor = finiteNumber(row.totalDueMinor)
  const tenderedMinor = nullableFiniteNumber(row.tenderedMinor)
  const changeMinor = nullableFiniteNumber(row.changeMinor)
  const shamcashReceiptNo = nullableTextOr(row.shamcashReceiptNo)
  const netUsdCents = finiteNumber(row.netUsdCents)
  const rawPayments = Array.isArray(row.payments) ? row.payments : []
  // Legacy rows (no `sale_payments`) synthesize one row from the old fields.
  const payments: SalePaymentDto[] =
    rawPayments.length > 0
      ? rawPayments.map((entry) => {
          const mapped = mapSalePayment(entry)
          return { ...mapped, saleId: mapped.saleId || id }
        })
      : [
          attachLegacyPaymentHints(
            {
              id: 0,
              saleId: id,
              method: paymentMethod,
              amountMinor: totalDueMinor,
              tenderedMinor,
              changeMinor,
              usdCents: netUsdCents,
              points: 0,
              reference: null,
              shamcashReceiptNo,
            },
            {
              currency: paymentCurrency,
              rateId: nullableFiniteNumber(row.rateId),
              rateUnitsPerUsd: nullableTextOr(row.rateUnitsPerUsd),
              appliedInvoiceMinor: totalDueMinor,
              tenderedInvoiceMinor: tenderedMinor,
              changeInvoiceMinor: changeMinor,
            },
          ),
        ]
  const dto: SaleDtoV2 = {
    id,
    receiptNo: textOr(row.receiptNo),
    shiftId: finiteNumber(row.shiftId),
    businessDate: textOr(row.businessDate),
    createdAt: textOr(row.createdAt),
    status: row.status === 'refunded' ? 'refunded' : 'completed',
    subtotalUsdCents: finiteNumber(row.subtotalUsdCents),
    discountUsdCents: finiteNumber(row.discountUsdCents),
    netUsdCents,
    paymentMethod,
    paymentCurrency,
    rateId: nullableFiniteNumber(row.rateId),
    rateUnitsPerUsd: nullableTextOr(row.rateUnitsPerUsd),
    convertedSubtotalMinor: finiteNumber(row.convertedSubtotalMinor),
    discountPaymentMinor: finiteNumber(row.discountPaymentMinor),
    discountCurrency: currencyOf(row.discountCurrency, 'USD'),
    totalDueMinor,
    tenderedMinor,
    changeMinor,
    shamcashReceiptNo,
    duplicateAcknowledged: row.duplicateAcknowledged === true,
    warnings: stringList(row.warnings),
    lines: Array.isArray(row.lines) ? row.lines.map(mapSaleLine) : [],
    customerId: nullableFiniteNumber(row.customerId),
    customerName: nullableText(row.customerName),
    note: nullableText(row.note),
    taxUsdCents: finiteNumber(row.taxUsdCents),
    taxPaymentMinor: finiteNumber(row.taxPaymentMinor),
    taxInclusive: row.taxInclusive === true,
    pointsEarned: finiteNumber(row.pointsEarned),
    pointsRedeemed: finiteNumber(row.pointsRedeemed),
    pointsPaidUsdCents: finiteNumber(row.pointsPaidUsdCents),
    refundState: saleStateOf(row.refundState, row.status),
    cashier: nullableText(row.cashier),
    payments,
    promoDiscountUsdCents: finiteNumber(row.promoDiscountUsdCents),
    promoDiscountPaymentMinor: finiteNumber(row.promoDiscountPaymentMinor),
    appliedPromotions: Array.isArray(row.appliedPromotions)
      ? row.appliedPromotions.map((entry) => {
          const promo = objectOrNull(entry) ?? {}
          return {
            promotionId: finiteNumber(promo.promotionId),
            name: textOr(promo.name),
            type: textOr(promo.type),
            discountMinor: finiteNumber(promo.discountMinor),
          }
        })
      : [],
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
/** v2 additions on top of the canonical refund DTO (all optional). */
export interface RefundDtoExtras {
  refundMethod?: RefundMethod
  reasonText?: string | null
  taxUsdCents?: number
  taxPaymentMinor?: number
  pointsReversed?: number
  creditUsdCents?: number
}

export type RefundDtoV2 = CanonicalRefundDto & RefundDtoExtras

export function mapRefundDto(raw: unknown): RefundDtoV2 {
  const row = objectOrNull(raw) ?? {}
  const receiptSnapshot = objectOrNull(row.receiptSnapshot)
  const paymentMethod = paymentMethodOf(row.paymentMethod)
  return {
    id: finiteNumber(row.id),
    saleId: finiteNumber(row.saleId),
    shiftId: finiteNumber(row.shiftId),
    businessDate: textOr(row.businessDate),
    createdAt: textOr(row.createdAt),
    subtotalUsdCents: finiteNumber(row.subtotalUsdCents),
    discountUsdCents: finiteNumber(row.discountUsdCents),
    netUsdCents: finiteNumber(row.netUsdCents),
    paymentMethod,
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
            taxUsdCents: finiteNumber(item.taxUsdCents),
            taxPaymentMinor: finiteNumber(item.taxPaymentMinor),
          }
        })
      : [],
    refundMethod: refundMethodOf(row.refundMethod ?? paymentMethod),
    reasonText: nullableText(row.reasonText),
    taxUsdCents: finiteNumber(row.taxUsdCents),
    taxPaymentMinor: finiteNumber(row.taxPaymentMinor),
    pointsReversed: finiteNumber(row.pointsReversed),
    creditUsdCents: finiteNumber(row.creditUsdCents),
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

  /** `POST /api/products/generate-barcode` → unique EAN-13 (`200…`). */
  async generateBarcode(): Promise<string> {
    const body = await requestJson<unknown>('/products/generate-barcode', {
      method: 'POST',
      body: JSON.stringify({}),
    })
    const row = (body ?? {}) as Record<string, unknown>
    return textOr(row.barcode)
  },

  /** `PUT /api/products/:id/image` `{dataUrl}` → updated product DTO. */
  async uploadImage(id: number, dataUrl: string): Promise<ProductSummary> {
    return mapProduct(
      await requestJson<unknown>(`/products/${id}/image`, {
        method: 'PUT',
        body: JSON.stringify({ dataUrl }),
      }),
    )
  },

  /** `DELETE /api/products/:id/image` → updated product DTO. */
  async removeImage(id: number): Promise<ProductSummary> {
    return mapProduct(
      await requestJson<unknown>(`/products/${id}/image`, {
        method: 'DELETE',
        body: JSON.stringify({}),
      }),
    )
  },
}

/** Same-origin URL for a product image (cache-busted by `imageUpdatedAt`). */
export function productImageUrl(id: number, version?: string | null): string {
  return `${API_BASE}/products/${id}/image${version ? `?v=${encodeURIComponent(version)}` : ''}`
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

/** v2 inventory KPI additions (all optional on old backends → default 0). */
export interface InventoryKpis extends KpiDto {
  outOfStockCount: number
  activeProducts: number
  retailStockValueUsdCents: number
}

export type StockMovementKind =
  | 'sale'
  | 'return'
  | 'purchase'
  | 'adjustment'
  | 'damage'
  | 'opening'
  | 'other'

/** One row of `GET /api/inventory/movements` (API.md). */
export interface StockMovementDto {
  id: number
  productId: number
  productNameEn: string | null
  productNameAr: string | null
  sku: string
  categoryColor: string | null
  categoryIcon: string | null
  kind: StockMovementKind
  rawType: string
  qtyChange: number
  qtyBefore: number
  qtyAfter: number
  unitCostUsdCents: number
  referenceType: string | null
  referenceId: number | null
  note: string | null
  reason: string | null
  actor: string | null
  createdAt: string
}

const MOVEMENT_KINDS: readonly StockMovementKind[] = [
  'sale',
  'return',
  'purchase',
  'adjustment',
  'damage',
  'opening',
  'other',
]

function movementKindOf(value: unknown): StockMovementKind {
  return typeof value === 'string' && (MOVEMENT_KINDS as readonly string[]).includes(value)
    ? (value as StockMovementKind)
    : 'adjustment'
}

function mapStockMovement(raw: unknown): StockMovementDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    productId: finiteNumber(row.productId),
    productNameEn: nullableText(row.productNameEn),
    productNameAr: nullableText(row.productNameAr),
    sku: textOr(row.sku),
    categoryColor: nullableText(row.categoryColor),
    categoryIcon: nullableText(row.categoryIcon),
    kind: movementKindOf(row.kind),
    rawType: textOr(row.rawType),
    qtyChange: finiteNumber(row.qtyChange),
    qtyBefore: finiteNumber(row.qtyBefore),
    qtyAfter: finiteNumber(row.qtyAfter),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    referenceType: nullableText(row.referenceType),
    referenceId: nullableFiniteNumber(row.referenceId),
    note: nullableText(row.note),
    reason: nullableText(row.reason),
    actor: nullableText(row.actor),
    createdAt: textOr(row.createdAt),
  }
}

export const inventoryApi = {
  /** GET `/api/inventory/kpis` → {@link KpiDto} (C14 low-stock definition). */
  async kpis(): Promise<InventoryKpis> {
    const row = (await requestJson<unknown>('/inventory/kpis')) as Record<string, unknown>
    return {
      totalSkus: finiteNumber(row?.totalSkus),
      lowStockCount: finiteNumber(row?.lowStockCount),
      binsInUse: finiteNumber(row?.binsInUse),
      totalUnits: finiteNumber(row?.totalUnits),
      stockValueUsdCents: finiteNumber(row?.stockValueUsdCents),
      outOfStockCount: finiteNumber(row?.outOfStockCount),
      activeProducts: finiteNumber(row?.activeProducts),
      retailStockValueUsdCents: finiteNumber(row?.retailStockValueUsdCents),
    }
  },

  /** `GET /api/inventory/movements?productId=&kind=&q=&limit=` — newest first. */
  async movements(
    params: { productId?: number; kind?: StockMovementKind | string; q?: string; limit?: number } = {},
  ): Promise<StockMovementDto[]> {
    const search = new URLSearchParams()
    if (params.productId !== undefined && params.productId !== null) {
      search.set('productId', String(params.productId))
    }
    if (params.kind && params.kind !== 'all') search.set('kind', params.kind)
    const q = params.q?.trim()
    if (q) search.set('q', q)
    if (params.limit !== undefined) search.set('limit', String(params.limit))
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/inventory/movements${query ? `?${query}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapStockMovement) : []
  },
}

/** One supplier row (`GET/POST/PATCH /api/suppliers`, Task 8). */
export interface SupplierDto {
  id: number
  name: string
  phone: string | null
  notes: string | null
  active: boolean
  /** v2 additions. */
  email?: string | null
  address?: string | null
  /** v5.0 payment term in days (additive). */
  paymentTermDays?: number
}

/** Create/edit payload for a supplier; `active: false` archives it. */
export interface SupplierInput {
  name: string
  phone?: string | null
  notes?: string | null
  active?: boolean
  email?: string | null
  address?: string | null
  paymentTermDays?: number
}

/** One received line of a purchase (`GET/POST /api/purchases`, Task 8). */
export interface PurchaseLineDto {
  /** purchase_items.id — used by purchase returns (`purchaseItemId`). */
  id?: number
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
  /** v3 landed cost share and contracted effective line total (optional). */
  landedCostUsdCents?: number
  effectiveLineTotalUsdCents?: number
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
  /** v3 landed cost / purchase-returns additions (optional). */
  landedCostUsdCents?: number
  landedCostMethod?: 'value' | 'qty'
  landedCostNote?: string | null
  returnsTotalUsdCents?: number
  /** v5.0 purchase input VAT (optional). */
  taxRateBp?: number
  taxUsdCents?: number
  totalDueUsdCents?: number
}

/** Optional landed-cost allocation payload on purchase create/update. */
export interface PurchaseLandedCostInput {
  amountUsdCents: number
  method?: 'value' | 'qty'
  note?: string | null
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
  landedCost?: PurchaseLandedCostInput
  /** v5.0 purchase input VAT rate in basis points (0..10000). */
  taxRateBp?: number
}

/** `PATCH /api/purchases/:id` payload — full target state. */
export interface PurchaseUpdateInput {
  clientRequestId: string
  supplierId: number
  invoiceRef?: string | null
  note?: string | null
  receivedDate?: string
  lines: PurchaseLineInput[]
  landedCost?: PurchaseLandedCostInput
  taxRateBp?: number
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
export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      credentials: 'same-origin',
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

  /** `DELETE /api/suppliers/:id` — hard delete; 409 `SUPPLIER_IN_USE` if referenced. */
  async remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`/suppliers/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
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
  /** v2 filters. */
  customerId?: number
  query?: string
  status?: SaleState | 'all' | string
  /** 1/7/30/0 (0 = all time). */
  days?: number
  /** Server default 500, max 2000. */
  limit?: number
}

/** v2 checkout payload (adds split payments, discount, customer, note). */
export interface SalePaymentInput {
  method: SalePaymentMethod
  amountMinor?: number
  points?: number
  reference?: string | null
  shamcashReceiptNo?: string | null
  /** v3 cross-currency split row currency (defaults to `paymentCurrency`). */
  currency?: CurrencyCode
}

/** Manager approval (username + approval PIN) for cashier discounts/refunds. */
export interface ManagerApprovalInput {
  username: string
  pin: string
}

export interface SaleCreateInput {
  clientRequestId: string
  lines: Array<{
    productId: number
    qty: number
    unit?: ProductUnit
    unitPriceMinor?: number
    unitPriceUsdCents?: number
  }>
  paymentMethod?: PaymentMethod
  paymentCurrency: CurrencyCode
  tenderedMinor?: number | null
  shamcashReceiptNo?: string | null
  acknowledgeDuplicateShamcash?: boolean
  payments?: SalePaymentInput[]
  discountTotalMinor?: number
  customerId?: number | null
  note?: string | null
  cashier?: string | null
  /** v3 cashier discount limit override. */
  managerApproval?: ManagerApprovalInput
}

export const salesApi = {
  /** GET `/api/sales?from=&to=&shiftId=&customerId=&query=&status=&days=&limit=` — newest first. */
  async list(params: SalesListParams = {}): Promise<SaleDtoV2[]> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.shiftId !== undefined) search.set('shiftId', String(params.shiftId))
    if (params.customerId !== undefined && params.customerId !== null) {
      search.set('customerId', String(params.customerId))
    }
    const q = params.query?.trim()
    if (q) search.set('query', q)
    if (params.status && params.status !== 'all') search.set('status', params.status)
    if (params.days !== undefined) search.set('days', String(params.days))
    if (params.limit !== undefined) search.set('limit', String(params.limit))
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/sales${query ? `?${query}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapSaleDto) : []
  },

  /** GET `/api/sales/:id` — one sale with lines (`404 SALE_NOT_FOUND`). */
  async get(id: number): Promise<SaleDtoV2> {
    return mapSaleDto(await requestJson<unknown>(`/sales/${id}`))
  },

  /**
   * POST `/api/sales` — server-authoritative checkout. Errors surface as
   * {@link ApiRequestError} with `details` preserved, notably
   * `409 DUPLICATE_SHAMCASH` (`details.earlier`) and the 422 codes
   * (`NO_OPEN_SHIFT`, `RATE_NOT_SET`, `INSUFFICIENT_STOCK`,
   * `PRICE_NOT_ABOVE_COST`, `INSUFFICIENT_TENDER`, `INSUFFICIENT_PAYMENT`,
   * `ZERO_TOTAL_SHAMCASH`, `CUSTOMER_REQUIRED`, …). Replaying the same
   * `clientRequestId` returns the original sale (200).
   */
  async create(input: SaleCreateInput | SaleRequest): Promise<SaleDtoV2> {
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
  /** v2 additions. */
  refundMethod?: RefundMethod
  reasonText?: string | null
  restock?: boolean
  cashier?: string | null
  /** v3 manager approval when the actor lacks `refunds_manage`. */
  managerApproval?: ManagerApprovalInput
}

export const refundsApi = {
  /**
   * Create a partial or full customer return. Omit `lines` to return all
   * remaining quantities. Errors surface as {@link ApiRequestError}.
   */
  async create(saleId: number, input: RefundCreateInput): Promise<RefundDtoV2> {
    return mapRefundDto(
      await requestJson<unknown>(`/sales/${saleId}/refunds`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async list(
    params: { from?: string; to?: string; saleId?: number } = {},
  ): Promise<RefundDtoV2[]> {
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

/** v2 `FxRate` with the revision timestamp added by `/api/rates`. */
export interface FxRateV2 extends FxRate {
  createdAt?: string | null
}

function mapFxRate(raw: unknown): FxRateV2 | null {
  const row = objectOrNull(raw)
  if (row === null) return null
  return {
    id: finiteNumber(row.id),
    currency: row.currency === 'SYP' ? 'SYP' : 'TL',
    effectiveDate: textOr(row.effectiveDate),
    unitsPerUsd: textOr(row.unitsPerUsd),
    createdAt: nullableText(row.createdAt),
  }
}

/** `GET /api/rates` response (`date` defaults to today in the store tz). */
export interface RatesResponse {
  date: string
  /** Active non-USD currency only (TL ignored even if a legacy server echoes it). */
  rates: { SYP: FxRateV2 | null }
}

/** Per-currency drawer bucket pair used by shift summaries. */
export interface ShiftCurrencyBuckets {
  cash: number
  shamcash: number
}

export type ShiftBucketsByCurrency = Record<CurrencyCode, ShiftCurrencyBuckets>

/** `ShiftSummaryDto` (API.md): live for open shifts, stored for closed. */
export interface ShiftSummaryDto {
  shift: ShiftDto
  salesCount: number
  salesTotalUsdCents: number
  refundsCount: number
  refundsTotalUsdCents: number
  expensesTotalUsdCents: number
  expectedByCurrency: ShiftBucketsByCurrency
  countedByCurrency?: ShiftBucketsByCurrency
}

function emptyBuckets(): ShiftBucketsByCurrency {
  return {
    USD: { cash: 0, shamcash: 0 },
    TL: { cash: 0, shamcash: 0 },
    SYP: { cash: 0, shamcash: 0 },
  }
}

function mapBucketsByCurrency(raw: unknown): ShiftBucketsByCurrency {
  const result = emptyBuckets()
  const row = objectOrNull(raw)
  if (row === null) return result
  for (const code of ['USD', 'TL', 'SYP'] as const) {
    const bucket = objectOrNull(row[code])
    if (bucket === null) continue
    result[code] = {
      cash: finiteNumber(bucket.cash),
      shamcash: finiteNumber(bucket.shamcash),
    }
  }
  return result
}

function mapShiftSummary(raw: unknown): ShiftSummaryDto | null {
  const row = objectOrNull(raw)
  if (row === null || objectOrNull(row.shift) === null) return null
  return {
    shift: row.shift as ShiftDto,
    salesCount: finiteNumber(row.salesCount),
    salesTotalUsdCents: finiteNumber(row.salesTotalUsdCents),
    refundsCount: finiteNumber(row.refundsCount),
    refundsTotalUsdCents: finiteNumber(row.refundsTotalUsdCents),
    expensesTotalUsdCents: finiteNumber(row.expensesTotalUsdCents),
    expectedByCurrency: mapBucketsByCurrency(row.expectedByCurrency),
    ...(row.countedByCurrency !== undefined && row.countedByCurrency !== null
      ? { countedByCurrency: mapBucketsByCurrency(row.countedByCurrency) }
      : {}),
  }
}

/** `GET /api/shifts/current` response (v2 adds `summary`). */
export interface CurrentShiftResponse {
  open: ShiftDto | null
  summary?: ShiftSummaryDto | null
}

/** `POST /api/shifts/:id/close` payload. */
export interface ShiftClosePayload {
  countedCash: { USD: number; SYP: number; TL?: 0 }
  countedShamCash: { USD: number; SYP: number; TL?: 0 }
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

/** Typed view over the raw settings map (defaults match the server seeds). */
export interface ParsedSettingsV2 {
  shopNameAr: string
  shopNameEn: string
  cashierName: string
  shopPhone: string
  taxNumber: string
  shopAddressAr: string
  shopAddressEn: string
  timezone: string
  returnWindowDays: number
  /** Active currencies only; a legacy stored TL value normalizes to USD. */
  defaultCurrency: 'USD' | 'SYP'
  taxRateBp: number
  taxInclusive: boolean
  lowStockThreshold: number
  receiptFooter: string
  loyaltyEarnRate: number
  loyaltyPointValueUsdCents: number
  unitFactors: Record<SecondaryUnit, number>
  /** v3 printer settings. */
  printerEnabled: boolean
  printerConnection: 'network' | 'usb'
  printerHost: string
  printerPort: number
  printerName: string
  printerEncoding: 'cp1256' | 'utf8'
  printerCodepage: number
  printerCols: number
  autoPrintReceipt: boolean
  autoOpenDrawer: boolean
  printCopies: number
  receiptShowQr: boolean
  /** v3 labels. */
  labelWidthMm: number
  labelHeightMm: number
  labelShowCost: boolean
  /** v3 shifts / cash counting denominations (minor units). */
  blindShiftClose: boolean
  cashDenoms: { USD: number[]; SYP: number[] }
  /** v3 inventory reports. */
  reorderLeadDays: number
  reorderCoverDays: number
  deadStockDays: number
  /** v3 converted-price rounding step in minor units (0 = off). */
  roundingStepSyp: number
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : fallback
}

function parseIntClamped(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = parseNonNegativeInt(value, fallback)
  return Math.min(max, Math.max(min, parsed))
}

const DEFAULT_CASH_DENOMS = {
  USD: [10000, 5000, 2000, 1000, 500, 100, 50, 25, 10, 5, 1],
  SYP: [500000, 100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 25, 10, 5, 1],
} as const

function parseDenomList(value: string | undefined, fallback: readonly number[]): number[] {
  if (typeof value !== 'string' || value.trim() === '') return [...fallback]
  const tokens = value.split(',').map((token) => token.trim())
  if (tokens.length === 0 || tokens.length > 30) return [...fallback]
  const result: number[] = []
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return [...fallback]
    const parsed = Number(token)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return [...fallback]
    result.push(parsed)
  }
  return result
}

/** Parse the raw `settings` map into the typed v2 shape (defensive). */
export function parseSettingsV2(map: SettingsMap | null | undefined): ParsedSettingsV2 {
  const raw = map ?? {}
  const text = (key: string, fallback = ''): string =>
    typeof raw[key] === 'string' ? raw[key] : fallback
  // Legacy stored TL (or any unknown) defaults safely to USD in active UI.
  const parsedCurrency = currencyOf(raw['default_currency'], 'USD')
  const currency: 'USD' | 'SYP' = parsedCurrency === 'SYP' ? 'SYP' : 'USD'
  const intAt = (key: string, fallback: number, min: number, max: number): number =>
    parseIntClamped(raw[key], fallback, min, max)
  return {
    shopNameAr: text('shop_name_ar', 'برهومنز') || 'برهومنز',
    shopNameEn: text('shop_name_en', 'Barhomnz') || 'Barhomnz',
    cashierName: text('cashier_name', 'مدير المتجر'),
    shopPhone: text('shop_phone'),
    taxNumber: text('tax_number'),
    shopAddressAr: text('shop_address_ar'),
    shopAddressEn: text('shop_address_en'),
    timezone: text('timezone', 'Asia/Damascus') || 'Asia/Damascus',
    returnWindowDays: parseNonNegativeInt(raw['return_window_days'], 14),
    defaultCurrency: currency,
    taxRateBp: Math.min(10000, parseNonNegativeInt(raw['tax_rate_bp'], 0)),
    taxInclusive: raw['tax_inclusive'] === '1',
    lowStockThreshold: parseNonNegativeInt(raw['low_stock_threshold'], 0),
    receiptFooter: text('receipt_footer', 'شكرًا لتسوقكم معنا — نراكم قريبًا'),
    loyaltyEarnRate: parseNonNegativeInt(raw['loyalty_earn_rate'], 1),
    loyaltyPointValueUsdCents: parseNonNegativeInt(
      raw['loyalty_point_value_usd_cents'],
      1,
    ),
    unitFactors: {
      dozen: Math.max(1, parseNonNegativeInt(raw['unit_factor_dozen'], 12)),
      set: Math.max(1, parseNonNegativeInt(raw['unit_factor_set'], 1)),
      pack: Math.max(1, parseNonNegativeInt(raw['unit_factor_pack'], 1)),
      carton: Math.max(1, parseNonNegativeInt(raw['unit_factor_carton'], 1)),
    },
    printerEnabled: raw['printer_enabled'] === '1',
    printerConnection: raw['printer_connection'] === 'usb' ? 'usb' : 'network',
    printerHost: text('printer_host'),
    printerPort: intAt('printer_port', 9100, 1, 65535),
    printerName: text('printer_name'),
    printerEncoding: raw['printer_encoding'] === 'utf8' ? 'utf8' : 'cp1256',
    printerCodepage: intAt('printer_codepage', 22, 0, 255),
    printerCols: intAt('printer_cols', 42, 32, 64),
    autoPrintReceipt: raw['auto_print_receipt'] === '1',
    autoOpenDrawer: raw['auto_open_drawer'] === '1',
    printCopies: intAt('print_copies', 1, 1, 5),
    receiptShowQr: raw['receipt_show_qr'] !== '0',
    labelWidthMm: intAt('label_width_mm', 40, 20, 120),
    labelHeightMm: intAt('label_height_mm', 30, 15, 120),
    labelShowCost: raw['label_show_cost'] === '1',
    blindShiftClose: raw['blind_shift_close'] === '1',
    cashDenoms: {
      USD: parseDenomList(raw['cash_denom_usd'], DEFAULT_CASH_DENOMS.USD),
      SYP: parseDenomList(raw['cash_denom_syp'], DEFAULT_CASH_DENOMS.SYP),
    },
    reorderLeadDays: intAt('reorder_lead_days', 7, 0, 365),
    reorderCoverDays: intAt('reorder_cover_days', 14, 0, 365),
    deadStockDays: intAt('dead_stock_days', 60, 1, 3650),
    roundingStepSyp: parseNonNegativeInt(raw['rounding_step_syp'], 0),
  }
}

/** `GET /api/rates` (optionally for a specific `YYYY-MM-DD`). */
export async function fetchRates(date?: string): Promise<RatesResponse> {
  const query = date ? `?date=${encodeURIComponent(date)}` : ''
  const body = (await requestJson<unknown>(`/rates${query}`)) as Record<string, unknown>
  const ratesRow = objectOrNull(body?.rates)
  return {
    date: textOr(body?.date),
    rates: {
      SYP: mapFxRate(ratesRow?.['SYP']),
    },
  }
}

/** `POST /api/rates` — append-only revision; returns the new `FxRate`. */
export async function saveRate(input: {
  currency: 'SYP'
  effectiveDate: string
  unitsPerUsd: string
}): Promise<FxRateV2> {
  const raw = await requestJson<unknown>('/rates', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  const mapped = mapFxRate(raw)
  if (mapped !== null) return mapped
  return {
    id: 0,
    currency: input.currency,
    effectiveDate: input.effectiveDate,
    unitsPerUsd: input.unitsPerUsd,
    createdAt: null,
  }
}

/** `GET /api/shifts/current` → `{ open: ShiftDto | null, summary: ShiftSummaryDto | null }`. */
export async function fetchCurrentShift(): Promise<CurrentShiftResponse> {
  const body = (await requestJson<unknown>('/shifts/current')) as Record<string, unknown>
  return {
    open: (objectOrNull(body?.open) as ShiftDto | null) ?? null,
    summary: mapShiftSummary(body?.summary),
  }
}

/** `GET /api/shifts/history` → `ShiftSummaryDto[]` newest first. */
export async function fetchShiftHistory(): Promise<ShiftSummaryDto[]> {
  const rows = await requestJson<unknown[]>('/shifts/history')
  if (!Array.isArray(rows)) return []
  return rows
    .map(mapShiftSummary)
    .filter((entry): entry is ShiftSummaryDto => entry !== null)
}

/** `POST /api/shifts/open` → `201 ShiftDto`. Active currencies only. */
export function openShift(floats: { USD: number; SYP: number; TL?: 0 }): Promise<ShiftDto> {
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
}

export interface CustomerInput {
  name: string
  phone?: string | null
  email?: string | null
  address?: string | null
  notes?: string | null
  creditLimitUsdCents?: number | null
  paymentTermDays?: number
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
/* v2: purchase orders                                                */
/* ------------------------------------------------------------------ */

export type PurchaseOrderStatus = 'ordered' | 'partial' | 'received' | 'cancelled'

export interface PurchaseOrderDto {
  id: number
  poNo: string
  supplierId: number
  supplierName: string
  status: PurchaseOrderStatus
  expectedAt: string | null
  notes: string | null
  subtotalUsdCents: number
  totalUsdCents: number
  itemCount: number
  createdAt: string
  receivedAt: string | null
}

export interface PurchaseOrderItemDto {
  id: number
  purchaseOrderId: number
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  unit: ProductUnit
  unitFactor: number
  qty: number
  qtyReceived: number
  unitCostUsdCents: number
  totalUsdCents: number
}

export interface PurchaseOrderLinkedPurchaseDto {
  id: number
  invoiceRef: string | null
  totalCostUsdCents: number
  receivedAt: string | null
}

export interface PurchaseOrderDetailDto {
  purchaseOrder: PurchaseOrderDto
  items: PurchaseOrderItemDto[]
  purchases: PurchaseOrderLinkedPurchaseDto[]
}

export interface PurchaseOrderCreateInput {
  clientRequestId: string
  supplierId: number
  expectedAt?: string | null
  notes?: string | null
  items: Array<{
    productId: number
    qty: number
    unit?: ProductUnit
    unitCostUsdCents: number
  }>
}

export interface PurchaseOrderReceiveInput {
  clientRequestId: string
  items: Array<{ purchaseOrderItemId: number; qty: number }>
  note?: string | null
}

function purchaseOrderStatusOf(value: unknown): PurchaseOrderStatus {
  return value === 'partial' || value === 'received' || value === 'cancelled'
    ? value
    : 'ordered'
}

function mapPurchaseOrder(raw: unknown): PurchaseOrderDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    poNo: textOr(row.poNo),
    supplierId: finiteNumber(row.supplierId),
    supplierName: textOr(row.supplierName),
    status: purchaseOrderStatusOf(row.status),
    expectedAt: nullableText(row.expectedAt),
    notes: nullableText(row.notes),
    subtotalUsdCents: finiteNumber(row.subtotalUsdCents),
    totalUsdCents: finiteNumber(row.totalUsdCents),
    itemCount: finiteNumber(row.itemCount),
    createdAt: textOr(row.createdAt),
    receivedAt: nullableText(row.receivedAt),
  }
}

function mapPurchaseOrderItem(raw: unknown): PurchaseOrderItemDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    purchaseOrderId: finiteNumber(row.purchaseOrderId),
    productId: finiteNumber(row.productId),
    sku: textOr(row.sku),
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    unit: productUnit(row.unit),
    unitFactor: Math.max(Math.trunc(finiteNumber(row.unitFactor, 1)), 1),
    qty: finiteNumber(row.qty),
    qtyReceived: finiteNumber(row.qtyReceived),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    totalUsdCents: finiteNumber(row.totalUsdCents),
  }
}

function mapPurchaseOrderDetail(raw: unknown): PurchaseOrderDetailDto {
  const row = objectOrNull(raw) ?? {}
  return {
    purchaseOrder: mapPurchaseOrder(row.purchaseOrder ?? row),
    items: Array.isArray(row.items) ? row.items.map(mapPurchaseOrderItem) : [],
    purchases: Array.isArray(row.purchases)
      ? (row.purchases as Record<string, unknown>[]).map((entry) => ({
          id: finiteNumber(entry?.id),
          invoiceRef: nullableText(entry?.invoiceRef),
          totalCostUsdCents: finiteNumber(entry?.totalCostUsdCents),
          receivedAt: nullableText(entry?.receivedAt),
        }))
      : [],
  }
}

export const purchaseOrdersApi = {
  /** `GET /api/purchase-orders?status=&query=` — newest first. */
  async list(params: { status?: string; query?: string } = {}): Promise<PurchaseOrderDto[]> {
    const search = new URLSearchParams()
    if (params.status && params.status !== 'all') search.set('status', params.status)
    const q = params.query?.trim()
    if (q) search.set('query', q)
    const qs = search.toString()
    const rows = await requestJson<unknown[]>(`/purchase-orders${qs ? `?${qs}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapPurchaseOrder) : []
  },

  async get(id: number): Promise<PurchaseOrderDetailDto> {
    return mapPurchaseOrderDetail(await requestJson<unknown>(`/purchase-orders/${id}`))
  },

  async create(input: PurchaseOrderCreateInput): Promise<PurchaseOrderDetailDto> {
    return mapPurchaseOrderDetail(
      await requestJson<unknown>('/purchase-orders', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async receive(id: number, input: PurchaseOrderReceiveInput): Promise<PurchaseOrderDetailDto> {
    return mapPurchaseOrderDetail(
      await requestJson<unknown>(`/purchase-orders/${id}/receive`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },

  async cancel(id: number): Promise<PurchaseOrderDetailDto> {
    return mapPurchaseOrderDetail(
      await requestJson<unknown>(`/purchase-orders/${id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    )
  },
}

/* ------------------------------------------------------------------ */
/* v2: PIN lock (delegates to the auth helpers)                       */
/* ------------------------------------------------------------------ */

import {
  pinStatus,
  removePin as authRemovePin,
  setPin as authSetPin,
  verifyPin as authVerifyPin,
} from './auth'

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

function okResult(raw: unknown): { ok: boolean } {
  const row = objectOrNull(raw)
  return { ok: row === null ? true : row.ok !== false }
}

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

/* ------------------------------------------------------------------ */
/* v3: purchase returns + supplier price comparison                   */
/* ------------------------------------------------------------------ */

export interface PurchaseReturnItemDto {
  id: number
  purchaseItemId: number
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
  reason: string | null
}

export interface PurchaseReturnDto {
  id: number
  returnNo: string
  purchaseId: number
  supplierId: number
  supplierName: string
  businessDate: string
  reason: string | null
  note: string | null
  totalUsdCents: number
  actor: string | null
  clientRequestId: string
  createdAt: string
  items: PurchaseReturnItemDto[]
}

export interface PurchaseReturnLineInput {
  purchaseItemId: number
  qty: number
  reason?: string | null
}

export interface PurchaseReturnInput {
  clientRequestId: string
  purchaseId: number
  lines: PurchaseReturnLineInput[]
  reason?: string | null
  note?: string | null
}

function mapPurchaseReturnItem(raw: unknown): PurchaseReturnItemDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    purchaseItemId: finiteNumber(row.purchaseItemId),
    productId: finiteNumber(row.productId),
    sku: textOr(row.sku),
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    unit: productUnit(row.unit),
    unitFactor: Math.max(1, Math.trunc(finiteNumber(row.unitFactor, 1))),
    qty: finiteNumber(row.qty),
    baseQty: finiteNumber(row.baseQty),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    lineTotalUsdCents: finiteNumber(row.lineTotalUsdCents),
    reason: nullableText(row.reason),
  }
}

function mapPurchaseReturn(raw: unknown): PurchaseReturnDto {
  const row = objectOrNull(raw) ?? {}
  return {
    id: finiteNumber(row.id),
    returnNo: textOr(row.returnNo),
    purchaseId: finiteNumber(row.purchaseId),
    supplierId: finiteNumber(row.supplierId),
    supplierName: textOr(row.supplierName),
    businessDate: textOr(row.businessDate),
    reason: nullableText(row.reason),
    note: nullableText(row.note),
    totalUsdCents: finiteNumber(row.totalUsdCents),
    actor: nullableText(row.actor),
    clientRequestId: textOr(row.clientRequestId),
    createdAt: textOr(row.createdAt),
    items: Array.isArray(row.items) ? row.items.map(mapPurchaseReturnItem) : [],
  }
}

export const purchaseReturnsApi = {
  /** `GET /api/purchase-returns?purchaseId=&supplierId=` — newest first. */
  async list(
    params: { purchaseId?: number; supplierId?: number } = {},
  ): Promise<PurchaseReturnDto[]> {
    const search = new URLSearchParams()
    if (params.purchaseId !== undefined) search.set('purchaseId', String(params.purchaseId))
    if (params.supplierId !== undefined) search.set('supplierId', String(params.supplierId))
    const qs = search.toString()
    const rows = await requestJson<unknown[]>(`/purchase-returns${qs ? `?${qs}` : ''}`)
    return Array.isArray(rows) ? rows.map(mapPurchaseReturn) : []
  },

  async create(input: PurchaseReturnInput): Promise<PurchaseReturnDto> {
    return mapPurchaseReturn(
      await requestJson<unknown>('/purchase-returns', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    )
  },
}

export interface SupplierPriceSupplierDto {
  supplierId: number
  supplierName: string
  purchaseId: number
  receivedAt: string
  unit: ProductUnit
  unitCostUsdCents: number
  qty: number
  baseQty: number
  baseUnitCostUsdCents: number
}

export interface SupplierPriceRowDto {
  productId: number
  sku: string
  nameEn: string | null
  nameAr: string | null
  onHand: number
  baseUnit: BaseUnit
  latestSupplierId: number | null
  latestBaseUnitCostUsdCents: number | null
  bestSupplierId: number | null
  minBaseUnitCostUsdCents: number | null
  maxBaseUnitCostUsdCents: number | null
  suppliers: SupplierPriceSupplierDto[]
}

function mapSupplierPriceSupplier(raw: unknown): SupplierPriceSupplierDto {
  const row = objectOrNull(raw) ?? {}
  return {
    supplierId: finiteNumber(row.supplierId),
    supplierName: textOr(row.supplierName),
    purchaseId: finiteNumber(row.purchaseId),
    receivedAt: textOr(row.receivedAt),
    unit: productUnit(row.unit),
    unitCostUsdCents: finiteNumber(row.unitCostUsdCents),
    qty: finiteNumber(row.qty),
    baseQty: finiteNumber(row.baseQty),
    baseUnitCostUsdCents: finiteNumber(row.baseUnitCostUsdCents),
  }
}

function mapSupplierPriceRow(raw: unknown): SupplierPriceRowDto {
  const row = objectOrNull(raw) ?? {}
  return {
    productId: finiteNumber(row.productId),
    sku: textOr(row.sku),
    nameEn: nullableText(row.nameEn),
    nameAr: nullableText(row.nameAr),
    onHand: finiteNumber(row.onHand),
    baseUnit: row.baseUnit === 'kg' ? 'kg' : 'piece',
    latestSupplierId: nullableFiniteNumber(row.latestSupplierId),
    latestBaseUnitCostUsdCents: nullableFiniteNumber(row.latestBaseUnitCostUsdCents),
    bestSupplierId: nullableFiniteNumber(row.bestSupplierId),
    minBaseUnitCostUsdCents: nullableFiniteNumber(row.minBaseUnitCostUsdCents),
    maxBaseUnitCostUsdCents: nullableFiniteNumber(row.maxBaseUnitCostUsdCents),
    suppliers: Array.isArray(row.suppliers)
      ? row.suppliers.map(mapSupplierPriceSupplier)
      : [],
  }
}

export const supplierPricesApi = {
  /** `GET /api/supplier-prices?productId=` — per-product supplier costs. */
  async list(params: { productId?: number } = {}): Promise<SupplierPriceRowDto[]> {
    const query =
      params.productId !== undefined
        ? `?productId=${encodeURIComponent(String(params.productId))}`
        : ''
    const rows = await requestJson<unknown[]>(`/supplier-prices${query}`)
    return Array.isArray(rows) ? rows.map(mapSupplierPriceRow) : []
  },
}

export type { SaleDto } from '../../shared/types'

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

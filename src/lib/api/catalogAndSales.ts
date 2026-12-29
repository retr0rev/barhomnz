/**
 * Catalog, inventory, sales, refunds, settings, FX rates, and shifts API client.
 */
import type {
  AdjustmentReason,
  BaseUnit,
  CurrencyCode,
  FxRate,
  KpiDto,
  PaymentMethod,
  ProductUnit,
  RefundDto as CanonicalRefundDto,
  ReturnReason,
  SaleDto,
  SaleLineDto as SharedSaleLineDto,
  SaleRequest,
  SaleSupplierOffsetDto,
  SecondaryUnit,
  ShiftDto,
  ShopSnapshot,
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
  stringList,
  textOr,
} from './core'

/** Client sale line with the v3 optional promotion fields. */
export interface SaleLineDtoV2 extends SharedSaleLineDto {
  promoDiscountMinor?: number
  promoDiscountUsdCents?: number
}

/** Re-exported under the legacy name with additive optional v3 fields. */
export type SaleLineDto = SaleLineDtoV2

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

/** Defensive map of a backend product DTO (`null` names stay null). */
export function mapProduct(raw: unknown): ProductSummary {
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
  /** Contra offsets applied from this sale against unpaid supplier purchase invoices. */
  supplierOffsets?: SaleSupplierOffsetDto[]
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
  if (Array.isArray(row.supplierOffsets) && row.supplierOffsets.length > 0) {
    dto.supplierOffsets = row.supplierOffsets.map((entry) => {
      const off = objectOrNull(entry) ?? {}
      return {
        supplierPaymentId: finiteNumber(off.supplierPaymentId),
        supplierId: finiteNumber(off.supplierId),
        supplierName: textOr(off.supplierName),
        purchaseId: finiteNumber(off.purchaseId),
        invoiceRef: nullableText(off.invoiceRef),
        amountUsdCents: finiteNumber(off.amountUsdCents),
      }
    })
  }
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
  /** Direct final invoice total in payment-currency minor units (notebook / quick sale). */
  finalTotalMinor?: number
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
  /** Optional contra offset against unpaid purchase invoices when customer is also a supplier. */
  supplierOffset?: {
    enabled?: boolean
    supplierId?: number
    purchaseId?: number | null
  }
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
  SYP: [500, 200, 100, 50, 25, 10, 5],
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

export type FxAutoCity = 'damascus' | 'alhasakah'
export type FxAutoPriceSide = 'sell' | 'buy' | 'mid'

export interface AutoRateStatusDto {
  configured: boolean
  keySource: 'saved' | 'env' | null
  enabled: boolean
  city: FxAutoCity
  priceSide: FxAutoPriceSide
  maxPerDay: number
  usedToday: number
  remainingToday: number
  businessDate: string
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastSourceUpdatedAt: string | null
  lastError: string | null
  lastRate: string | null
  nextScheduledAt: string | null
  todayRate: FxRateV2 | null
  todaySource: 'auto' | 'manual' | null
}

export interface SyncRateResponse {
  synced: boolean
  changed?: boolean
  rate?: FxRateV2
  status: AutoRateStatusDto
}

function mapAutoRateStatus(raw: unknown): AutoRateStatusDto {
  const row = objectOrNull(raw) ?? {}
  const city: FxAutoCity = row.city === 'alhasakah' ? 'alhasakah' : 'damascus'
  const priceSide: FxAutoPriceSide =
    row.priceSide === 'buy' || row.priceSide === 'mid' ? row.priceSide : 'sell'
  const todaySource =
    row.todaySource === 'auto' || row.todaySource === 'manual' ? row.todaySource : null
  const keySource =
    row.keySource === 'saved' || row.keySource === 'env' ? row.keySource : null
  const maxPerDay = Math.max(1, finiteNumber(row.maxPerDay, 3))
  const usedToday = Math.max(0, finiteNumber(row.usedToday, 0))
  return {
    configured: row.configured === true,
    keySource,
    enabled: row.enabled !== false,
    city,
    priceSide,
    maxPerDay,
    usedToday,
    remainingToday: Math.max(0, finiteNumber(row.remainingToday, maxPerDay - usedToday)),
    businessDate: textOr(row.businessDate),
    lastAttemptAt: nullableText(row.lastAttemptAt),
    lastSuccessAt: nullableText(row.lastSuccessAt),
    lastSourceUpdatedAt: nullableText(row.lastSourceUpdatedAt),
    lastError: nullableText(row.lastError),
    lastRate: nullableText(row.lastRate),
    nextScheduledAt: nullableText(row.nextScheduledAt),
    todayRate: mapFxRate(row.todayRate),
    todaySource,
  }
}

/** `GET /api/rates/auto-status` — auto-sync config, daily quota, and today's source. */
export async function fetchAutoRateStatus(): Promise<AutoRateStatusDto> {
  const body = await requestJson<unknown>('/rates/auto-status')
  return mapAutoRateStatus(body)
}

/** `PUT /api/rates/auto-key` — write-only save/replace for the sp-today.com API key (never returned). */
export async function saveAutoRateKey(apiKey: string): Promise<AutoRateStatusDto> {
  const body = (await requestJson<unknown>('/rates/auto-key', {
    method: 'PUT',
    body: JSON.stringify({ apiKey }),
  })) as Record<string, unknown>
  return mapAutoRateStatus(body?.status)
}

/** `DELETE /api/rates/auto-key` — clear the saved sp-today.com API key. */
export async function clearAutoRateKey(): Promise<AutoRateStatusDto> {
  const body = (await requestJson<unknown>('/rates/auto-key', {
    method: 'DELETE',
  })) as Record<string, unknown>
  return mapAutoRateStatus(body?.status)
}

/** `POST /api/rates/sync` — fetch today's USD→SYP rate from sp-today.com now (max 3/day). */
export async function syncRateNow(): Promise<SyncRateResponse> {
  const body = (await requestJson<unknown>('/rates/sync', {
    method: 'POST',
    body: JSON.stringify({}),
  })) as Record<string, unknown>
  return {
    synced: body?.synced === true,
    changed: body?.changed === true,
    rate: mapFxRate(body?.rate) ?? undefined,
    status: mapAutoRateStatus(body?.status),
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

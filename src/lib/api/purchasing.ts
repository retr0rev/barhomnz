/**
 * Suppliers, purchases, supplier payments, opening stock import, purchase orders,
 * purchase returns, and supplier price comparison API client.
 */
import type {
  BaseUnit,
  PaymentMethod,
  ProductUnit,
  PurchasePaymentStatus,
} from '../../../shared/types'
import {
  finiteNumber,
  nullableFiniteNumber,
  nullableText,
  objectOrNull,
  productUnit,
  requestJson,
  textOr,
} from './core'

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
  shiftId?: number | null
  offsetSaleId?: number | null
  offsetReceiptNo?: string | null
}

export interface SupplierPaymentInput {
  clientRequestId: string
  purchaseId: number
  amountUsdCents: number
  method: PaymentMethod
  reference?: string | null
  note?: string | null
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

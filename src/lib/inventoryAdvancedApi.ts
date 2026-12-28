/**
 * Client API for the v5.0 inventory additions: warehouses, internal
 * transfers and the inventory valuation report (average / FIFO).
 *
 * Uses the shared `requestJson` helper (imported from `./api`) so failures
 * raise `ApiRequestError` with the server's error envelope (`code`,
 * `message`, `details`).
 */
import { requestJson } from './api'

/* -------------------------------------------------------------------------- */
/*  Warehouses                                                                */
/* -------------------------------------------------------------------------- */

export interface WarehouseDto {
  id: number
  code: string
  nameAr: string
  nameEn: string
  address: string | null
  active: boolean
  isDefault: boolean
}

export interface WarehouseInput {
  code: string
  nameAr: string
  nameEn: string
  address?: string | null
  active?: boolean
}

export type WarehousePatchInput = Partial<WarehouseInput>

export interface WarehouseStockRowDto {
  productId: number
  sku: string
  nameAr: string | null
  nameEn: string | null
  unit: string
  baseUnit: string
  costUsdCents: number
  onHand: number
  mainQty: number
  byWarehouse: Record<string, number>
  selectedQty?: number
}

export interface WarehouseStockDto {
  warehouses: WarehouseDto[]
  rows: WarehouseStockRowDto[]
}

/* -------------------------------------------------------------------------- */
/*  Transfers                                                                 */
/* -------------------------------------------------------------------------- */

export interface TransferItemDto {
  id: number
  productId: number
  sku: string
  nameAr: string | null
  nameEn: string | null
  qty: number
}

export interface WarehouseTransferDto {
  id: number
  transferNo: string
  transferDate: string
  fromWarehouseId: number
  fromWarehouseCode: string
  fromWarehouseNameAr: string
  fromWarehouseNameEn: string
  toWarehouseId: number
  toWarehouseCode: string
  toWarehouseNameAr: string
  toWarehouseNameEn: string
  note: string | null
  actor: string | null
  createdAt: string
  items: TransferItemDto[]
}

export interface TransferListDto {
  transfers: WarehouseTransferDto[]
  total: number
  limit: number
  offset: number
}

export interface TransferListQuery {
  from?: string
  to?: string
  warehouseId?: number
  limit?: number
  offset?: number
}

export interface TransferCreateInput {
  clientRequestId: string
  transferDate: string
  fromWarehouseId: number
  toWarehouseId: number
  note?: string | null
  items: Array<{ productId: number; qty: number }>
}

/* -------------------------------------------------------------------------- */
/*  Valuation                                                                 */
/* -------------------------------------------------------------------------- */

export type ValuationMethod = 'average' | 'moving_average' | 'fifo'
export type ValuationLayerSource = 'purchase' | 'opening' | 'adjustment' | 'layer'

export interface ValuationLayerDto {
  date: string
  source: ValuationLayerSource
  ref: string | null
  qty: number
  remainingQty: number
  unitCostUsdCents: number
  remainingValueUsdCents: number
}

export interface ValuationRowDto {
  productId: number
  sku: string
  nameAr: string | null
  nameEn: string | null
  categoryId: number | null
  categoryNameAr: string | null
  categoryNameEn: string | null
  unit: string
  baseUnit: string
  onHandQty: number
  unitCostUsdCents: number
  totalValueUsdCents: number
  layers: ValuationLayerDto[]
}

export interface ValuationReportDto {
  method: ValuationMethod
  categoryId: number | null
  q: string
  includeZero: boolean
  rows: ValuationRowDto[]
  totals: { totalQty: number; totalValueUsdCents: number }
}

export interface ValuationQuery {
  method?: ValuationMethod
  categoryId?: number | null
  q?: string
  includeZero?: boolean
}

/* -------------------------------------------------------------------------- */
/*  Helpers + API object                                                      */
/* -------------------------------------------------------------------------- */

function withQuery(path: string, search: URLSearchParams): string {
  const query = search.toString()
  return query ? `${path}?${query}` : path
}

export const inventoryAdvancedApi = {
  warehouses: {
    /** GET `/api/warehouses` — active only unless `includeInactive`. */
    async list(includeInactive = false): Promise<WarehouseDto[]> {
      return requestJson<WarehouseDto[]>(
        `/warehouses${includeInactive ? '?includeInactive=1' : ''}`,
      )
    },

    async create(input: WarehouseInput): Promise<WarehouseDto> {
      return requestJson<WarehouseDto>('/warehouses', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    async update(id: number, patch: WarehousePatchInput): Promise<WarehouseDto> {
      return requestJson<WarehouseDto>(`/warehouses/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
    },

    /** DELETE `/api/warehouses/:id` — 409 `WAREHOUSE_IN_USE` when referenced. */
    async remove(id: number): Promise<{ deleted: number }> {
      return requestJson<{ deleted: number }>(`/warehouses/${id}`, {
        method: 'DELETE',
        body: JSON.stringify({}),
      })
    },
  },

  /** GET `/api/warehouses/stock?warehouseId=&q=&includeZero=`. */
  async stock(
    params: { warehouseId?: number | null; q?: string; includeZero?: boolean } = {},
  ): Promise<WarehouseStockDto> {
    const search = new URLSearchParams()
    if (params.warehouseId !== undefined && params.warehouseId !== null) {
      search.set('warehouseId', String(params.warehouseId))
    }
    const q = params.q?.trim()
    if (q) search.set('q', q)
    if (params.includeZero === false) search.set('includeZero', '0')
    else if (params.includeZero === true) search.set('includeZero', '1')
    return requestJson<WarehouseStockDto>(withQuery('/warehouses/stock', search))
  },

  /** GET `/api/warehouses/transfers?from=&to=&warehouseId=&limit=&offset=`. */
  async transfers(params: TransferListQuery = {}): Promise<TransferListDto> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.warehouseId !== undefined) search.set('warehouseId', String(params.warehouseId))
    if (params.limit !== undefined) search.set('limit', String(params.limit))
    if (params.offset !== undefined) search.set('offset', String(params.offset))
    return requestJson<TransferListDto>(withQuery('/warehouses/transfers', search))
  },

  async transfer(id: number): Promise<WarehouseTransferDto> {
    return requestJson<WarehouseTransferDto>(`/warehouses/transfers/${id}`)
  },

  /** POST `/api/warehouses/transfers` — idempotent on `clientRequestId`. */
  async createTransfer(input: TransferCreateInput): Promise<WarehouseTransferDto> {
    return requestJson<WarehouseTransferDto>('/warehouses/transfers', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  /** GET `/api/reports/inventory-valuation?method=average|fifo&categoryId=&q=&includeZero=`. */
  async valuation(query: ValuationQuery = {}): Promise<ValuationReportDto> {
    const search = new URLSearchParams()
    if (query.method) search.set('method', query.method)
    if (query.categoryId !== undefined && query.categoryId !== null) {
      search.set('categoryId', String(query.categoryId))
    }
    const q = query.q?.trim()
    if (q) search.set('q', q)
    if (query.includeZero) search.set('includeZero', '1')
    return requestJson<ValuationReportDto>(withQuery('/reports/inventory-valuation', search))
  },
}

export default inventoryAdvancedApi

/**
 * Browser API client.
 *
 * Task 5 ships read-only stubs so the POS shell renders before the catalog
 * endpoints exist. Task 6 replaces the bodies with real `GET /api/...` calls
 * — keep these function signatures (`list()`) so call sites don't churn.
 */
import type { ErrorEnvelope, ProductUnit } from '../../shared/types'

/** Base path for every Pages Function endpoint. */
export const API_BASE = '/api'

/** One product row as the POS grid needs it (`GET /api/products`). */
export interface ProductSummary {
  id: number
  sku: string
  /** `null` when only one language is filled in; UI falls back. */
  nameEn: string | null
  nameAr: string | null
  priceUsdCents: number
  onHand: number
  reorderPoint: number
  unit: ProductUnit
  categoryId: number | null
  binLabel: string | null
}

/** One category tab (`GET /api/categories`). At least one name is set. */
export interface CategorySummary {
  id: number
  nameEn: string | null
  nameAr: string | null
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
  /** Task 6: GET `/api/products?active=1`. */
  async list(): Promise<ProductSummary[]> {
    return []
  },
}

export const categoriesApi = {
  /** Task 6: GET `/api/categories`. */
  async list(): Promise<CategorySummary[]> {
    return []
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
  qty: number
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
  lines: PurchaseLineDto[]
}

/** `POST /api/purchases` payload (server computes all totals). */
export interface PurchaseInput {
  clientRequestId: string
  supplierId: number
  invoiceRef?: string | null
  note?: string | null
  lines: Array<{ productId: number; qty: number; unitCostUsdCents: number }>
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
}

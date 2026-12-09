/**
 * Browser API client.
 *
 * Task 5 ships read-only stubs so the POS shell renders before the catalog
 * endpoints exist. Task 6 replaces the bodies with real `GET /api/...` calls
 * — keep these function signatures (`list()`) so call sites don't churn.
 */
import type { ProductUnit } from '../../shared/types'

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

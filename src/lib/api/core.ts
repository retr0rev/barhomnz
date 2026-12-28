/**
 * Core HTTP transport, typed error handling, idempotency helper, and defensive
 * primitive coercion utilities shared across domain API modules.
 */
import type {
  CurrencyCode,
  ErrorEnvelope,
  PaymentMethod,
  ProductUnit,
} from '../../../shared/types'

/** Base path for every API endpoint. */
export const API_BASE = '/api'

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

export function nullableText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

export function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function nullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function textOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

export function nullableTextOr(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

export function currencyOf(value: unknown, fallback: CurrencyCode): CurrencyCode {
  return value === 'USD' || value === 'TL' || value === 'SYP' ? value : fallback
}

export function paymentMethodOf(value: unknown): PaymentMethod {
  return value === 'shamcash' ? 'shamcash' : 'cash'
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

export function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null
}

export function productUnit(value: unknown): ProductUnit {
  return value === 'dozen' || value === 'set' || value === 'pack' || value === 'kg' || value === 'carton'
    ? value
    : 'piece'
}


export function okResult(raw: unknown): { ok: boolean } {
  const row = objectOrNull(raw)
  return { ok: row === null ? true : row.ok !== false }
}

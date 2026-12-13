/**
 * Pure inventory helpers (Tasks 6–7): USD text-input parsing, stock
 * status (spec C14) and product filtering. No I/O, no React — every
 * function here is unit-tested in `tests/unit/inventory.test.ts`.
 *
 * Money inputs are parsed with exact decimal string math (never
 * floats): `"12.5"` → `1250` cents, `"0.1"` → `10` cents exactly.
 */

/** `'in'` | `'low'` | `'out'` stock status per spec C14. */
export type StockStatus = 'in' | 'low' | 'out'

/** Minimal product shape the helpers need to see. */
export interface StockProductLike {
  sku: string
  nameEn: string | null
  nameAr: string | null
  onHand: number
  reorderPoint: number
  categoryId: number | null
  binLabel: string | null
}

export interface ProductFilters {
  /** Case-insensitive substring over SKU / EN name / AR name. */
  q?: string | null
  /** `null`/`undefined`/`'all'` = any category. */
  categoryId?: number | string | null
  /** `'all'` (default) or one {@link StockStatus}. */
  status?: StockStatus | 'all' | null
  /** Case-insensitive substring over the bin label. */
  bin?: string | null
}

const USD_INPUT_PATTERN = /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/
const KG_INPUT_PATTERN = /^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer, got ${value}`)
  }
}

/**
 * Parse a USD amount typed into a text input into integer cents using
 * string math only. Accepts `"12"`, `"12.5"`, `"12.55"`, `".5"` (surrounding
 * whitespace is trimmed). Throws on empty/non-numeric input, on a leading
 * `-` (amounts here are never negative), on more than 2 decimal places,
 * and on values outside the safe-integer range.
 */
export function usdInputToCents(raw: string): number {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!USD_INPUT_PATTERN.test(value)) {
    throw new TypeError(`Invalid USD amount: "${raw}"`)
  }
  const dot = value.indexOf('.')
  const wholePart = dot === -1 ? value : value.slice(0, dot)
  const fractionPart = dot === -1 ? '' : value.slice(dot + 1)
  const whole = wholePart === '' ? 0n : BigInt(wholePart)
  const fraction = BigInt(fractionPart.padEnd(2, '0') || '0')
  const cents = whole * 100n + fraction
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`USD amount exceeds the safe integer range: "${raw}"`)
  }
  return Number(cents)
}

/**
 * Format integer cents back into a USD text-input value with exactly two
 * decimals: `1250` → `"12.50"`, `5` → `"0.05"`. Throws on non-integer or
 * unsafe-integer input (a float here would be a money-math bug upstream).
 */
export function centsToUsdInput(cents: number): string {
  assertSafeInteger(cents, 'cents')
  const negative = cents < 0
  const absolute = BigInt(negative ? -cents : cents)
  const whole = absolute / 100n
  const fraction = absolute % 100n
  return `${negative ? '-' : ''}${whole.toString()}.${fraction.toString().padStart(2, '0')}`
}

/**
 * Parse a weight typed in kilograms into integer grams using string math.
 * Accepts `"1"`, `"1.25"`, `"1.250"`, `".5"` (trimmed), i.e. up to three
 * decimal places. Throws on empty/non-numeric input, a negative value, more
 * than three decimals, and values outside the safe-integer range.
 */
export function kgInputToGrams(raw: string): number {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!KG_INPUT_PATTERN.test(value)) {
    throw new TypeError(`Invalid kilogram weight: "${raw}"`)
  }
  const dot = value.indexOf('.')
  const wholePart = dot === -1 ? value : value.slice(0, dot)
  const fractionPart = dot === -1 ? '' : value.slice(dot + 1)
  const whole = wholePart === '' ? 0n : BigInt(wholePart)
  const fraction = BigInt(fractionPart.padEnd(3, '0') || '0')
  const grams = whole * 1000n + fraction
  if (grams > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Kilogram weight exceeds the safe integer range: "${raw}"`)
  }
  return Number(grams)
}

/**
 * Format integer grams back into a kilogram text-input value, trimming
 * trailing zeros: `1250 → "1.25"`, `1000 → "1"`, `1 → "0.001"`.
 */
export function gramsToKgInput(grams: number): string {
  assertSafeInteger(grams, 'grams')
  const negative = grams < 0
  const absolute = BigInt(Math.abs(grams))
  const whole = absolute / 1000n
  const fraction = (absolute % 1000n).toString().padStart(3, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole.toString()}${fraction ? `.${fraction}` : ''}`
}

/**
 * Stock status per spec C14: out = `onHand = 0`; low = `onHand > 0` and
 * `onHand <= reorderPoint`; otherwise in stock.
 */export function stockStatusOf(product: { onHand: number; reorderPoint: number }): StockStatus {
  if (product.onHand <= 0) return 'out'
  if (product.onHand <= product.reorderPoint) return 'low'
  return 'in'
}

/** Count of products with `onHand === 0` (the KPI card's "out" secondary). */
export function countOutOfStock(products: ReadonlyArray<{ onHand: number }>): number {
  return products.reduce((count, product) => count + (product.onHand === 0 ? 1 : 0), 0)
}

/**
 * Pure product filter for the Inventory table toolbar. All supplied
 * filters combine with AND; omitted/empty filters match everything.
 * The search `q` is a case-insensitive substring over SKU, `nameEn`
 * and `nameAr`; `bin` is a case-insensitive substring over `binLabel`.
 */
export function filterProducts<T extends StockProductLike>(
  products: readonly T[],
  filters: ProductFilters = {},
): T[] {
  const q = filters.q?.trim().toLowerCase() ?? ''
  const bin = filters.bin?.trim().toLowerCase() ?? ''
  const categoryId =
    filters.categoryId === null ||
    filters.categoryId === undefined ||
    filters.categoryId === 'all' ||
    filters.categoryId === ''
      ? null
      : Number(filters.categoryId)
  const status = filters.status && filters.status !== 'all' ? filters.status : null

  return products.filter((product) => {
    if (categoryId !== null && product.categoryId !== categoryId) return false
    if (status !== null && stockStatusOf(product) !== status) return false
    if (bin && !(product.binLabel ?? '').toLowerCase().includes(bin)) return false
    if (q) {
      const matches = [product.sku, product.nameEn, product.nameAr].some((value) =>
        value ? value.toLowerCase().includes(q) : false,
      )
      if (!matches) return false
    }
    return true
  })
}

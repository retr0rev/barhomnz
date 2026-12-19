/**
 * FX-rate helpers for display conversion and validation.
 *
 * Rates are canonical decimal TEXT (`unitsPerUsd`, e.g. `"14500"` for SYP;
 * legacy TL strings such as `"38.50"` remain readable for historical
 * display/tests). Every conversion is exact BigInt rational arithmetic
 * with half-up rounding applied once at the end — the same rules as
 * `shared/money.ts`, but accepting the lightweight rate shapes the UI holds
 * (`{ unitsPerUsd }` or the raw string).
 */
import { MINOR_DIGITS, type CurrencyCode } from '../../shared/types'
import { normalizeDigits } from './format'

export const RATE_STALE_MS = 24 * 60 * 60 * 1000

export interface ScaledDecimal {
  numerator: bigint
  scale: number
}

/** Lightweight rate object (`FxRate` is structurally compatible). */
export interface RateLike {
  unitsPerUsd: string
  createdAt?: string | null
  effectiveDate?: string | null
}

/** Anything a page may hold for a currency's rate: string, object or null. */
export type RateInput = string | { unitsPerUsd: string } | null | undefined

export type RateMap = Partial<Record<'TL' | 'SYP', RateLike | null>>

const RATE_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer, got ${value}`)
  }
}

function toSafeNumber(value: bigint, name: string): number {
  const max = BigInt(Number.MAX_SAFE_INTEGER)
  if (value > max || value < -max) {
    throw new RangeError(`${name} exceeds the safe integer range: ${value}`)
  }
  return Number(value)
}

/**
 * `roundHalfUp(numerator / denominator)` for `denominator > 0`, computed on
 * magnitude: an exact half rounds away from zero.
 */
export function roundDivHalfUp(
  numerator: bigint | number,
  denominator: bigint | number,
): bigint {
  const n = typeof numerator === 'bigint' ? numerator : BigInt(Math.trunc(numerator))
  const d = typeof denominator === 'bigint' ? denominator : BigInt(Math.trunc(denominator))
  if (d <= 0n) {
    throw new RangeError('denominator must be positive')
  }
  const negative = n < 0n
  const magnitude = negative ? -n : n
  let quotient = magnitude / d
  const remainder = magnitude % d
  if (remainder * 2n >= d) {
    quotient += 1n
  }
  return negative ? -quotient : quotient
}

/** Alias so pricing-style code can call `roundDiv(...)`. */
export const roundDiv = roundDivHalfUp

/**
 * Round a minor-unit amount to the nearest multiple of `step`, half-up on
 * magnitude (negatives round symmetrically). A non-positive or non-finite
 * step disables rounding and returns the truncated amount unchanged.
 */
export function roundToStep(minor: number, step: number): number {
  const base = typeof minor === 'number' && Number.isFinite(minor) ? Math.trunc(minor) : 0
  if (!Number.isSafeInteger(base)) {
    throw new RangeError(`minor amount exceeds the safe integer range: ${minor}`)
  }
  if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) return base
  const stepInt = Math.trunc(step)
  if (stepInt <= 0) return base
  const negative = base < 0
  const magnitude = negative ? BigInt(-base) : BigInt(base)
  const rounded = roundDivHalfUp(magnitude, BigInt(stepInt)) * BigInt(stepInt)
  return toSafeNumber(negative ? -rounded : rounded, 'rounded amount')
}

/** Parse a canonical decimal rate string into `numerator / 10^scale`. */
export function parseRateToRational(unitsPerUsd: string): ScaledDecimal {
  const text = normalizeDigits(unitsPerUsd ?? '').trim()
  if (!RATE_PATTERN.test(text)) {
    throw new TypeError(`Invalid unitsPerUsd decimal string: "${unitsPerUsd}"`)
  }
  const dot = text.indexOf('.')
  const intPart = dot === -1 ? text : text.slice(0, dot)
  const fracPart = dot === -1 ? '' : text.slice(dot + 1)
  const numerator = BigInt(`${intPart}${fracPart}` || '0')
  if (numerator <= 0n) {
    throw new RangeError(`unitsPerUsd must be positive: "${unitsPerUsd}"`)
  }
  return { numerator, scale: fracPart.length }
}

/** Positive decimal rate string (any value > 0). */
export function isPositiveRateString(text: string): boolean {
  const trimmed = normalizeDigits(text ?? '').trim()
  return RATE_PATTERN.test(trimmed) && /[1-9]/.test(trimmed)
}

/**
 * Whether the text is an acceptable rate for the server: decimal >= 1.
 * (The server rejects sub-1 rates with `RATE_TOO_SMALL`.)
 */
export function isValidRateString(text: string): boolean {
  const trimmed = normalizeDigits(text ?? '').trim()
  if (!RATE_PATTERN.test(trimmed) || !/[1-9]/.test(trimmed)) return false
  const dot = trimmed.indexOf('.')
  const intPart = dot === -1 ? trimmed : trimmed.slice(0, dot)
  const fracPart = dot === -1 ? '' : trimmed.slice(dot + 1)
  const numerator = BigInt(`${intPart}${fracPart}` || '0')
  return numerator >= 10n ** BigInt(fracPart.length)
}

function rateText(rate: RateInput): string | null {
  if (rate === null || rate === undefined) return null
  if (typeof rate === 'string') return rate
  return rate.unitsPerUsd
}

/** Pick today's rate input for a currency from a rate map (`{ TL, SYP }`). */
export function pickRate(
  rates: { TL?: { unitsPerUsd: string } | null; SYP?: { unitsPerUsd: string } | null } | null | undefined,
  currency: CurrencyCode,
): RateInput {
  if (currency === 'USD') return null
  return rates?.[currency] ?? null
}

/**
 * Convert USD cents into payment-currency minor units, half-up:
 * `roundHalfUp(usdCents × unitsPerUsd × 10^(minorDigits − 2))`.
 * USD passes through unchanged.
 */
export function convertUsdCentsToCurrencyMinor(
  usdCents: number,
  currency: CurrencyCode,
  unitsPerUsd: string | null | undefined,
): number {
  assertSafeInteger(usdCents, 'usdCents')
  if (currency === 'USD') return usdCents
  if (!unitsPerUsd) {
    throw new Error(`Missing FX rate for currency ${currency}`)
  }
  const { numerator, scale } = parseRateToRational(unitsPerUsd)
  const exponent = MINOR_DIGITS[currency] - 2
  let numeratorBig = BigInt(usdCents) * numerator
  let denominatorBig = 10n ** BigInt(scale)
  if (exponent >= 0) {
    numeratorBig *= 10n ** BigInt(exponent)
  } else {
    denominatorBig *= 10n ** BigInt(-exponent)
  }
  return toSafeNumber(roundDivHalfUp(numeratorBig, denominatorBig), 'payment minor amount')
}

/**
 * Convert payment-currency minor units back to USD cents, half-up:
 * `roundHalfUp(minor × 10^(2 − minorDigits) / unitsPerUsd)`.
 * USD passes through unchanged.
 */
export function netUsdCentsFromCurrencyMinor(
  minor: number,
  currency: CurrencyCode,
  unitsPerUsd: string | null | undefined,
): number {
  assertSafeInteger(minor, 'minor')
  if (currency === 'USD') return minor
  if (!unitsPerUsd) {
    throw new Error(`Missing FX rate for currency ${currency}`)
  }
  const { numerator, scale } = parseRateToRational(unitsPerUsd)
  const exponent = 2 - MINOR_DIGITS[currency]
  let numeratorBig = BigInt(minor) * 10n ** BigInt(scale)
  let denominatorBig = numerator
  if (exponent >= 0) {
    numeratorBig *= 10n ** BigInt(exponent)
  } else {
    denominatorBig *= 10n ** BigInt(-exponent)
  }
  return toSafeNumber(roundDivHalfUp(numeratorBig, denominatorBig), 'net USD cents')
}

/**
 * Display conversion from the USD base into a currency using a rate object
 * (`{ unitsPerUsd }`) or decimal string. USD returns the amount unchanged.
 */
export function convertUsdBaseToCurrencyMinor(
  usdCents: number,
  currency: CurrencyCode,
  rate: RateInput,
): number {
  if (currency === 'USD') return usdCents
  return convertUsdCentsToCurrencyMinor(usdCents, currency, rateText(rate))
}

/** Inverse of {@link convertUsdBaseToCurrencyMinor}: minor → USD cents. */
export function convertCurrencyMinorToUsdCents(
  minor: number,
  currency: CurrencyCode,
  rate: RateInput,
): number {
  if (currency === 'USD') return minor
  return netUsdCentsFromCurrencyMinor(minor, currency, rateText(rate))
}

/**
 * Format a rate for an input field: canonical decimal with trailing zeros
 * removed (`"38.50"` → `"38.5"`, `"14500.00"` → `"14500"`). Invalid input
 * is returned trimmed so the user's typing is not destroyed.
 */
export function formatRateInput(rate: string | number | null | undefined): string {
  if (rate === null || rate === undefined) return ''
  const raw = typeof rate === 'number' ? String(rate) : normalizeDigits(rate).trim()
  if (!raw) return ''
  if (!RATE_PATTERN.test(raw)) return raw
  const [intRaw, fracRaw = ''] = raw.split('.')
  const intPart = intRaw.replace(/^0+(?=\d)/, '') || '0'
  const fracPart = fracRaw.replace(/0+$/, '')
  return fracPart ? `${intPart}.${fracPart}` : intPart
}

/** Grouped display of a rate (`"14500"` → `"14,500"`), Latin digits. */
export function formatRateDisplay(
  unitsPerUsd: string | null | undefined,
  lang: 'ar' | 'en' = 'ar',
): string {
  if (!unitsPerUsd) return '—'
  const text = normalizeDigits(unitsPerUsd).trim()
  if (!RATE_PATTERN.test(text)) return unitsPerUsd
  const value = Number(text)
  if (!Number.isFinite(value)) return unitsPerUsd
  try {
    return new Intl.NumberFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 6,
    }).format(value)
  } catch {
    return text
  }
}

function parseEffectiveDateMs(effectiveDate: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(effectiveDate.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day)
  const ms = date.getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Whether a rate is missing or older than 24 hours. Uses `createdAt` when
 * present, otherwise the local start of `effectiveDate` (a rate created for
 * today stays fresh for 24h; a previous day's rate is stale).
 */
export function isRateStale(
  rate: { createdAt?: string | null; effectiveDate?: string | null } | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!rate) return true
  if (rate.createdAt) {
    const created = Date.parse(rate.createdAt)
    if (Number.isFinite(created)) return now - created > RATE_STALE_MS
  }
  if (rate.effectiveDate) {
    const effective = parseEffectiveDateMs(rate.effectiveDate)
    if (effective !== null) return now - effective > RATE_STALE_MS
  }
  return true
}

/** Hours elapsed since a rate was created / became effective, or null. */
export function rateAgeHours(
  rate: { createdAt?: string | null; effectiveDate?: string | null } | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!rate) return null
  if (rate.createdAt) {
    const created = Date.parse(rate.createdAt)
    if (Number.isFinite(created)) return Math.max(0, (now - created) / 3_600_000)
  }
  if (rate.effectiveDate) {
    const effective = parseEffectiveDateMs(rate.effectiveDate)
    if (effective !== null) return Math.max(0, (now - effective) / 3_600_000)
  }
  return null
}

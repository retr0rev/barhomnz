/**
 * "Cash in drawer now" summary helper (Barhomnz 4.1, Part 9).
 *
 * Pure derivation from the current-shift response and the store's FX rates:
 * expected drawer cash for USD and SYP (TL is ignored for this summary) plus
 * an approximate USD total. Only the `cash` bucket is included; ShamCash is
 * tracked separately. All amounts are integer minor units; a missing or
 * non-finite amount is treated as 0.
 */
import type { CurrentShiftResponse } from './api'
import { convertCurrencyMinorToUsdCents, type RateMap } from './rates'

export type DrawerCurrency = 'USD' | 'SYP'

export interface DrawerCashRow {
  currency: DrawerCurrency
  /** Expected drawer cash (not ShamCash) in the currency's minor units. */
  expectedCashMinor: number
}

export interface DrawerCashSummary {
  /** True when `/api/shifts/current` returned an open shift. */
  isOpen: boolean
  /** USD and SYP cash rows, in that order (zeros when no shift is open). */
  rows: DrawerCashRow[]
  /**
   * USD cash + SYP cash converted at the current SYP rate (half-up), in USD
   * cents. Null when SYP cash is non-zero and no valid SYP rate is available.
   */
  totalUsdCents: number | null
  /** True when SYP cash is non-zero but the SYP rate is missing or invalid. */
  hasMissingRate: boolean
  usdCashMinor: number
  sypCashMinor: number
}

function sanitizeMinor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const truncated = Math.trunc(value)
  return Number.isSafeInteger(truncated) ? truncated : 0
}

/**
 * Summarize the expected cash currently in the drawer for the open shift.
 *
 * - `rows` always lists USD then SYP (TL is ignored, ShamCash is excluded).
 * - No open shift → `isOpen: false`, zero rows and a zero total.
 * - SYP cash is converted to USD cents via `rates.SYP.unitsPerUsd`; a missing
 *   or invalid rate with non-zero SYP cash yields `totalUsdCents: null` and
 *   `hasMissingRate: true`. When SYP cash is zero no conversion is needed.
 */
export function summarizeDrawerCash(
  shift: CurrentShiftResponse | null | undefined,
  rates: RateMap | null | undefined,
): DrawerCashSummary {
  const open = shift?.open ?? null
  const isOpen = open !== null && open.status !== 'closed'
  const expected = isOpen ? shift?.summary?.expectedByCurrency : undefined
  const usdCashMinor = sanitizeMinor(expected?.USD?.cash)
  const sypCashMinor = sanitizeMinor(expected?.SYP?.cash)

  const rows: DrawerCashRow[] = [
    { currency: 'USD', expectedCashMinor: usdCashMinor },
    { currency: 'SYP', expectedCashMinor: sypCashMinor },
  ]

  if (!isOpen || sypCashMinor === 0) {
    return {
      isOpen,
      rows,
      totalUsdCents: usdCashMinor,
      hasMissingRate: false,
      usdCashMinor,
      sypCashMinor,
    }
  }

  const unitsPerUsd = rates?.SYP?.unitsPerUsd
  if (typeof unitsPerUsd !== 'string' || unitsPerUsd.trim() === '') {
    return {
      isOpen,
      rows,
      totalUsdCents: null,
      hasMissingRate: true,
      usdCashMinor,
      sypCashMinor,
    }
  }

  try {
    const sypUsdCents = convertCurrencyMinorToUsdCents(sypCashMinor, 'SYP', unitsPerUsd)
    const totalUsdCents = usdCashMinor + sypUsdCents
    if (!Number.isSafeInteger(totalUsdCents)) {
      throw new RangeError('drawer total exceeds the safe integer range')
    }
    return {
      isOpen,
      rows,
      totalUsdCents,
      hasMissingRate: false,
      usdCashMinor,
      sypCashMinor,
    }
  } catch {
    return {
      isOpen,
      rows,
      totalUsdCents: null,
      hasMissingRate: true,
      usdCashMinor,
      sypCashMinor,
    }
  }
}

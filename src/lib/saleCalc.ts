/**
 * Client-side mirror of the server's V2 sale pricing rules (docs/v2/API.md).
 *
 * Used for live cart totals in the POS and discount modal; the server
 * remains authoritative at checkout. All arithmetic is integer minor units
 * with BigInt half-up division for discounts/tax; USD accounting values are
 * derived from the payment-currency amounts at the pinned/current rate.
 */
import { MINOR_DIGITS, type CurrencyCode } from '../../shared/types'
import { allocateByLargestRemainder } from '../../shared/money'
import {
  convertCurrencyMinorToUsdCents,
  convertUsdBaseToCurrencyMinor,
  roundDivHalfUp,
  type RateInput,
} from './rates'

export type { CurrencyCode }

export interface SaleCalcLineInput {
  productId?: number
  sku?: string
  nameEn?: string | null
  nameAr?: string | null
  /** Quantity in the selected selling unit (integer >= 0). */
  qty: number
  unit?: string
  /** Base units per selected unit (default 1). */
  unitFactor?: number
  /** Manual unit price in payment-currency minor units. */
  unitPriceMinor: number
  /** Product cost per base unit in USD cents (default 0). */
  unitCostUsdCents?: number
  /** Per-product tax override in basis points; null/undefined → settings rate. */
  taxRateBp?: number | null
}

export interface CartCalcOptions {
  currency?: CurrencyCode
  /** Decimal unitsPerUsd string or `{ unitsPerUsd }`; ignored for USD. */
  rate?: RateInput
  /** Invoice-level discount in payment-currency minor units. */
  discountTotalMinor?: number
  /** Default tax rate in basis points (settings.tax_rate_bp). */
  taxRateBp?: number
  /** Whether displayed prices include tax (settings.tax_inclusive === '1'). */
  taxInclusive?: boolean
}

export interface PricedCalcLine {
  index: number
  productId: number | null
  sku: string | null
  nameEn: string | null
  nameAr: string | null
  unit: string
  unitFactor: number
  qty: number
  baseQty: number
  unitPriceMinor: number
  /** `qty × unitPriceMinor` (pre-discount). */
  grossMinor: number
  /** `line_total_minor` equivalent. */
  lineTotalMinor: number
  allocatedDiscountMinor: number
  /** `grossMinor - allocatedDiscountMinor`. */
  lineNetMinor: number
  taxRateBp: number
  taxMinor: number
  /** Net line total charged (incl. tax when exclusive) = `net_line_total_minor`. */
  chargedMinor: number
  netLineTotalMinor: number
  unitPriceUsdCents: number
  grossLineTotalUsdCents: number
  allocatedDiscountUsdCents: number
  netLineTotalUsdCents: number
  taxUsdCents: number
  netExTaxUsdCents: number
  profitUsdCents: number
}

export interface CartTotals {
  lines: PricedCalcLine[]
  currency: CurrencyCode
  taxInclusive: boolean
  /** Sum of pre-discount line gross amounts in payment currency. */
  grossTotalMinor: number
  /** Sum of gross + exclusive tax (before discount). */
  convertedSubtotalMinor: number
  /** Applied invoice discount (clamped to gross). */
  discountPaymentMinor: number
  /** Amount due in payment currency. */
  totalDueMinor: number
  subtotalUsdCents: number
  discountUsdCents: number
  netUsdCents: number
  taxUsdCents: number
  taxPaymentMinor: number
  itemCount: number
  qtyTotal: number
  costTotalUsdCents: number
}

function toInt(value: number | null | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
}

function assertSafe(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} exceeds the safe integer range`)
  }
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * Allocate an invoice discount across lines exactly like the server:
 * `d = clamp(discount, 0, Σ gross)`; each non-last line gets
 * `roundDiv(d × gross_i, Σ gross)` (half-up), clamped to its gross and
 * remaining discount; the last line absorbs the remainder.
 */
export function allocateDiscountByLine(gross: number[], discount: number): number[] {
  const n = gross.length
  if (n === 0) return []
  const safeGross = gross.map(g => Math.max(0, toInt(g)))
  const grossTotal = safeGross.reduce((sum, g) => sum + g, 0)
  if (grossTotal <= 0) return safeGross.map(() => 0)
  const applied = clampInt(toInt(discount), 0, grossTotal)
  const allocations = new Array<number>(n).fill(0)
  let remaining = applied
  for (let i = 0; i < n - 1; i += 1) {
    const raw = Number(
      roundDivHalfUp(BigInt(applied) * BigInt(safeGross[i]), BigInt(grossTotal)),
    )
    const alloc = Math.max(0, Math.min(raw, safeGross[i], remaining))
    allocations[i] = alloc
    remaining -= alloc
  }
  allocations[n - 1] = Math.max(0, Math.min(remaining, safeGross[n - 1]))
  return allocations
}

/**
 * Compute full cart totals using the server pricing contract:
 * gross lines, proportional discount allocation, inclusive/exclusive tax per
 * line, and USD accounting values.
 */
export function calcCartTotals(
  lines: SaleCalcLineInput[],
  options: CartCalcOptions = {},
): CartTotals {
  const currency = options.currency ?? 'USD'
  const rate = options.rate ?? null
  const defaultTaxBp = clampInt(toInt(options.taxRateBp), 0, 10000)
  const taxInclusive = Boolean(options.taxInclusive)

  const base = lines.map((line, index) => {
    const qty = toInt(line.qty)
    if (qty < 0) throw new RangeError(`qty must be non-negative (line ${index})`)
    const unitFactorRaw = line.unitFactor ?? 1
    const unitFactor = toInt(unitFactorRaw)
    if (unitFactor < 1) throw new RangeError(`unitFactor must be >= 1 (line ${index})`)
    const unitPriceMinor = toInt(line.unitPriceMinor)
    if (unitPriceMinor < 0) {
      throw new RangeError(`unitPriceMinor must be non-negative (line ${index})`)
    }
    const gross = qty * unitPriceMinor
    assertSafe(gross, 'line gross')
    const baseQty = qty * unitFactor
    assertSafe(baseQty, 'base qty')
    const cost = Math.max(0, toInt(line.unitCostUsdCents ?? 0))
    const bp =
      line.taxRateBp === null || line.taxRateBp === undefined
        ? defaultTaxBp
        : clampInt(toInt(line.taxRateBp), 0, 10000)
    return { line, index, qty, unitFactor, baseQty, unitPriceMinor, gross, cost, bp }
  })

  const grossArr = base.map(b => b.gross)
  const grossTotalMinor = grossArr.reduce((sum, g) => sum + g, 0)
  const appliedDiscount = clampInt(toInt(options.discountTotalMinor), 0, grossTotalMinor)
  const discountAllocs = allocateDiscountByLine(grossArr, appliedDiscount)

  // USD values per line: unitPriceUsdCents = netUsd(unitPriceMinor);
  // grossUsd = qty × unitPriceUsdCents. Allocate the USD discount by largest remainder.
  const unitPricesUsd = base.map(b =>
    convertCurrencyMinorToUsdCents(b.unitPriceMinor, currency, rate),
  )
  const lineGrossUsd = base.map((b, i) => {
    const grossUsd = b.qty * unitPricesUsd[i]
    assertSafe(grossUsd, 'line USD gross')
    return grossUsd
  })
  const discountUsdTotal = convertCurrencyMinorToUsdCents(appliedDiscount, currency, rate)
  const weightSum = lineGrossUsd.reduce((sum, g) => sum + g, 0)
  const discountUsdAllocs =
    appliedDiscount === 0
      ? base.map(() => 0)
      : weightSum > 0
        ? allocateByLargestRemainder(lineGrossUsd, discountUsdTotal)
        : base.map(() => 0)

  const pricedLines: PricedCalcLine[] = base.map((b, i) => {
    const allocDiscount = discountAllocs[i]
    const lineNetMinor = b.gross - allocDiscount
    const taxMinor = Number(
      taxInclusive
        ? roundDivHalfUp(
            BigInt(lineNetMinor) * BigInt(b.bp),
            BigInt(10000 + b.bp),
          )
        : roundDivHalfUp(BigInt(lineNetMinor) * BigInt(b.bp), 10000n),
    )
    const chargedMinor = taxInclusive ? lineNetMinor : lineNetMinor + taxMinor
    const unitPriceUsdCents = unitPricesUsd[i]
    const grossLineTotalUsdCents = lineGrossUsd[i]
    const allocatedDiscountUsdCents = discountUsdAllocs[i]
    const netLineTotalUsdCents = grossLineTotalUsdCents - allocatedDiscountUsdCents
    const taxUsdCents = convertCurrencyMinorToUsdCents(taxMinor, currency, rate)
    const netExTaxUsdCents = taxInclusive
      ? Math.max(0, netLineTotalUsdCents - taxUsdCents)
      : netLineTotalUsdCents
    const lineCostUsd = b.baseQty * b.cost
    assertSafe(lineCostUsd, 'line cost')
    const profitUsdCents = netLineTotalUsdCents - lineCostUsd
    assertSafe(profitUsdCents, 'line profit')
    return {
      index: b.index,
      productId: b.line.productId ?? null,
      sku: b.line.sku ?? null,
      nameEn: b.line.nameEn ?? null,
      nameAr: b.line.nameAr ?? null,
      unit: b.line.unit ?? 'piece',
      unitFactor: b.unitFactor,
      qty: b.qty,
      baseQty: b.baseQty,
      unitPriceMinor: b.unitPriceMinor,
      grossMinor: b.gross,
      lineTotalMinor: b.gross,
      allocatedDiscountMinor: allocDiscount,
      lineNetMinor,
      taxRateBp: b.bp,
      taxMinor,
      chargedMinor,
      netLineTotalMinor: chargedMinor,
      unitPriceUsdCents,
      grossLineTotalUsdCents,
      allocatedDiscountUsdCents,
      netLineTotalUsdCents,
      taxUsdCents,
      netExTaxUsdCents,
      profitUsdCents,
    }
  })

  const taxPaymentMinor = pricedLines.reduce((sum, l) => sum + l.taxMinor, 0)
  const taxIncludedTotal = taxInclusive ? 0 : taxPaymentMinor
  const convertedSubtotalMinor = grossTotalMinor + taxIncludedTotal
  const totalDueMinor = pricedLines.reduce((sum, l) => sum + l.chargedMinor, 0)
  const subtotalUsdCents = convertCurrencyMinorToUsdCents(
    convertedSubtotalMinor,
    currency,
    rate,
  )
  const discountUsdCents = convertCurrencyMinorToUsdCents(appliedDiscount, currency, rate)
  const netUsdCents = subtotalUsdCents - discountUsdCents
  const taxUsdCents = pricedLines.reduce((sum, l) => sum + l.taxUsdCents, 0)
  const costTotalUsdCents = pricedLines.reduce(
    (sum, l) => sum + l.baseQty * (base[l.index]?.cost ?? 0),
    0,
  )
  const qtyTotal = pricedLines.reduce((sum, l) => sum + l.qty, 0)

  return {
    lines: pricedLines,
    currency,
    taxInclusive,
    grossTotalMinor,
    convertedSubtotalMinor,
    discountPaymentMinor: appliedDiscount,
    totalDueMinor,
    subtotalUsdCents,
    discountUsdCents,
    netUsdCents,
    taxUsdCents,
    taxPaymentMinor,
    itemCount: pricedLines.length,
    qtyTotal,
    costTotalUsdCents,
  }
}

/* ------------------------------------------------------------------ */
/* Loyalty points helpers                                              */
/* ------------------------------------------------------------------ */

/** USD-cent value of redeeming `points` at `pointValueUsdCents` each. */
export function pointsPaymentAmount(points: number, pointValueUsdCents: number): number {
  const p = Math.max(0, toInt(points))
  const v = Math.max(0, toInt(pointValueUsdCents))
  const amount = p * v
  assertSafe(amount, 'points payment amount')
  return amount
}

/** Payment-currency minor value of redeeming `points`. */
export function pointsPaymentMinor(
  points: number,
  pointValueUsdCents: number,
  currency: CurrencyCode = 'USD',
  rate: RateInput = null,
): number {
  return convertUsdBaseToCurrencyMinor(
    pointsPaymentAmount(points, pointValueUsdCents),
    currency,
    rate,
  )
}

/**
 * Maximum points a customer may redeem against `totalDueMinor` (remaining
 * amount due in the payment currency), never exceeding available points and
 * never converting to a minor amount above the amount due.
 */
export function maxRedeemablePoints(
  availablePoints: number,
  totalDueMinor: number,
  pointValueUsdCents: number,
  currency: CurrencyCode = 'USD',
  rate: RateInput = null,
): number {
  const available = Math.max(0, toInt(availablePoints))
  const due = toInt(totalDueMinor)
  const value = Math.max(0, toInt(pointValueUsdCents))
  if (available === 0 || value === 0 || due <= 0) return 0
  try {
    const dueUsd = convertCurrencyMinorToUsdCents(due, currency, rate)
    let points = Math.max(0, Math.floor(dueUsd / value))
    const minorFor = (p: number) =>
      convertUsdBaseToCurrencyMinor(p * value, currency, rate)
    while (points > 0 && minorFor(points) > due) points -= 1
    while (minorFor(points + 1) <= due) points += 1
    return Math.min(available, points)
  } catch {
    return 0
  }
}

/** Convenience: minor-unit digits for a currency (`USD/TL: 2`, `SYP: 0`). */
export { MINOR_DIGITS }

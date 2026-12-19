/**
 * Labels / price tags — pure helpers (defaults, barcode rules, naming).
 *
 * No DOM and no React: shared by the label print modal preview, the print
 * HTML builder and unit tests.
 *
 * Default prices (contract Feature 2 / 9):
 *   USD = salePriceUsdCents when > 0 else costUsdCents (legacy "cost" price).
 *   TL  = fixed salePriceTlMinor when set, else USD converted at today's TL
 *         rate and rounded to `roundingStepTl` (0 = off).
 *   SYP = fixed salePriceSypMinor when set, else USD converted at today's SYP
 *         rate and rounded to `roundingStepSyp` (0 = off).
 * A missing rate leaves that currency at 0 (the UI can still edit it).
 */
import type { ProductSummary } from './api'
import { convertUsdCentsToCurrencyMinor, roundToStep } from './rates'

export type LabelTemplate = 'product' | 'shelf'
export type LabelLang = 'ar' | 'en'

/** Prices printed on one label, in each currency's minor units. */
export interface LabelPrices {
  usdMinor: number
  tlMinor: number
  sypMinor: number
}

/** One label to print (copies ≥ 1 expands into that many physical labels). */
export interface LabelItemInput {
  product: ProductSummary
  prices: LabelPrices
  copies?: number
  template?: LabelTemplate
}

/** Alias for callers that name the expanded print model `LabelData`. */
export type LabelData = LabelItemInput

/** Rate input: a `{ TL, SYP }` map of `{ unitsPerUsd }` (AppRates is compatible). */
export interface LabelRatesInput {
  TL?: { unitsPerUsd?: string | null } | null
  SYP?: { unitsPerUsd?: string | null } | null
}

/** Subset of settings that affects label default prices. */
export interface LabelSettingsInput {
  roundingStepTl?: number | null
  roundingStepSyp?: number | null
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0
}

function convertRounded(
  usdCents: number,
  currency: 'TL' | 'SYP',
  unitsPerUsd: string | null | undefined,
  step: number | null | undefined,
): number {
  if (!unitsPerUsd) return 0
  try {
    const converted = convertUsdCentsToCurrencyMinor(usdCents, currency, unitsPerUsd)
    return roundToStep(converted, typeof step === 'number' && Number.isFinite(step) ? step : 0)
  } catch {
    return 0
  }
}

/**
 * Default label prices for a product: fixed per-currency prices when set,
 * otherwise converted from USD and rounded to the configured step.
 */
export function defaultLabelPrices(
  product: ProductSummary,
  rates: LabelRatesInput | null | undefined,
  settings: LabelSettingsInput | null | undefined,
): LabelPrices {
  const salePrice = nonNegativeInt(product.salePriceUsdCents)
  const cost = nonNegativeInt(product.costUsdCents)
  const usdMinor = salePrice > 0 ? salePrice : cost

  const tlFixed =
    typeof product.salePriceTlMinor === 'number' &&
    Number.isFinite(product.salePriceTlMinor) &&
    product.salePriceTlMinor >= 0
      ? Math.trunc(product.salePriceTlMinor)
      : null
  const sypFixed =
    typeof product.salePriceSypMinor === 'number' &&
    Number.isFinite(product.salePriceSypMinor) &&
    product.salePriceSypMinor >= 0
      ? Math.trunc(product.salePriceSypMinor)
      : null

  const tlMinor =
    tlFixed !== null
      ? tlFixed
      : convertRounded(usdMinor, 'TL', rates?.TL?.unitsPerUsd, settings?.roundingStepTl)
  const sypMinor =
    sypFixed !== null
      ? sypFixed
      : convertRounded(usdMinor, 'SYP', rates?.SYP?.unitsPerUsd, settings?.roundingStepSyp)

  return { usdMinor, tlMinor, sypMinor }
}

/** EAN-13 check digit for the first 12 digits, or null if not 12 digits. */
export function computeEan13CheckDigit(first12: string): number | null {
  const digits = (first12 ?? '').trim()
  if (!/^\d{12}$/.test(digits)) return null
  let sum = 0
  for (let i = 0; i < 12; i++) {
    sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3)
  }
  return (10 - (sum % 10)) % 10
}

/** Whether `value` is a 13-digit numeric EAN-13 with a valid check digit. */
export function isValidEan13(value: string): boolean {
  const digits = (value ?? '').trim()
  if (!/^\d{13}$/.test(digits)) return false
  const check = computeEan13CheckDigit(digits.slice(0, 12))
  return check !== null && check === Number(digits[12])
}

/**
 * Barcode symbology for a value: valid 13-digit EAN-13 uses `EAN13`,
 * anything else falls back to `CODE128` (JsBarcode never throws on EAN13
 * checksum failures this way).
 */
export function barcodeFormatFor(value: string): 'EAN13' | 'CODE128' {
  return isValidEan13(value) ? 'EAN13' : 'CODE128'
}

/** Barcode content for a product: barcode when present, else SKU. */
export function barcodeValueFor(
  product: Pick<ProductSummary, 'barcode' | 'sku'> | null | undefined,
): string {
  if (!product) return ''
  const barcode = typeof product.barcode === 'string' ? product.barcode.trim() : ''
  if (barcode) return barcode
  return typeof product.sku === 'string' ? product.sku.trim() : ''
}

/** Localized product display name for labels (falls back to the other language/SKU). */
export function labelProductName(
  product: Pick<ProductSummary, 'nameAr' | 'nameEn' | 'sku'> | null | undefined,
  lang: LabelLang,
): string {
  if (!product) return ''
  const ar = typeof product.nameAr === 'string' ? product.nameAr.trim() : ''
  const en = typeof product.nameEn === 'string' ? product.nameEn.trim() : ''
  const primary = lang === 'ar' ? ar || en : en || ar
  return primary || (typeof product.sku === 'string' ? product.sku.trim() : '')
}

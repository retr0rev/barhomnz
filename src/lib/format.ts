/**
 * Display formatting for money (and anything else the POS renders).
 *
 * Money is always integer minor units (spec §7): USD cents, TL minor units
 * (2 digits), SYP whole pounds (0 digits). This module only *displays* those
 * integers — it never does money arithmetic.
 */
import { MINOR_DIGITS, type CurrencyCode } from '../../shared/types'
import type { Lang } from '../i18n/en'

/**
 * Display locales. Arabic deliberately pins Latin digits (`-u-nu-latn`):
 * prices stay scannable 0-9 at the counter and match the printed receipt,
 * while grouping still comes from the locale. Change this single map if the
 * owner ever prefers Arabic-Indic digits (٠١٢…).
 */
const LOCALES: Record<Lang, string> = {
  en: 'en-US',
  ar: 'ar-SY-u-nu-latn',
}

const groupingFormatters = new Map<string, Intl.NumberFormat>()
const decimalSeparators = new Map<string, string>()

function groupingFormatter(locale: string): Intl.NumberFormat {
  let formatter = groupingFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      useGrouping: true,
      maximumFractionDigits: 0,
    })
    groupingFormatters.set(locale, formatter)
  }
  return formatter
}

function decimalSeparator(locale: string): string {
  let separator = decimalSeparators.get(locale)
  if (separator === undefined) {
    separator =
      new Intl.NumberFormat(locale)
        .formatToParts(0.5)
        .find(part => part.type === 'decimal')?.value ?? '.'
    decimalSeparators.set(locale, separator)
  }
  return separator
}

/**
 * Isolate a money string as one left-to-right run.
 *
 * In an RTL paragraph the space between the number (weak EN) and the
 * currency code (strong L) resolves to RTL, so "55.00 USD" renders as
 * "USD 55.00" — currency-first. That is valid Arabic, but receipts and PDFs
 * print "55.00 USD"; wrapping the whole amount in a Unicode LTR isolate
 * keeps every surface identical without touching each call site.
 */
const LRI = '\u2066'
const PDI = '\u2069'

function isolateLtr(text: string): string {
  return `${LRI}${text}${PDI}`
}

/**
 * Format an integer minor-unit amount: `formatMoneyMinor(5500, 'USD', 'en')`
 * → `"55.00 USD"`. The integer/fraction split uses BigInt so no
 * floating-point money math happens; Intl only supplies grouping and the
 * decimal separator. The currency code is always appended explicitly.
 *
 * Defensive (review M8): a malformed backend/report DTO can hand us
 * `undefined`/`NaN`/`Infinity`; `BigInt()` would throw a `RangeError` and
 * white-screen the page. Non-finite/non-number input therefore renders as
 * `0` instead of crashing — reports rely on this guard rather than
 * duplicating a mapper per report shape.
 */
export function formatMoneyMinor(
  minor: number,
  currency: CurrencyCode,
  lang: Lang = 'en',
): string {
  const digits = MINOR_DIGITS[currency]
  const safe = typeof minor === 'number' && Number.isFinite(minor) ? Math.trunc(minor) : 0
  const negative = safe < 0
  const absolute = BigInt(Math.abs(safe))
  const scale = 10n ** BigInt(digits)
  const whole = absolute / scale
  const fraction = absolute % scale

  const wholeText = groupingFormatter(LOCALES[lang]).format(Number(whole))
  const fractionText =
    digits > 0
      ? `${decimalSeparator(LOCALES[lang])}${fraction.toString().padStart(digits, '0')}`
      : ''

  return isolateLtr(`${negative ? '-' : ''}${wholeText}${fractionText} ${currency}`)
}

/** USD-cent shorthand for the POS grid and ticket (USD is the base price). */
export function formatUsdCents(cents: number, lang: Lang = 'en'): string {
  return formatMoneyMinor(cents, 'USD', lang)
}

/**
 * Format a reference weight stored in grams as kilograms, trimming
 * trailing zeros (`1250 → "1.25"`, `1000 → "1"`) and isolating the number
 * as one LTR run. The caller appends the localized unit label.
 */
export function formatWeightGrams(grams: number, lang: Lang = 'en'): string {
  const safe = typeof grams === 'number' && Number.isFinite(grams) ? Math.max(0, Math.trunc(grams)) : 0
  const whole = Math.floor(safe / 1000)
  const fraction = safe % 1000
  const wholeText = groupingFormatter(LOCALES[lang]).format(whole)
  const fractionText =
    fraction > 0
      ? `${decimalSeparator(LOCALES[lang])}${fraction.toString().padStart(3, '0').replace(/0+$/, '')}`
      : ''
  return isolateLtr(`${wholeText}${fractionText}`)
}

/**
 * `2026-12-13` → `13/12/2026`. Day-first in both languages (the shop's
 * convention), always one Latin/LTR run so bidi cannot reorder it.
 */
export function formatBusinessDate(iso: string, lang: Lang = 'ar'): string {
  void lang
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  return match ? `${match[3]}/${match[2]}/${match[1]}` : iso
}

/**
 * Arabic has four plural buckets for counted nouns. A literal "2 عناصر"
 * (the old output) is wrong Arabic; this picks the right form:
 *   0 → لا عناصر · 1 → عنصر واحد · 2 → عنصران · 3–10 → N عناصر
 *   11–99 → N عنصراً · 100+ → N عنصر
 */
export function formatItemCount(count: number, lang: Lang = 'ar'): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
  if (lang === 'en') return `${n} ${n === 1 ? 'item' : 'items'}`
  // Invoice lines are "بنود" in accounting Arabic, not "عناصر".
  if (n === 0) return 'لا بنود'
  if (n === 1) return 'بند واحد'
  if (n === 2) return 'بندان'
  const mod100 = n % 100
  if (mod100 >= 3 && mod100 <= 10) return `${n} بنود`
  if (mod100 >= 11 && mod100 <= 99) return `${n} بنداً`
  return `${n} بند`
}

/** Product count for the catalog header (`صنف`), same Arabic plural rules. */
export function formatProductCount(count: number, lang: Lang = 'ar'): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
  if (lang === 'en') return `${n} ${n === 1 ? 'product' : 'products'}`
  if (n === 0) return 'لا أصناف'
  if (n === 1) return 'صنف واحد'
  if (n === 2) return 'صنفان'
  const mod100 = n % 100
  if (mod100 >= 3 && mod100 <= 10) return `${n} أصناف`
  if (mod100 >= 11 && mod100 <= 99) return `${n} صنفاً`
  return `${n} صنف`
}

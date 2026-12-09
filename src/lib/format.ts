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

  return `${negative ? '-' : ''}${wholeText}${fractionText} ${currency}`
}

/** USD-cent shorthand for the POS grid and ticket (USD is the base price). */
export function formatUsdCents(cents: number, lang: Lang = 'en'): string {
  return formatMoneyMinor(cents, 'USD', lang)
}

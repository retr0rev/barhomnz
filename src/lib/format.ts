/**
 * Display formatting for money (and anything else the POS renders).
 *
 * Money is always integer minor units (spec §7): USD cents, TL minor units
 * (2 digits), SYP whole pounds (0 digits). This module only *displays* those
 * integers — it never does money arithmetic.
 */
import { MINOR_DIGITS, type CurrencyCode } from '../../shared/types'
import type { Lang } from '../i18n/en'
import { minorToDecimalText } from './decimal'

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

const DATE_LOCALES: Record<Lang, string> = {
  en: 'en-US',
  ar: 'ar-EG-u-nu-latn',
}

const CURRENCY_SYMBOLS: Record<CurrencyCode, string> = {
  USD: '$',
  TL: '₺',
  SYP: 'ل.س',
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

/* ------------------------------------------------------------------ */
/* v2 helpers                                                          */
/* ------------------------------------------------------------------ */

/**
 * Raseed-style money display: `$12.00`, `₺43.13`, `12,345 ل.س`.
 * Uses Latin digits and locale grouping; integer/fraction split is BigInt
 * so no float drift. Non-finite input renders as zero.
 */
export function formatMoney(
  minor: number,
  code: CurrencyCode = 'USD',
  lang: Lang = 'ar',
): string {
  const digits = MINOR_DIGITS[code] ?? 2
  const safe = typeof minor === 'number' && Number.isFinite(minor) ? Math.trunc(minor) : 0
  const negative = safe < 0
  const absolute = BigInt(Math.abs(safe))
  const scale = 10n ** BigInt(digits)
  const whole = absolute / scale
  const fraction = absolute % scale
  const wholeText = groupingFormatter(LOCALES[lang] ?? LOCALES.en).format(Number(whole))
  const fractionText =
    digits > 0 ? `.${fraction.toString().padStart(digits, '0')}` : ''
  const sign = negative ? '-' : ''
  const symbol = CURRENCY_SYMBOLS[code] ?? '$'
  // Isolate the whole amount as one LTR run so the sign/symbol never flip
  // to the wrong side inside Arabic (RTL) paragraphs.
  const core =
    code === 'SYP'
      ? `${sign}${wholeText}${fractionText} ${symbol}`
      : `${sign}${symbol}${wholeText}${fractionText}`
  return isolateLtr(core)
}

/** Signed money with an explicit `+` for positive amounts. */
export function formatSignedMoney(
  minor: number,
  code: CurrencyCode = 'USD',
  lang: Lang = 'ar',
): string {
  const safe = typeof minor === 'number' && Number.isFinite(minor) ? Math.trunc(minor) : 0
  const base = formatMoney(safe, code, lang)
  // Put the plus sign inside the LTR isolate so it stays to the left of
  // the currency symbol in RTL text too.
  return safe > 0 ? base.replace(LRI, `${LRI}+`) : base
}

/** Compact money for chart axes and tight cards: `$1.2K`, `12.3K ل.س`. */
export function formatCompactMoney(
  minor: number,
  code: CurrencyCode = 'USD',
  lang: Lang = 'ar',
): string {
  const digits = MINOR_DIGITS[code] ?? 2
  const safe = typeof minor === 'number' && Number.isFinite(minor) ? minor : 0
  const major = safe / 10 ** digits
  const abs = Math.abs(major)
  let num: string
  if (abs >= 1_000_000_000) num = `${(major / 1_000_000_000).toFixed(1)}B`
  else if (abs >= 1_000_000) num = `${(major / 1_000_000).toFixed(1)}M`
  else if (abs >= 1_000) num = `${(major / 1_000).toFixed(1)}K`
  else num = formatNumber(major, 0, 0, lang)
  const symbol = CURRENCY_SYMBOLS[code] ?? '$'
  return isolateLtr(code === 'SYP' ? `${num} ${symbol}` : `${symbol}${num}`)
}

/** Number formatting with Latin digits and locale grouping. */
export function formatNumber(
  value: number,
  maxFractionDigits = 2,
  minFractionDigits = 0,
  lang: Lang = 'en',
): string {
  if (!Number.isFinite(value)) return '0'
  return new Intl.NumberFormat(LOCALES[lang] ?? 'en-US', {
    maximumFractionDigits: maxFractionDigits,
    minimumFractionDigits: minFractionDigits,
  }).format(value)
}

/** Quantity display: up to 3 decimals, grouping, trimmed zeros. */
export function formatQty(value: number, lang: Lang = 'ar'): string {
  if (!Number.isFinite(value)) return '0'
  return new Intl.NumberFormat(LOCALES[lang] ?? 'en-US', {
    maximumFractionDigits: 3,
    minimumFractionDigits: 0,
  }).format(value)
}

/** Basis points → percentage text (`1500` → `"15%"`, `1250` → `"12.5%"`). */
export function formatPercentBp(bp: number, decimals = 1, lang: Lang = 'en'): string {
  if (!Number.isFinite(bp)) return '0%'
  const v = bp / 100
  return `${formatNumber(v, decimals, v % 1 === 0 ? 0 : Math.min(decimals, 1), lang)}%`
}

/** Ratio in 0..1 → percentage text (`0.456` → `"45.6%"`). */
export function formatShare(share: number, lang: Lang = 'en'): string {
  if (!Number.isFinite(share)) return '0%'
  return `${formatNumber(share * 100, 1, 0, lang)}%`
}

export type DateInput = number | string | Date

function toDateMs(value: DateInput): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  const text = value.trim()
  if (!text) return Number.NaN
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split('-').map(Number)
    return new Date(y, m - 1, d).getTime()
  }
  return Date.parse(text)
}

function fmtDate(ms: number, options: Intl.DateTimeFormatOptions, lang: Lang): string {
  if (!Number.isFinite(ms)) return ''
  try {
    return new Intl.DateTimeFormat(DATE_LOCALES[lang] ?? DATE_LOCALES.ar, options).format(
      new Date(ms),
    )
  } catch {
    return new Date(ms).toLocaleDateString()
  }
}

export function formatTime(value: DateInput, lang: Lang = 'ar'): string {
  return fmtDate(toDateMs(value), { hour: 'numeric', minute: '2-digit', hour12: true }, lang)
}

export function formatDate(
  value: DateInput,
  style: 'short' | 'medium' | 'long' = 'medium',
  lang: Lang = 'ar',
): string {
  const ms = toDateMs(value)
  if (style === 'short') return fmtDate(ms, { day: 'numeric', month: 'short' }, lang)
  if (style === 'long') {
    return fmtDate(
      ms,
      { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' },
      lang,
    )
  }
  return fmtDate(ms, { day: 'numeric', month: 'short', year: 'numeric' }, lang)
}

export function formatDateTime(value: DateInput, lang: Lang = 'ar'): string {
  const sep = lang === 'ar' ? '، ' : ', '
  return `${formatDate(value, 'short', lang)}${sep}${formatTime(value, lang)}`
}

export function formatFullDateTime(value: DateInput, lang: Lang = 'ar'): string {
  const sep = lang === 'ar' ? '، ' : ', '
  return `${formatDate(value, 'long', lang)}${sep}${formatTime(value, lang)}`
}

export function formatRelativeTime(
  value: DateInput,
  lang: Lang | number = 'ar',
  now: number = Date.now(),
): string {
  let language: Lang = 'ar'
  let nowMs = now
  if (typeof lang === 'number') {
    nowMs = lang
  } else {
    language = lang
  }
  const ms = toDateMs(value)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const n = new Date(nowMs)
  const dayStart = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const dayDiff = Math.round((dayStart(n) - dayStart(d)) / 86_400_000)
  const sep = language === 'ar' ? '، ' : ', '
  const time = formatTime(ms, language)
  if (dayDiff === 0) return `${language === 'ar' ? 'اليوم' : 'Today'}${sep}${time}`
  if (dayDiff === 1) return `${language === 'ar' ? 'أمس' : 'Yesterday'}${sep}${time}`
  if (dayDiff > 1 && dayDiff < 7) {
    return `${formatDate(ms, 'short', language)}${sep}${time}`
  }
  return formatDate(ms, 'medium', language)
}

export function parseLocalDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1)
}

export function formatDateFromISO(dateStr: string, lang: Lang = 'ar'): string {
  return formatDate(parseLocalDate(dateStr).getTime(), 'short', lang)
}

export function formatWeekdayShort(dateStr: string, lang: Lang = 'ar'): string {
  return fmtDate(parseLocalDate(dateStr).getTime(), { weekday: 'short' }, lang)
}

export function formatDayNumber(dateStr: string): string {
  return String(parseLocalDate(dateStr).getDate())
}

/* ------------------------------------------------------------------ */
/* Input parsing (Latin/Arabic digits, half-up rounding)               */
/* ------------------------------------------------------------------ */

/** Convert Arabic-Indic digits and decimal separator to ASCII. */
export function normalizeDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, '.')
}

const INPUT_DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/

/**
 * Parse a money input text into minor units, rounding half-up on the first
 * digit beyond the currency's precision (for 2-digit currencies: half-up on
 * the 3rd decimal). `parseMoneyInput('12.345')` → `1235`.
 * Accepts either `parseMoneyInput(text, currency)` or digits count.
 * Empty/blank → 0; invalid → NaN.
 */
export function parseMoneyInput(
  input: string,
  currencyOrDigits: CurrencyCode | number = 2,
): number {
  const digits =
    typeof currencyOrDigits === 'number'
      ? Math.max(0, Math.trunc(currencyOrDigits))
      : MINOR_DIGITS[currencyOrDigits] ?? 2
  const normalized = normalizeDigits(input ?? '')
    .replace(/[,\s٬]/g, '')
    .trim()
  if (normalized === '') return 0
  if (!INPUT_DECIMAL.test(normalized)) return Number.NaN
  const [intPartRaw, fracRaw = ''] = normalized.split('.')
  const intPart = intPartRaw || '0'
  const kept = fracRaw.slice(0, digits)
  const roundDigit = fracRaw.length > digits ? Number(fracRaw[digits]) : 0
  const minor =
    BigInt(intPart) * 10n ** BigInt(digits) +
    BigInt((kept || '').padEnd(digits, '0') || '0') +
    (roundDigit >= 5 ? 1n : 0n)
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) return Number.NaN
  return Number(minor)
}

/** Render integer minor units as an editable major-unit input string. */
export function toMajorInput(minor: number, code: CurrencyCode = 'USD'): string {
  const digits = MINOR_DIGITS[code] ?? 2
  const safe = typeof minor === 'number' && Number.isFinite(minor) ? Math.trunc(minor) : 0
  try {
    return minorToDecimalText(safe, digits)
  } catch {
    return String(safe)
  }
}

/** Parse a quantity input, rounded to 3 decimals. Invalid → NaN. */
export function parseQtyInput(input: string): number {
  const normalized = normalizeDigits(input ?? '')
    .replace(/[,\s٬]/g, '')
    .trim()
  if (!INPUT_DECIMAL.test(normalized)) return Number.NaN
  const value = Number(normalized)
  if (!Number.isFinite(value)) return Number.NaN
  return Math.round(value * 1000) / 1000
}

export function formatFileSize(bytes: number, lang: Lang = 'ar'): string {
  const safe = typeof bytes === 'number' && Number.isFinite(bytes) ? Math.max(0, bytes) : 0
  if (safe < 1024) return lang === 'ar' ? `${Math.trunc(safe)} بايت` : `${Math.trunc(safe)} B`
  if (safe < 1024 * 1024) {
    return lang === 'ar'
      ? `${(safe / 1024).toFixed(1)} ك.ب`
      : `${(safe / 1024).toFixed(1)} KB`
  }
  if (safe < 1024 * 1024 * 1024) {
    return lang === 'ar'
      ? `${(safe / (1024 * 1024)).toFixed(2)} م.ب`
      : `${(safe / (1024 * 1024)).toFixed(2)} MB`
  }
  return lang === 'ar'
    ? `${(safe / (1024 * 1024 * 1024)).toFixed(2)} ج.ب`
    : `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function getInitials(name: string, fallback = '؟'): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return fallback
  return parts
    .slice(0, 2)
    .map(p => p[0])
    .join('')
}

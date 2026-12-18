import { describe, expect, it } from 'vitest'
import {
  formatCompactMoney,
  formatDate,
  formatDateFromISO,
  formatDateTime,
  formatFileSize,
  formatMoney,
  formatMoneyMinor,
  formatNumber,
  formatPercentBp,
  formatQty,
  formatRelativeTime,
  formatShare,
  formatSignedMoney,
  formatTime,
  getInitials,
  normalizeDigits,
  parseMoneyInput,
  parseQtyInput,
  toMajorInput,
} from '../../src/lib/format'

// Money strings are isolated as LTR runs so bidi never flips the sign or
// currency symbol inside Arabic/RTL paragraphs.
const iso = (value: string) => `\u2066${value}\u2069`

describe('formatMoney (Raseed style)', () => {
  it('formats USD and TL with a leading symbol', () => {
    expect(formatMoney(5500, 'USD', 'en')).toBe(iso('$55.00'))
    expect(formatMoney(5500, 'USD', 'ar')).toBe(iso('$55.00'))
    expect(formatMoney(4313, 'TL', 'en')).toBe(iso('₺43.13'))
    expect(formatMoney(4313, 'TL', 'ar')).toBe(iso('₺43.13'))
  })

  it('formats SYP with zero digits and a trailing symbol', () => {
    expect(formatMoney(12345, 'SYP', 'en')).toBe(iso('12,345 ل.س'))
    expect(formatMoney(145000, 'SYP', 'ar')).toBe(iso('145,000 ل.س'))
    expect(formatMoney(0, 'SYP', 'en')).toBe(iso('0 ل.س'))
  })

  it('handles negatives, zero and non-finite input', () => {
    expect(formatMoney(0, 'USD', 'en')).toBe(iso('$0.00'))
    expect(formatMoney(1, 'USD', 'en')).toBe(iso('$0.01'))
    expect(formatMoney(-5500, 'USD', 'en')).toBe(iso('-$55.00'))
    expect(formatMoney(-4313, 'TL', 'en')).toBe(iso('-₺43.13'))
    expect(formatMoney(-12345, 'SYP', 'en')).toBe(iso('-12,345 ل.س'))
    expect(formatMoney(Number.NaN, 'USD', 'en')).toBe(iso('$0.00'))
    expect(formatMoney(undefined as unknown as number, 'USD', 'en')).toBe(iso('$0.00'))
  })

  it('keeps the legacy formatMoneyMinor export intact', () => {
    expect(formatMoneyMinor(5500, 'USD', 'en')).toBe('\u206655.00 USD\u2069')
  })
})

describe('formatSignedMoney / formatCompactMoney / formatQty', () => {
  it('adds + only to positive signed amounts', () => {
    expect(formatSignedMoney(5500, 'USD', 'en')).toBe(iso('+$55.00'))
    expect(formatSignedMoney(-5500, 'USD', 'en')).toBe(iso('-$55.00'))
    expect(formatSignedMoney(0, 'USD', 'en')).toBe(iso('$0.00'))
    expect(formatSignedMoney(12345, 'SYP', 'ar')).toBe(iso('+12,345 ل.س'))
  })

  it('formats compact money for chart axes', () => {
    expect(formatCompactMoney(120000, 'USD', 'en')).toBe(iso('$1.2K'))
    expect(formatCompactMoney(12345, 'USD', 'en')).toBe(iso('$123'))
    expect(formatCompactMoney(15000000, 'USD', 'en')).toBe(iso('$150.0K'))
    expect(formatCompactMoney(1234500, 'SYP', 'ar')).toBe(iso('1.2M ل.س'))
    expect(formatCompactMoney(0, 'TL', 'en')).toBe(iso('₺0'))
  })

  it('formats quantities with up to 3 decimals', () => {
    expect(formatQty(1.5)).toBe('1.5')
    expect(formatQty(2.3456)).toBe('2.346')
    expect(formatQty(1234.5)).toBe('1,234.5')
    expect(formatQty(Number.NaN)).toBe('0')
  })

  it('formats numbers with locale grouping', () => {
    expect(formatNumber(1234.567, 2, 0, 'en')).toBe('1,234.57')
    expect(formatNumber(Number.NaN)).toBe('0')
  })
})

describe('percent helpers', () => {
  it('formatPercentBp converts basis points to percent', () => {
    expect(formatPercentBp(1500)).toBe('15%')
    expect(formatPercentBp(1250)).toBe('12.5%')
    expect(formatPercentBp(0)).toBe('0%')
    expect(formatPercentBp(10000)).toBe('100%')
    expect(formatPercentBp(Number.NaN)).toBe('0%')
  })

  it('formatShare converts a 0..1 ratio to percent', () => {
    expect(formatShare(0.456)).toBe('45.6%')
    expect(formatShare(1)).toBe('100%')
    expect(formatShare(0)).toBe('0%')
    expect(formatShare(Number.NaN)).toBe('0%')
  })
})

describe('parseMoneyInput / toMajorInput', () => {
  it('parses blank as 0 and common decimals to cents', () => {
    expect(parseMoneyInput('')).toBe(0)
    expect(parseMoneyInput('   ')).toBe(0)
    expect(parseMoneyInput('12.5')).toBe(1250)
    expect(parseMoneyInput('12')).toBe(1200)
    expect(parseMoneyInput('0.07')).toBe(7)
    expect(parseMoneyInput('.5')).toBe(50)
    expect(parseMoneyInput('1,234.5')).toBe(123450)
  })

  it('rounds half-up on the 3rd decimal for 2-digit currencies', () => {
    expect(parseMoneyInput('12.345')).toBe(1235)
    expect(parseMoneyInput('12.344')).toBe(1234)
    expect(parseMoneyInput('12.399')).toBe(1240)
    expect(parseMoneyInput('12.345', 'TL')).toBe(1235)
    expect(parseMoneyInput('192.50', 'TL')).toBe(19250)
    expect(parseMoneyInput('145000', 'SYP')).toBe(145000)
    expect(parseMoneyInput('100.5', 'SYP')).toBe(101)
  })

  it('accepts Arabic-Indic digits and decimal separator', () => {
    expect(normalizeDigits('١٢٣٫٤')).toBe('123.4')
    expect(parseMoneyInput('١٢.٣٤٥')).toBe(1235)
    expect(parseMoneyInput('١٤٥٠٠٠', 'SYP')).toBe(145000)
  })

  it('returns NaN for invalid input', () => {
    expect(parseMoneyInput('abc')).toBeNaN()
    expect(parseMoneyInput('-5')).toBeNaN()
    expect(parseMoneyInput('1.2.3')).toBeNaN()
    expect(parseMoneyInput('12.', 2)).toBe(1200)
  })

  it('toMajorInput renders editable canonical text', () => {
    expect(toMajorInput(5500, 'USD')).toBe('55.00')
    expect(toMajorInput(0, 'TL')).toBe('0.00')
    expect(toMajorInput(145000, 'SYP')).toBe('145000')
    expect(toMajorInput(-5500, 'USD')).toBe('-55.00')
  })

  it('parseQtyInput rounds to 3 decimals and rejects garbage', () => {
    expect(parseQtyInput('2')).toBe(2)
    expect(parseQtyInput('1.2345')).toBe(1.235)
    expect(parseQtyInput('٢.٥')).toBe(2.5)
    expect(parseQtyInput('1,200')).toBe(1200)
    expect(parseQtyInput('abc')).toBeNaN()
    expect(parseQtyInput('')).toBeNaN()
  })
})

describe('date and time helpers', () => {
  const ms = new Date(2026, 11, 18, 19, 45, 0).getTime()

  it('formats dates in English and Arabic (Latin digits)', () => {
    expect(formatDate(ms, 'short', 'en')).toBe('Dec 18')
    expect(formatDate(ms, 'medium', 'en')).toBe('Dec 18, 2026')
    expect(formatDate(ms, 'long', 'en')).toBe('Friday, December 18, 2026')
    expect(formatDate(ms, 'short', 'ar')).toContain('18')
    expect(formatDate(ms, 'short', 'ar')).not.toMatch(/[٠-٩]/)
    expect(formatDateFromISO('2026-12-13', 'en')).toBe('Dec 13')
  })

  it('formats times and datetimes in both languages', () => {
    expect(formatTime(ms, 'en')).toBe('7:45 PM')
    expect(formatTime(ms, 'ar')).toContain('7:45')
    expect(formatDateTime(ms, 'en')).toBe('Dec 18, 7:45 PM')
    expect(formatDateTime(ms, 'ar')).toBe(`${formatDate(ms, 'short', 'ar')}، ${formatTime(ms, 'ar')}`)
  })

  it('formats relative times with localized Today/Yesterday labels', () => {
    const sameDayLater = new Date(2026, 11, 18, 21, 0, 0).getTime()
    const nextDay = new Date(2026, 11, 19, 10, 0, 0).getTime()
    const nextWeek = new Date(2026, 11, 28, 10, 0, 0).getTime()
    expect(formatRelativeTime(ms, 'en', sameDayLater)).toBe('Today, 7:45 PM')
    expect(formatRelativeTime(ms, 'en', nextDay)).toBe('Yesterday, 7:45 PM')
    expect(formatRelativeTime(ms, 'ar', sameDayLater)).toContain('اليوم')
    expect(formatRelativeTime(ms, 'ar', nextDay)).toContain('أمس')
    expect(formatRelativeTime(ms, 'en', nextWeek)).toBe('Dec 18, 2026')
    // Legacy numeric second argument is treated as `now`.
    expect(formatRelativeTime(ms, nextDay)).toContain('أمس')
  })
})

describe('misc display helpers', () => {
  it('formatFileSize is bilingual', () => {
    expect(formatFileSize(512, 'ar')).toBe('512 بايت')
    expect(formatFileSize(2048, 'en')).toBe('2.0 KB')
    expect(formatFileSize(2 * 1024 * 1024, 'ar')).toBe('2.00 م.ب')
    expect(formatFileSize(2 * 1024 * 1024, 'en')).toBe('2.00 MB')
    expect(formatFileSize(Number.NaN, 'en')).toBe('0 B')
  })

  it('getInitials takes up to two word initials', () => {
    expect(getInitials('أحمد علي')).toBe('أع')
    expect(getInitials('John Doe Smith')).toBe('JD')
    expect(getInitials('retr0')).toBe('r')
    expect(getInitials('   ')).toBe('؟')
    expect(getInitials('', '-')).toBe('-')
  })
})

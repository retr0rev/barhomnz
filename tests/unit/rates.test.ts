import { describe, expect, it } from 'vitest'
import {
  convertCurrencyMinorToUsdCents,
  convertUsdBaseToCurrencyMinor,
  convertUsdCentsToCurrencyMinor,
  formatRateDisplay,
  formatRateInput,
  isPositiveRateString,
  isRateStale,
  isValidRateString,
  netUsdCentsFromCurrencyMinor,
  parseRateToRational,
  pickRate,
  rateAgeHours,
  RATE_STALE_MS,
  roundDivHalfUp,
} from '../../src/lib/rates'

describe('parseRateToRational', () => {
  it('parses decimal rate strings exactly', () => {
    expect(parseRateToRational('38.50')).toEqual({ numerator: 3850n, scale: 2 })
    expect(parseRateToRational('14500')).toEqual({ numerator: 14500n, scale: 0 })
    expect(parseRateToRational('0.5')).toEqual({ numerator: 5n, scale: 1 })
    expect(parseRateToRational(' 12.345 ')).toEqual({ numerator: 12345n, scale: 3 })
  })

  it('accepts Arabic-Indic digits', () => {
    expect(parseRateToRational('٣٨.٥')).toEqual({ numerator: 385n, scale: 1 })
  })

  it('throws on malformed or non-positive rates', () => {
    expect(() => parseRateToRational('')).toThrow(TypeError)
    expect(() => parseRateToRational('abc')).toThrow(TypeError)
    expect(() => parseRateToRational('1e3')).toThrow(TypeError)
    expect(() => parseRateToRational('0')).toThrow(RangeError)
    expect(() => parseRateToRational('0.000')).toThrow(RangeError)
  })
})

describe('rate string validation helpers', () => {
  it('isValidRateString requires decimal >= 1 (server rule)', () => {
    expect(isValidRateString('1')).toBe(true)
    expect(isValidRateString('1.0')).toBe(true)
    expect(isValidRateString('38.50')).toBe(true)
    expect(isValidRateString('14500')).toBe(true)
    expect(isValidRateString('0.99')).toBe(false)
    expect(isValidRateString('0')).toBe(false)
    expect(isValidRateString('')).toBe(false)
    expect(isValidRateString('abc')).toBe(false)
    expect(isValidRateString('1,000')).toBe(false)
  })

  it('isPositiveRateString accepts any positive decimal', () => {
    expect(isPositiveRateString('0.5')).toBe(true)
    expect(isPositiveRateString('38.5')).toBe(true)
    expect(isPositiveRateString('0')).toBe(false)
    expect(isPositiveRateString('0.0')).toBe(false)
    expect(isPositiveRateString('')).toBe(false)
  })
})

describe('roundDivHalfUp', () => {
  it('rounds halves away from zero on magnitude', () => {
    expect(roundDivHalfUp(5n, 2n)).toBe(3n)
    expect(roundDivHalfUp(4n, 2n)).toBe(2n)
    expect(roundDivHalfUp(-5n, 2n)).toBe(-3n)
    expect(roundDivHalfUp(1n, 3n)).toBe(0n)
    expect(roundDivHalfUp(2n, 3n)).toBe(1n)
    expect(roundDivHalfUp(7, 2)).toBe(4n)
  })
})

describe('convertUsdCentsToCurrencyMinor', () => {
  it('converts the TL vector: $60.00 at 38.50 → 231000 minor (1,231.00 TL)', () => {
    expect(convertUsdCentsToCurrencyMinor(6000, 'TL', '38.50')).toBe(231000)
  })

  it('converts the SYP vector: $10.00 at 14500 → 145000', () => {
    expect(convertUsdCentsToCurrencyMinor(1000, 'SYP', '14500')).toBe(145000)
  })

  it('is the identity for USD', () => {
    expect(convertUsdCentsToCurrencyMinor(12345, 'USD', null)).toBe(12345)
    expect(convertUsdBaseToCurrencyMinor(12345, 'USD', { unitsPerUsd: '38.50' })).toBe(12345)
  })

  it('rounds half-up on an exact .5 (rate "2.5", 1c → 2.5 minor → 3)', () => {
    expect(convertUsdCentsToCurrencyMinor(1, 'TL', '2.5')).toBe(3)
  })

  it('rounds half-up for SYP whole pounds (1c at rate "50" → 0.5 → 1)', () => {
    expect(convertUsdCentsToCurrencyMinor(1, 'SYP', '50')).toBe(1)
  })

  it('accepts a { unitsPerUsd } rate object via convertUsdBaseToCurrencyMinor', () => {
    expect(
      convertUsdBaseToCurrencyMinor(6000, 'TL', { unitsPerUsd: '38.50' }),
    ).toBe(231000)
    expect(convertUsdBaseToCurrencyMinor(1000, 'SYP', '14500')).toBe(145000)
  })

  it('throws for non-USD without a rate', () => {
    expect(() => convertUsdCentsToCurrencyMinor(100, 'TL', null)).toThrow(/Missing FX rate/)
    expect(() => convertUsdBaseToCurrencyMinor(100, 'SYP', null)).toThrow(/Missing FX rate/)
    expect(() => convertUsdBaseToCurrencyMinor(100, 'TL', { unitsPerUsd: '' })).toThrow()
  })

  it('throws on non-integer cent input', () => {
    expect(() => convertUsdCentsToCurrencyMinor(10.5, 'TL', '38.50')).toThrow(/safe integer/)
  })
})

describe('netUsdCentsFromCurrencyMinor', () => {
  it('converts the TL vector back: 211750 minor at 38.50 → 5500c', () => {
    expect(netUsdCentsFromCurrencyMinor(211750, 'TL', '38.50')).toBe(5500)
  })

  it('converts the SYP vector back: 137750 at 14500 → 950c', () => {
    expect(netUsdCentsFromCurrencyMinor(137750, 'SYP', '14500')).toBe(950)
  })

  it('is the identity for USD', () => {
    expect(netUsdCentsFromCurrencyMinor(5500, 'USD', null)).toBe(5500)
    expect(convertCurrencyMinorToUsdCents(5500, 'USD', null)).toBe(5500)
  })

  it('round-trips the TL vector subtotal exactly', () => {
    const minor = convertUsdCentsToCurrencyMinor(6000, 'TL', '38.50')
    expect(netUsdCentsFromCurrencyMinor(minor, 'TL', '38.50')).toBe(6000)
  })

  it('rounds half-up on an exact .5 cent (2 minor at rate "4" → 0.5c → 1c)', () => {
    expect(netUsdCentsFromCurrencyMinor(2, 'TL', '4')).toBe(1)
  })

  it('throws for TL without a rate', () => {
    expect(() => netUsdCentsFromCurrencyMinor(100, 'TL', null)).toThrow(/Missing FX rate/)
  })
})

describe('rate formatting', () => {
  it('formatRateInput strips trailing zeros and keeps invalid text', () => {
    expect(formatRateInput('38.50')).toBe('38.5')
    expect(formatRateInput('14500.00')).toBe('14500')
    expect(formatRateInput('0.500')).toBe('0.5')
    expect(formatRateInput(38.5)).toBe('38.5')
    expect(formatRateInput('')).toBe('')
    expect(formatRateInput(null)).toBe('')
    expect(formatRateInput(undefined)).toBe('')
    expect(formatRateInput('abc')).toBe('abc')
  })

  it('formatRateDisplay groups with Latin digits', () => {
    expect(formatRateDisplay('14500', 'en')).toBe('14,500')
    expect(formatRateDisplay('14500', 'ar')).toBe('14,500')
    expect(formatRateDisplay('38.5', 'en')).toBe('38.5')
    expect(formatRateDisplay(null)).toBe('—')
  })
})

describe('stale rate detection', () => {
  const now = new Date(2026, 11, 18, 12, 0, 0).getTime()
  const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString()

  it('treats missing rates as stale', () => {
    expect(isRateStale(null, now)).toBe(true)
    expect(isRateStale(undefined, now)).toBe(true)
    expect(isRateStale({}, now)).toBe(true)
  })

  it('uses createdAt when present and flags > 24 hours', () => {
    expect(isRateStale({ createdAt: hoursAgo(2) }, now)).toBe(false)
    expect(isRateStale({ createdAt: hoursAgo(23.9) }, now)).toBe(false)
    expect(isRateStale({ createdAt: hoursAgo(24) }, now)).toBe(false)
    expect(isRateStale({ createdAt: new Date(now - RATE_STALE_MS - 1).toISOString() }, now)).toBe(
      true,
    )
    expect(isRateStale({ createdAt: hoursAgo(25), effectiveDate: '2026-12-18' }, now)).toBe(true)
  })

  it('falls back to effectiveDate (local start of day)', () => {
    expect(isRateStale({ effectiveDate: '2026-12-18' }, now)).toBe(false)
    expect(isRateStale({ effectiveDate: '2026-12-17' }, now)).toBe(true)
    expect(isRateStale({ effectiveDate: 'not-a-date' }, now)).toBe(true)
  })

  it('rateAgeHours reports elapsed hours', () => {
    expect(rateAgeHours({ createdAt: hoursAgo(3) }, now)).toBeCloseTo(3, 5)
    expect(rateAgeHours({ effectiveDate: '2026-12-18' }, now)).toBe(12)
    expect(rateAgeHours(null, now)).toBeNull()
  })
})

describe('pickRate', () => {
  it('picks the matching currency or null for USD/missing', () => {
    const rates = { TL: { unitsPerUsd: '38.5' }, SYP: null }
    expect(pickRate(rates, 'TL')).toEqual({ unitsPerUsd: '38.5' })
    expect(pickRate(rates, 'SYP')).toBeNull()
    expect(pickRate(rates, 'USD')).toBeNull()
    expect(pickRate(null, 'TL')).toBeNull()
  })
})

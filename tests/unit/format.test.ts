import { describe, expect, it } from 'vitest'
import { formatMoneyMinor, formatUsdCents } from '../../src/lib/format'

describe('formatMoneyMinor', () => {
  it('formats USD cents with two decimals and an explicit code', () => {
    expect(formatUsdCents(5500, 'en')).toBe('55.00 USD')
  })

  it('formats SYP as whole grouped pounds (no decimals)', () => {
    expect(formatMoneyMinor(145000, 'SYP', 'en')).toBe('145,000 SYP')
  })

  it('formats TL minor units with two decimals and grouping', () => {
    expect(formatMoneyMinor(211750, 'TL', 'en')).toBe('2,117.50 TL')
  })

  it('keeps Latin digits with Arabic locale grouping', () => {
    // Builder call: Arabic UI uses `ar-u-nu-latn` so prices stay scannable.
    expect(formatUsdCents(5500, 'ar')).toBe('55.00 USD')
    expect(formatMoneyMinor(145000, 'SYP', 'ar')).toBe('145,000 SYP')
    expect(formatMoneyMinor(211750, 'TL', 'ar')).toBe('2,117.50 TL')
  })

  it('handles zero, small and negative amounts without float drift', () => {
    expect(formatUsdCents(0, 'en')).toBe('0.00 USD')
    expect(formatUsdCents(1, 'en')).toBe('0.01 USD')
    expect(formatMoneyMinor(-5500, 'USD', 'en')).toBe('-55.00 USD')
  })
})

import { describe, expect, it } from 'vitest'
import { mapRefundDto, mapSaleDto } from '../../src/lib/api'
import {
  formatBusinessDate,
  formatItemCount,
  formatMoneyMinor,
  formatUsdCents,
  formatWeightGrams,
} from '../../src/lib/format'

/** Money is wrapped in a Unicode LTR isolate (see format.ts). */
const _money = (s: string) => `\u2066${s}\u2069`

describe('formatWeightGrams', () => {
  it('formats grams as kilograms with up to three decimals and an LTR isolate', () => {
    expect(formatWeightGrams(1250, 'en')).toBe(_money('1.25'))
    expect(formatWeightGrams(1000, 'en')).toBe(_money('1'))
    expect(formatWeightGrams(1, 'en')).toBe(_money('0.001'))
  })

  it('uses the locale decimal separator', () => {
    expect(formatWeightGrams(1250, 'ar')).toBe(_money('1.25'))
  })
})

describe('formatMoneyMinor', () => {
  it('formats USD cents with two decimals and an explicit code', () => {
    expect(formatUsdCents(5500, 'en')).toBe(_money('55.00 USD'))
  })

  it('formats SYP as whole grouped pounds (no decimals)', () => {
    expect(formatMoneyMinor(145000, 'SYP', 'en')).toBe(_money('145,000 SYP'))
  })

  it('formats TL minor units with two decimals and grouping', () => {
    expect(formatMoneyMinor(211750, 'TL', 'en')).toBe(_money('2,117.50 TL'))
  })

  it('keeps Latin digits with Arabic locale grouping', () => {
    // Builder call: Arabic UI uses `ar-u-nu-latn` so prices stay scannable.
    expect(formatUsdCents(5500, 'ar')).toBe(_money('55.00 USD'))
    expect(formatMoneyMinor(145000, 'SYP', 'ar')).toBe(_money('145,000 SYP'))
    expect(formatMoneyMinor(211750, 'TL', 'ar')).toBe(_money('2,117.50 TL'))
  })

  it('handles zero, small and negative amounts without float drift', () => {
    expect(formatUsdCents(0, 'en')).toBe(_money('0.00 USD'))
    expect(formatUsdCents(1, 'en')).toBe(_money('0.01 USD'))
    expect(formatMoneyMinor(-5500, 'USD', 'en')).toBe(_money('-55.00 USD'))
  })

  it('renders non-finite/non-number input as 0 instead of throwing (M8 guard)', () => {
    // Malformed report/DTO payloads used to reach BigInt(NaN) -> RangeError.
    expect(() => formatUsdCents(undefined as unknown as number)).not.toThrow()
    expect(formatUsdCents(undefined as unknown as number)).toBe(_money('0.00 USD'))
    expect(formatUsdCents(Number.NaN)).toBe(_money('0.00 USD'))
    expect(formatUsdCents(Number.POSITIVE_INFINITY)).toBe(_money('0.00 USD'))
    expect(formatMoneyMinor('123' as unknown as number, 'SYP', 'en')).toBe(_money('0 SYP'))
  })
})

describe('Arabic dates and counts', () => {
  it('renders business dates day-first in both languages', () => {
    expect(formatBusinessDate('2026-12-13', 'ar')).toBe('13/12/2026')
    expect(formatBusinessDate('2026-12-13', 'en')).toBe('13/12/2026')
    // Anything that is not an ISO date passes through untouched.
    expect(formatBusinessDate('', 'ar')).toBe('')
    expect(formatBusinessDate('next week', 'ar')).toBe('next week')
  })

  it('uses the four Arabic plural buckets with the accounting noun (بنود)', () => {
    expect(formatItemCount(0, 'ar')).toBe('لا بنود')
    expect(formatItemCount(1, 'ar')).toBe('بند واحد')
    expect(formatItemCount(2, 'ar')).toBe('بندان')
    expect(formatItemCount(3, 'ar')).toBe('3 بنود')
    expect(formatItemCount(10, 'ar')).toBe('10 بنود')
    expect(formatItemCount(11, 'ar')).toBe('11 بنداً')
    expect(formatItemCount(99, 'ar')).toBe('99 بنداً')
    expect(formatItemCount(100, 'ar')).toBe('100 بند')
    expect(formatItemCount(102, 'ar')).toBe('102 بند')
    expect(formatItemCount(103, 'ar')).toBe('103 بنود')
  })

  it('keeps English singular/plural simple', () => {
    expect(formatItemCount(0, 'en')).toBe('0 items')
    expect(formatItemCount(1, 'en')).toBe('1 item')
    expect(formatItemCount(5, 'en')).toBe('5 items')
  })
})

describe('defensive DTO mapping (M8)', () => {
  it('maps a sale missing every optional field to zeros/empties, never throwing', () => {
    const dto = mapSaleDto({})
    expect(dto.id).toBe(0)
    expect(dto.receiptNo).toBe('')
    expect(dto.totalDueMinor).toBe(0)
    expect(dto.tenderedMinor).toBeNull()
    expect(dto.changeMinor).toBeNull()
    expect(dto.rateId).toBeNull()
    expect(dto.warnings).toEqual([])
    expect(dto.lines).toEqual([])
    expect(formatMoneyMinor(dto.totalDueMinor, dto.paymentCurrency, 'en')).toBe(_money('0.00 USD'))
  })

  it('coalesces NaN/Infinity money fields and keeps runtime snapshot keys', () => {
    const dto = mapSaleDto({
      id: 7,
      receiptNo: 'R-7',
      paymentCurrency: 'SYP',
      totalDueMinor: Number.NaN,
      subtotalUsdCents: Number.POSITIVE_INFINITY,
      tenderedMinor: Number.NaN,
      lines: [{ qty: 2, unitPriceUsdCents: Number.NaN, netLineTotalMinor: 500 }],
      warnings: ['BELOW_COST', 42],
      receipt: { businessTime: '19:45', timeZone: 'Asia/Damascus', items: [] },
      businessTime: '19:45',
      timeZone: 'Asia/Damascus',
    })
    expect(dto.totalDueMinor).toBe(0)
    expect(dto.subtotalUsdCents).toBe(0)
    expect(dto.tenderedMinor).toBeNull()
    expect(dto.lines[0]).toMatchObject({ qty: 2, unitPriceUsdCents: 0, netLineTotalMinor: 500 })
    expect(dto.warnings).toEqual(['BELOW_COST'])
    expect((dto as unknown as Record<string, unknown>).businessTime).toBe('19:45')
    expect((dto as unknown as Record<string, unknown>).timeZone).toBe('Asia/Damascus')
    expect((dto as unknown as Record<string, unknown>).receipt).toEqual({
      businessTime: '19:45',
      timeZone: 'Asia/Damascus',
      items: [],
    })
  })

  it('maps a refund missing fields to zeros/null', () => {
    const dto = mapRefundDto({})
    expect(dto.totalDueMinor).toBe(0)
    expect(dto.receiptSnapshot).toBeNull()
    expect(dto.paymentCurrency).toBe('USD')
    expect(dto.shamcashSentConfirmed).toBe(false)
    expect(formatMoneyMinor(dto.totalDueMinor, dto.paymentCurrency, 'en')).toBe(_money('0.00 USD'))
  })
})

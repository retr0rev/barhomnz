import { describe, expect, it } from 'vitest'
import { mapRefundDto, mapSaleDto } from '../../src/lib/api'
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

  it('renders non-finite/non-number input as 0 instead of throwing (M8 guard)', () => {
    // Malformed report/DTO payloads used to reach BigInt(NaN) -> RangeError.
    expect(() => formatUsdCents(undefined as unknown as number)).not.toThrow()
    expect(formatUsdCents(undefined as unknown as number)).toBe('0.00 USD')
    expect(formatUsdCents(Number.NaN)).toBe('0.00 USD')
    expect(formatUsdCents(Number.POSITIVE_INFINITY)).toBe('0.00 USD')
    expect(formatMoneyMinor('123' as unknown as number, 'SYP', 'en')).toBe('0 SYP')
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
    expect(formatMoneyMinor(dto.totalDueMinor, dto.paymentCurrency, 'en')).toBe('0.00 USD')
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
    expect(formatMoneyMinor(dto.totalDueMinor, dto.paymentCurrency, 'en')).toBe('0.00 USD')
  })
})

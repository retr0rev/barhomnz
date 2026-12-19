import { describe, expect, it } from 'vitest'
import type { ShiftDto } from '../../shared/types'
import type { CurrentShiftResponse, ShiftSummaryDto } from '../../src/lib/api'
import { summarizeDrawerCash } from '../../src/lib/drawer'

const openShift: ShiftDto = {
  id: 7,
  businessDate: '2026-12-20',
  status: 'open',
  openedAt: '2026-12-20T08:00:00.000Z',
  closedAt: null,
  openedBy: 'retr0',
  closedBy: null,
  notes: null,
  currencyTotals: [],
}

type Buckets = {
  USD: { cash: number; shamcash: number }
  TL: { cash: number; shamcash: number }
  SYP: { cash: number; shamcash: number }
}

function makeShift(
  buckets: Partial<Record<'USD' | 'TL' | 'SYP', { cash: number; shamcash: number }>> | null,
  open: ShiftDto | null = openShift,
): CurrentShiftResponse {
  if (buckets === null) return { open, summary: null }
  const expectedByCurrency: Buckets = {
    USD: { cash: 0, shamcash: 0 },
    TL: { cash: 0, shamcash: 0 },
    SYP: { cash: 0, shamcash: 0 },
    ...buckets,
  }
  const summary: ShiftSummaryDto = {
    shift: open ?? openShift,
    salesCount: 0,
    salesTotalUsdCents: 0,
    refundsCount: 0,
    refundsTotalUsdCents: 0,
    expensesTotalUsdCents: 0,
    expectedByCurrency,
  }
  return { open, summary }
}

const sypRate = { SYP: { unitsPerUsd: '14500' } }

describe('summarizeDrawerCash', () => {
  it('reports a closed drawer when no shift is open', () => {
    const result = summarizeDrawerCash({ open: null, summary: null }, sypRate)
    expect(result.isOpen).toBe(false)
    expect(result.rows).toEqual([
      { currency: 'USD', expectedCashMinor: 0 },
      { currency: 'SYP', expectedCashMinor: 0 },
    ])
    expect(result.totalUsdCents).toBe(0)
    expect(result.hasMissingRate).toBe(false)
    expect(result.usdCashMinor).toBe(0)
    expect(result.sypCashMinor).toBe(0)
  })

  it('handles a missing/undefined shift response', () => {
    expect(summarizeDrawerCash(null, null).isOpen).toBe(false)
    expect(summarizeDrawerCash(undefined, undefined).totalUsdCents).toBe(0)
  })

  it('ignores stale expected cash when the open shift has no summary', () => {
    const result = summarizeDrawerCash(makeShift(null), sypRate)
    expect(result.isOpen).toBe(true)
    expect(result.usdCashMinor).toBe(0)
    expect(result.sypCashMinor).toBe(0)
    expect(result.totalUsdCents).toBe(0)
    expect(result.hasMissingRate).toBe(false)
  })

  it('sums USD cash with SYP cash converted at the current rate', () => {
    const result = summarizeDrawerCash(
      makeShift({
        USD: { cash: 1250, shamcash: 0 },
        SYP: { cash: 145000, shamcash: 0 },
      }),
      sypRate,
    )
    expect(result.isOpen).toBe(true)
    expect(result.rows).toEqual([
      { currency: 'USD', expectedCashMinor: 1250 },
      { currency: 'SYP', expectedCashMinor: 145000 },
    ])
    expect(result.usdCashMinor).toBe(1250)
    expect(result.sypCashMinor).toBe(145000)
    expect(result.totalUsdCents).toBe(1250 + 1000)
    expect(result.hasMissingRate).toBe(false)
  })

  it('rounds the SYP conversion half-up with the exact rate helpers', () => {
    // 137750 SYP at 14500 → 950 cents ($9.50), plus $1.00 → $10.50.
    const result = summarizeDrawerCash(
      makeShift({
        USD: { cash: 100, shamcash: 0 },
        SYP: { cash: 137750, shamcash: 0 },
      }),
      { SYP: { unitsPerUsd: '14500' } },
    )
    expect(result.totalUsdCents).toBe(1050)
  })

  it('uses only the cash bucket and ignores ShamCash', () => {
    const result = summarizeDrawerCash(
      makeShift({
        USD: { cash: 500, shamcash: 9000 },
        SYP: { cash: 14500, shamcash: 700000 },
      }),
      sypRate,
    )
    expect(result.usdCashMinor).toBe(500)
    expect(result.sypCashMinor).toBe(14500)
    expect(result.rows).toEqual([
      { currency: 'USD', expectedCashMinor: 500 },
      { currency: 'SYP', expectedCashMinor: 14500 },
    ])
    expect(result.totalUsdCents).toBe(500 + 100)
  })

  it('ignores the TL bucket even when only TL has cash', () => {
    const result = summarizeDrawerCash(
      makeShift({
        USD: { cash: 0, shamcash: 0 },
        TL: { cash: 250000, shamcash: 50000 },
        SYP: { cash: 0, shamcash: 0 },
      }),
      sypRate,
    )
    expect(result.rows.map((row) => row.currency)).toEqual(['USD', 'SYP'])
    expect(result.usdCashMinor).toBe(0)
    expect(result.sypCashMinor).toBe(0)
    expect(result.totalUsdCents).toBe(0)
  })

  it('returns a null total and flags the missing rate when SYP cash cannot be converted', () => {
    const shift = makeShift({
      USD: { cash: 2500, shamcash: 0 },
      SYP: { cash: 145000, shamcash: 0 },
    })
    for (const rates of [null, undefined, {}, { SYP: null }, { TL: { unitsPerUsd: '38.5' } }]) {
      const result = summarizeDrawerCash(shift, rates)
      expect(result.isOpen).toBe(true)
      expect(result.hasMissingRate).toBe(true)
      expect(result.totalUsdCents).toBeNull()
      expect(result.usdCashMinor).toBe(2500)
      expect(result.sypCashMinor).toBe(145000)
      expect(result.rows).toEqual([
        { currency: 'USD', expectedCashMinor: 2500 },
        { currency: 'SYP', expectedCashMinor: 145000 },
      ])
    }
  })

  it('flags an invalid SYP rate string as missing', () => {
    const result = summarizeDrawerCash(
      makeShift({ SYP: { cash: 5000, shamcash: 0 } }),
      { SYP: { unitsPerUsd: 'not-a-rate' } },
    )
    expect(result.hasMissingRate).toBe(true)
    expect(result.totalUsdCents).toBeNull()
  })

  it('does not require an SYP rate when SYP cash is zero', () => {
    const result = summarizeDrawerCash(
      makeShift({
        USD: { cash: 3300, shamcash: 0 },
        SYP: { cash: 0, shamcash: 145000 },
      }),
      null,
    )
    expect(result.totalUsdCents).toBe(3300)
    expect(result.hasMissingRate).toBe(false)
  })

  it('treats NaN, Infinity and non-numeric amounts as zero', () => {
    const shift = makeShift({
      USD: { cash: Number.NaN, shamcash: 0 },
      SYP: { cash: Number.POSITIVE_INFINITY, shamcash: 0 },
    })
    const result = summarizeDrawerCash(shift, sypRate)
    expect(result.usdCashMinor).toBe(0)
    expect(result.sypCashMinor).toBe(0)
    expect(result.totalUsdCents).toBe(0)
    expect(result.hasMissingRate).toBe(false)

    const malformed = {
      open: openShift,
      summary: {
        shift: openShift,
        expectedByCurrency: {
          USD: { cash: 'oops', shamcash: 0 },
          SYP: { cash: undefined, shamcash: 0 },
        },
      },
    } as unknown as CurrentShiftResponse
    const malformedResult = summarizeDrawerCash(malformed, sypRate)
    expect(malformedResult.usdCashMinor).toBe(0)
    expect(malformedResult.sypCashMinor).toBe(0)
    expect(malformedResult.totalUsdCents).toBe(0)
  })

  it('supports a negative expected drawer cash total', () => {
    const result = summarizeDrawerCash(
      makeShift({
        USD: { cash: -500, shamcash: 0 },
        SYP: { cash: 0, shamcash: 0 },
      }),
      sypRate,
    )
    expect(result.usdCashMinor).toBe(-500)
    expect(result.totalUsdCents).toBe(-500)
  })

  it('treats a closed shift returned as open as not open', () => {
    const closedShift: ShiftDto = { ...openShift, status: 'closed', closedAt: '2026-12-20T10:00:00.000Z' }
    const result = summarizeDrawerCash(
      makeShift({ USD: { cash: 1000, shamcash: 0 } }, closedShift),
      sypRate,
    )
    expect(result.isOpen).toBe(false)
    expect(result.usdCashMinor).toBe(0)
    expect(result.totalUsdCents).toBe(0)
  })
})

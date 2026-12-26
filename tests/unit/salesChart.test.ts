import { describe, expect, it } from 'vitest'
import {
  salesChartAxisMax,
  salesChartHasActivity,
} from '../../src/components/SalesChart'

describe('SalesChart data guards', () => {
  it('keeps a readable minimum axis span when values are tiny or missing', () => {
    expect(salesChartAxisMax(0)).toBe(100)
    expect(salesChartAxisMax(-25)).toBe(100)
    expect(salesChartAxisMax(Number.NaN)).toBe(100)
    expect(salesChartAxisMax(3)).toBe(100)
  })

  it('preserves larger axis spans', () => {
    expect(salesChartAxisMax(100)).toBe(100)
    expect(salesChartAxisMax(12_345)).toBe(12_345)
  })

  it('does not treat zero-filled days as sales activity', () => {
    const empty = [
      { date: '2026-12-01', revenue: 0, profit: 0, orders: 0 },
      { date: '2026-12-02', revenue: 0, profit: 0, orders: 0 },
    ]
    expect(salesChartHasActivity(empty)).toBe(false)
    expect(
      salesChartHasActivity([
        ...empty,
        { date: '2026-12-03', revenue: 10, profit: 0, orders: 0 },
      ]),
    ).toBe(true)
    expect(
      salesChartHasActivity([
        ...empty,
        { date: '2026-12-03', revenue: 0, profit: -25, orders: 0 },
      ]),
    ).toBe(true)
    expect(
      salesChartHasActivity([
        ...empty,
        { date: '2026-12-03', revenue: 0, profit: 0, orders: 1 },
      ]),
    ).toBe(true)
  })
})

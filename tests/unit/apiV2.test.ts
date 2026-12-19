import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiRequestError,
  fetchRates,
  mapRefundDto,
  mapSaleDto,
  parseSettingsV2,
  salesApi,
} from '../../src/lib/api'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('mapSaleDto (v2 additions)', () => {
  it('synthesizes a legacy payment row and defaults new fields', () => {
    const dto = mapSaleDto({
      id: 5,
      receiptNo: 'BH-1',
      totalDueMinor: 3000,
      netUsdCents: 3000,
      tenderedMinor: 5000,
      changeMinor: 2000,
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      shamcashReceiptNo: null,
    })
    expect(dto.payments).toEqual([
      {
        id: 0,
        saleId: 5,
        method: 'cash',
        amountMinor: 3000,
        tenderedMinor: 5000,
        changeMinor: 2000,
        usdCents: 3000,
        points: 0,
        reference: null,
        shamcashReceiptNo: null,
      },
    ])
    expect(dto.refundState).toBe('completed')
    expect(dto.taxUsdCents).toBe(0)
    expect(dto.pointsEarned).toBe(0)
    expect(dto.pointsRedeemed).toBe(0)
    expect(dto.customerId).toBeNull()
    expect(dto.customerName).toBeNull()
  })

  it('keeps explicit payment rows, v2 fields and refundState', () => {
    const dto = mapSaleDto({
      id: 9,
      receiptNo: 'BH-9',
      status: 'completed',
      refundState: 'partially_refunded',
      paymentMethod: 'cash',
      paymentCurrency: 'TL',
      totalDueMinor: 10000,
      netUsdCents: 260,
      customerId: 4,
      customerName: 'أحمد',
      cashier: 'مدير المتجر',
      note: 'hello',
      taxUsdCents: 52,
      taxPaymentMinor: 2000,
      taxInclusive: false,
      pointsEarned: 2,
      pointsRedeemed: 50,
      pointsPaidUsdCents: 50,
      payments: [
        { id: 1, saleId: 9, method: 'card', amountMinor: 6000, usdCents: 156, points: 0 },
        { id: 2, saleId: 9, method: 'points', amountMinor: 4000, usdCents: 50, points: 50 },
        { id: 3, saleId: 9, method: 'cash', amountMinor: 2000, tenderedMinor: 5000, changeMinor: 3000, usdCents: 52 },
      ],
      lines: [{ id: 1, qty: 2, taxRateBp: 500, taxUsdCents: 52, taxPaymentMinor: 2000 }],
    })
    expect(dto.refundState).toBe('partially_refunded')
    expect(dto.payments).toHaveLength(3)
    expect(dto.payments?.[1]).toMatchObject({ method: 'points', points: 50, amountMinor: 4000 })
    expect(dto.payments?.[2]).toMatchObject({ tenderedMinor: 5000, changeMinor: 3000 })
    expect(dto.customerId).toBe(4)
    expect(dto.customerName).toBe('أحمد')
    expect(dto.taxUsdCents).toBe(52)
    expect(dto.taxPaymentMinor).toBe(2000)
    expect(dto.taxInclusive).toBe(false)
    expect(dto.pointsEarned).toBe(2)
    expect(dto.pointsRedeemed).toBe(50)
    expect(dto.cashier).toBe('مدير المتجر')
    expect(dto.note).toBe('hello')
    expect((dto.lines[0] as unknown as Record<string, unknown>).taxRateBp).toBe(500)
  })

  it('falls back to status when refundState is missing', () => {
    expect(mapSaleDto({ status: 'refunded' }).refundState).toBe('refunded')
    expect(mapSaleDto({ status: 'completed', refundState: 'bogus' }).refundState).toBe('completed')
  })
})

describe('mapRefundDto (v2 additions)', () => {
  it('maps refundMethod/reasonText/tax/points/credit with legacy defaults', () => {
    const legacy = mapRefundDto({ paymentMethod: 'shamcash', items: [{}] })
    expect(legacy.refundMethod).toBe('shamcash')
    expect(legacy.reasonText).toBeNull()
    expect(legacy.taxUsdCents).toBe(0)
    expect(legacy.pointsReversed).toBe(0)
    expect(legacy.creditUsdCents).toBe(0)
    expect(legacy.items[0]).toMatchObject({ taxUsdCents: 0, taxPaymentMinor: 0 })

    const v2 = mapRefundDto({
      paymentMethod: 'cash',
      refundMethod: 'card',
      reasonText: 'changed mind',
      taxUsdCents: 10,
      taxPaymentMinor: 300,
      pointsReversed: 4,
      creditUsdCents: 150,
      items: [{ saleItemId: 1, qty: 1, taxUsdCents: 10, taxPaymentMinor: 300 }],
    })
    expect(v2.refundMethod).toBe('card')
    expect(v2.reasonText).toBe('changed mind')
    expect(v2.taxUsdCents).toBe(10)
    expect(v2.taxPaymentMinor).toBe(300)
    expect(v2.pointsReversed).toBe(4)
    expect(v2.creditUsdCents).toBe(150)
    expect(v2.items[0]).toMatchObject({ taxUsdCents: 10, taxPaymentMinor: 300 })
  })
})

describe('parseSettingsV2', () => {
  it('uses server-seed defaults on an empty map', () => {
    const s = parseSettingsV2({})
    expect(s).toMatchObject({
      shopNameAr: 'برهومنز',
      shopNameEn: 'Barhomnz',
      cashierName: 'مدير المتجر',
      timezone: 'Asia/Damascus',
      returnWindowDays: 14,
      defaultCurrency: 'USD',
      taxRateBp: 0,
      taxInclusive: false,
      lowStockThreshold: 0,
      loyaltyEarnRate: 1,
      loyaltyPointValueUsdCents: 1,
      unitFactors: { dozen: 12, set: 1, pack: 1, carton: 1 },
    })
  })

  it('parses explicit v2 keys defensively', () => {
    const s = parseSettingsV2({
      shop_name_ar: 'متجر برهومنز',
      shop_name_en: 'Barhomnz Store',
      cashier_name: 'سارة',
      tax_number: 'TAX-1',
      tax_rate_bp: '500',
      tax_inclusive: '1',
      low_stock_threshold: '5',
      receipt_footer: 'شكراً',
      // Legacy TL setting is tolerated but ignored: active UI defaults to USD.
      default_currency: 'TL',
      loyalty_earn_rate: '2',
      loyalty_point_value_usd_cents: '5',
      unit_factor_dozen: '12',
      unit_factor_carton: '24',
      tax_rate_bp_bad: 'x',
    })
    expect(s).toMatchObject({
      shopNameAr: 'متجر برهومنز',
      shopNameEn: 'Barhomnz Store',
      cashierName: 'سارة',
      taxNumber: 'TAX-1',
      taxRateBp: 500,
      taxInclusive: true,
      lowStockThreshold: 5,
      receiptFooter: 'شكراً',
      defaultCurrency: 'USD',
      loyaltyEarnRate: 2,
      loyaltyPointValueUsdCents: 5,
      unitFactors: { dozen: 12, set: 1, pack: 1, carton: 24 },
    })
    expect(parseSettingsV2({ default_currency: 'EUR', tax_rate_bp: '99999' })).toMatchObject({
      defaultCurrency: 'USD',
      taxRateBp: 10000,
    })
  })
})

describe('v2 endpoints over mocked fetch', () => {
  it('fetchRates keeps createdAt on the SYP rate, ignores legacy TL and tolerates missing rates', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          date: '2026-12-18',
          rates: {
            TL: {
              id: 3,
              currency: 'TL',
              effectiveDate: '2026-12-18',
              unitsPerUsd: '38.50',
              createdAt: '2026-12-18T08:00:00Z',
            },
            SYP: {
              id: 5,
              currency: 'SYP',
              effectiveDate: '2026-12-18',
              unitsPerUsd: '14500',
              createdAt: '2026-12-18T09:00:00Z',
            },
          },
        }),
      ),
    )
    const res = await fetchRates('2026-12-18')
    expect(res.date).toBe('2026-12-18')
    expect(res.rates.SYP).toMatchObject({ unitsPerUsd: '14500', createdAt: '2026-12-18T09:00:00Z' })
    expect('TL' in res.rates).toBe(false)
  })

  it('salesApi.list sends v2 query params and maps rows', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        { id: 1, receiptNo: 'R-1', refundState: 'refunded', status: 'refunded', payments: [] },
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const rows = await salesApi.list({ customerId: 2, query: 'R-1', status: 'refunded', days: 7, limit: 10 })
    expect(rows[0].refundState).toBe('refunded')
    const calledUrl = String((fetchMock.mock.calls[0] as unknown as [string])[0])
    expect(calledUrl).toContain('customerId=2')
    expect(calledUrl).toContain('query=R-1')
    expect(calledUrl).toContain('status=refunded')
    expect(calledUrl).toContain('days=7')
    expect(calledUrl).toContain('limit=10')
  })

  it('throws ApiRequestError with status/code/details on error envelopes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { code: 'DUPLICATE_SHAMCASH', message: 'dup', details: { earlier: { saleId: 4 } } } },
          409,
        ),
      ),
    )
    await expect(salesApi.get(4)).rejects.toMatchObject({
      name: 'ApiRequestError',
      code: 'DUPLICATE_SHAMCASH',
      status: 409,
      details: { earlier: { saleId: 4 } },
    })
    await expect(salesApi.get(4)).rejects.toBeInstanceOf(ApiRequestError)
  })
})

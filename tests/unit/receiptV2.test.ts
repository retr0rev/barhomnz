import { describe, expect, it } from 'vitest'
import {
  mapRefundDto,
  mapSaleDto,
  type SaleDtoV2,
} from '../../src/lib/api'
import { receiptHtml } from '../../src/lib/receipt'
import {
  refundToReceiptDto,
  saleToReceiptDto,
} from '../../src/lib/receiptFromSale'

function v2SaleMapped(): SaleDtoV2 {
  // Receipt-snapshot extras (tax number / footer) may arrive attached to
  // the sale row at runtime; the mapper preserves them via the raw fields.
  return {
    ...mapSaleDto(v2SaleRaw()),
    taxNumber: 'TAX-99',
    receiptFooter: 'شكراً لثقتكم',
  } as unknown as SaleDtoV2
}

function v2SaleRaw(): Record<string, unknown> {
  return {
    id: 21,
    receiptNo: 'BH-20261218-21',
    shiftId: 3,
    businessDate: '2026-12-18',
    createdAt: '2026-12-18T10:00:00Z',
    status: 'completed',
    subtotalUsdCents: 1000,
    discountUsdCents: 0,
    netUsdCents: 1050,
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    rateId: null,
    rateUnitsPerUsd: null,
    convertedSubtotalMinor: 1050,
    discountPaymentMinor: 0,
    discountCurrency: 'USD',
    totalDueMinor: 1050,
    tenderedMinor: 1050,
    changeMinor: 0,
    shamcashReceiptNo: null,
    duplicateAcknowledged: false,
    taxUsdCents: 50,
    taxPaymentMinor: 50,
    taxInclusive: false,
    customerId: 4,
    customerName: 'أحمد علي',
    cashier: 'سارة',
    note: 'توصيل',
    pointsEarned: 10,
    pointsRedeemed: 0,
    pointsPaidUsdCents: 0,
    refundState: 'completed',
    taxNumber: 'TAX-99',
    receiptFooter: 'شكراً لثقتكم',
    payments: [
      {
        id: 1,
        saleId: 21,
        method: 'card',
        amountMinor: 550,
        tenderedMinor: null,
        changeMinor: null,
        usdCents: 550,
        points: 0,
        reference: 'POS-1',
        shamcashReceiptNo: null,
      },
      {
        id: 2,
        saleId: 21,
        method: 'cash',
        amountMinor: 500,
        tenderedMinor: 1000,
        changeMinor: 500,
        usdCents: 500,
        points: 0,
        reference: null,
        shamcashReceiptNo: null,
      },
    ],
    lines: [
      {
        id: 31,
        productId: 7,
        sku: 'SKU-7',
        nameEn: 'Rice',
        nameAr: 'أرز',
        unit: 'piece',
        unitFactor: 1,
        baseQty: 2,
        qty: 2,
        unitPriceMinor: 525,
        lineTotalMinor: 1050,
        unitPriceUsdCents: 500,
        unitCostUsdCents: 300,
        grossLineTotalUsdCents: 1000,
        allocatedDiscountUsdCents: 0,
        netLineTotalUsdCents: 1000,
        profitUsdCents: 400,
        allocatedDiscountPaymentMinor: 0,
        netLineTotalMinor: 1050,
        taxRateBp: 500,
        taxUsdCents: 50,
        taxPaymentMinor: 50,
      },
    ],
  }
}

describe('saleToReceiptDto (v2)', () => {
  it('maps v2 fields, explicit payments and line tax detail', () => {
    const sale = v2SaleMapped()
    const dto = saleToReceiptDto(sale)
    expect(dto.customerName).toBe('أحمد علي')
    expect(dto.cashier).toBe('سارة')
    expect(dto.note).toBe('توصيل')
    expect(dto.taxUsdCents).toBe(50)
    expect(dto.taxPaymentMinor).toBe(50)
    expect(dto.taxInclusive).toBe(false)
    expect(dto.pointsEarned).toBe(10)
    expect(dto.taxNumber).toBe('TAX-99')
    expect(dto.receiptFooter).toBe('شكراً لثقتكم')
    expect(dto.payments?.map((p) => p.method)).toEqual(['card', 'cash'])
    expect(dto.tenderedMinor).toBe(1000)
    expect(dto.changeMinor).toBe(500)
    expect(dto.items[0]).toMatchObject({
      sku: 'SKU-7',
      qty: 2,
      unit: 'piece',
      lineTotalMinor: 1050,
      unitPriceMinor: 1050 / 2,
      taxRateBp: 500,
      taxPaymentMinor: 50,
    })
  })

  it('leaves a plain legacy sale without an explicit payments array', () => {
    const legacy = mapSaleDto({
      id: 1,
      receiptNo: 'BH-1',
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      totalDueMinor: 3000,
      netUsdCents: 3000,
      tenderedMinor: 5000,
      changeMinor: 2000,
      lines: [
        {
          id: 1,
          productId: 1,
          sku: 'A',
          nameEn: 'Item',
          nameAr: 'صنف',
          unit: 'piece',
          qty: 1,
          lineTotalMinor: 3000,
          netLineTotalMinor: 3000,
        },
      ],
    })
    const dto = saleToReceiptDto(legacy)
    expect(dto.payments).toBeUndefined()
    expect(dto.tenderedMinor).toBe(5000)
    expect(dto.changeMinor).toBe(2000)
    // Legacy receipt item keeps the original six keys only.
    expect(dto.items[0]).toEqual({
      nameEn: 'Item',
      nameAr: 'صنف',
      sku: 'A',
      qty: 1,
      unit: 'piece',
      lineTotalMinor: 3000,
    })
  })
})

describe('receiptHtml (v2 rows)', () => {
  it('renders tax, customer, cashier, points, payments and footer only when present', () => {
    const Dto = saleToReceiptDto(v2SaleMapped()) as unknown as Parameters<typeof receiptHtml>[0]
    const html = receiptHtml(Dto, { lang: 'ar' })
    expect(html).toContain('الضريبة')
    expect(html).toContain('أحمد علي')
    expect(html).toContain('سارة')
    expect(html).toContain('بطاقة')
    expect(html).toContain('نقداً')
    expect(html).toContain('+10')
    expect(html).toContain('توصيل')
    expect(html).toContain('شكراً لثقتكم')
    expect(html).toContain('TAX-99')
    expect(html).not.toContain('TOTAL DUE')
  })

  it('renders explicit-shape v2 HTML in English too', () => {
    const Dto = saleToReceiptDto(v2SaleMapped()) as unknown as Parameters<typeof receiptHtml>[0]
    const html = receiptHtml(Dto, { lang: 'en' })
    expect(html).toContain('Tax')
    expect(html).toContain('Customer: أحمد علي')
    expect(html).toContain('Cashier: سارة')
    expect(html).toContain('Card')
    expect(html).toContain('Points earned')
    expect(html).toContain('شكراً لثقتكم')
  })
})

describe('refundToReceiptDto (v2)', () => {
  it('uses refundMethod for the refund payment row', () => {
    const sale = mapSaleDto(v2SaleRaw())
    const refund = mapRefundDto({
      id: 44,
      saleId: 21,
      shiftId: 3,
      businessDate: '2026-12-18',
      createdAt: '2026-12-18T12:00:00Z',
      paymentMethod: 'cash',
      refundMethod: 'card',
      paymentCurrency: 'USD',
      totalDueMinor: 1050,
      convertedSubtotalMinor: 1050,
      subtotalUsdCents: 1050,
      netUsdCents: 1050,
      externalRef: null,
      reason: null,
      reasonText: 'changed mind',
      note: null,
      shamcashSentConfirmed: false,
      actor: 'سارة',
      clientRequestId: 'ref-1',
      receiptSnapshot: null,
      items: [],
      taxUsdCents: 50,
      taxPaymentMinor: 50,
      pointsReversed: 2,
      creditUsdCents: 0,
    })
    const dto = refundToReceiptDto(refund, sale)
    expect(dto.isRefund).toBe(true)
    expect(dto.refundMethod).toBe('card')
    expect(dto.payments).toEqual([{ method: 'card', amountMinor: 1050 }])
    expect(dto.taxPaymentMinor).toBe(50)
    expect(dto.note).toBe('changed mind')
    const html = receiptHtml(dto as unknown as Parameters<typeof receiptHtml>[0], {
      kind: 'refund',
      lang: 'en',
    })
    expect(html).toContain('REFUND')
    expect(html).toContain('Card')
  })
})

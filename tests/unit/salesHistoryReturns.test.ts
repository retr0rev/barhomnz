// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SaleDto } from '../../shared/types'
import type { RefundDto } from '../../src/lib/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  salesList: vi.fn(),
  returnsList: vi.fn(),
  refundCreate: vi.fn(),
}))

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>()
  return {
    ...actual,
    salesApi: { list: mocks.salesList },
    refundsApi: { list: mocks.returnsList, create: mocks.refundCreate },
  }
})

import { SalesHistory } from '../../src/components/SalesHistory'
import { I18nProvider } from '../../src/i18n'

const sale: SaleDto = {
  id: 5,
  receiptNo: 'BH-20261201-5',
  shiftId: 1,
  businessDate: '2026-12-01',
  createdAt: '2026-12-01T09:00:00Z',
  status: 'completed',
  subtotalUsdCents: 3000,
  discountUsdCents: 0,
  netUsdCents: 3000,
  paymentMethod: 'cash',
  paymentCurrency: 'USD',
  rateId: null,
  rateUnitsPerUsd: null,
  convertedSubtotalMinor: 3000,
  discountPaymentMinor: 0,
  discountCurrency: 'USD',
  totalDueMinor: 3000,
  tenderedMinor: 3000,
  changeMinor: 0,
  shamcashReceiptNo: null,
  duplicateAcknowledged: false,
  lines: [
    {
      id: 1,
      productId: 10,
      sku: 'A-1',
      nameEn: 'Plate',
      nameAr: 'صحن',
      unit: 'piece',
      unitFactor: 1,
      baseQty: 2,
      qty: 2,
      unitPriceMinor: 1000,
      lineTotalMinor: 2000,
      unitPriceUsdCents: 1000,
      unitCostUsdCents: 400,
      grossLineTotalUsdCents: 2000,
      allocatedDiscountUsdCents: 0,
      netLineTotalUsdCents: 2000,
      profitUsdCents: 1200,
      allocatedDiscountPaymentMinor: 0,
      netLineTotalMinor: 2000,
    },
    {
      id: 2,
      productId: 11,
      sku: 'B-1',
      nameEn: 'Cup',
      nameAr: 'كوب',
      unit: 'piece',
      unitFactor: 1,
      baseQty: 1,
      qty: 1,
      unitPriceMinor: 1000,
      lineTotalMinor: 1000,
      unitPriceUsdCents: 1000,
      unitCostUsdCents: 300,
      grossLineTotalUsdCents: 1000,
      allocatedDiscountUsdCents: 0,
      netLineTotalUsdCents: 1000,
      profitUsdCents: 700,
      allocatedDiscountPaymentMinor: 0,
      netLineTotalMinor: 1000,
    },
  ],
}

const priorReturn: RefundDto = {
  id: 9,
  saleId: 5,
  shiftId: 1,
  businessDate: '2026-12-16',
  createdAt: '2026-12-16T10:00:00Z',
  subtotalUsdCents: 2000,
  discountUsdCents: 0,
  netUsdCents: 2000,
  paymentMethod: 'cash',
  paymentCurrency: 'USD',
  rateId: null,
  rateUnitsPerUsd: null,
  convertedSubtotalMinor: 2000,
  discountPaymentMinor: 0,
  totalDueMinor: 2000,
  externalRef: null,
  reason: 'changed_mind',
  note: null,
  shamcashSentConfirmed: false,
  actor: 'owner',
  clientRequestId: 'ret-old',
  receiptSnapshot: null,
  items: [
    {
      saleItemId: 1,
      productId: 10,
      sku: 'A-1',
      nameEn: 'Plate',
      nameAr: 'صحن',
      qty: 2,
      unitPriceUsdCents: 1000,
      unitCostUsdCents: 400,
      refundUsdCents: 2000,
      refundPaymentMinor: 2000,
      costUsdCents: 800,
      restock: true,
      reason: 'changed_mind',
    },
  ],
}

let root: Root | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  if (root !== null) act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  vi.clearAllMocks()
})

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return Array.from(container?.querySelectorAll('button') ?? []).find(
    (button) => button.textContent?.trim() === text,
  )
}

describe('SalesHistory returns', () => {
  it('shows an old sale as partially returned and lets the remaining line be returned', async () => {
    mocks.salesList.mockResolvedValue([sale])
    mocks.returnsList.mockResolvedValue([priorReturn])
    mocks.refundCreate.mockResolvedValue({ ...priorReturn, id: 10, items: [] })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root?.render(
        createElement(I18nProvider, null, createElement(SalesHistory, { open: true, onClose: () => {} })),
      )
    })

    // Returns are loaded independently of the sale-date range.
    expect(mocks.returnsList).toHaveBeenCalledWith()
    expect(container.textContent).toContain('مرتجع جزئياً')

    const returnButton = buttonWithText('إرجاع منتجات')
    expect(returnButton).toBeTruthy()
    await act(async () => {
      returnButton?.click()
    })

    // The exhausted first line is excluded; the second line's confirm is enabled.
    const confirmButton = buttonWithText('تأكيد المرتجع')
    expect(confirmButton).toBeTruthy()
    expect(confirmButton?.disabled).toBe(false)

    await act(async () => {
      confirmButton?.click()
    })

    expect(mocks.refundCreate).toHaveBeenCalledTimes(1)
    const [saleId, payload] = mocks.refundCreate.mock.calls[0] as [
      number,
      { lines?: Array<{ saleItemId?: number; qty: number }> },
    ]
    expect(saleId).toBe(5)
    expect(payload.lines).toEqual([{ saleItemId: 2, qty: 1, restock: true }])
  })
})

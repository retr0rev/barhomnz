// @vitest-environment jsdom
/**
 * Regression coverage: a failed FX conversion must not turn raw SYP minor
 * units into a USD-cent "equivalent" in the discount preview.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { DiscountModal } from '../../src/components/pos/DiscountModal'
import { I18nProvider } from '../../src/i18n'
import type { SaleCalcLineInput } from '../../src/lib/saleCalc'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const lines: SaleCalcLineInput[] = [
  { productId: 1, qty: 1, unit: 'piece', unitFactor: 1, unitPriceMinor: 10000 },
]

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  localStorage.setItem('barhomnz-lang', 'en')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  if (root !== null) act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

function renderDiscount(rate: string | null) {
  root?.render(
    createElement(
      I18nProvider,
      null,
      createElement(DiscountModal, {
        open: true,
        onClose: vi.fn(),
        calcLines: lines,
        currency: 'SYP',
        rate,
        taxRateBp: 0,
        taxInclusive: false,
        grossTotalMinor: 10000,
        discount: { kind: 'percent', percent: 10 },
        onApply: vi.fn(),
      }),
    ),
  )
}

describe('discount preview USD equivalent', () => {
  it('is hidden when the SYP rate is missing and shown when conversion succeeds', async () => {
    await act(async () => renderDiscount(null))
    expect(document.body.textContent).toContain('Total after discount')
    expect(document.body.textContent).not.toContain('Equivalent to')
    expect(document.body.textContent).not.toContain('$10.00')

    await act(async () => renderDiscount('14000'))
    expect(document.body.textContent).toContain('Equivalent to')
    expect(document.body.textContent).toContain('$0.07')
  })
})

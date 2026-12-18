// @vitest-environment jsdom
/**
 * Inventory page (v2) smoke test: renders the movement ledger + alert list
 * from the API and opens the stock-adjust modal from the header action.
 *
 * Replaces the legacy "silent refresh" UI test that was coupled to the
 * pre-2.0 Inventory screen.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ProductSummary, StockMovementDto } from '../../src/lib/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  productsList: vi.fn(),
  kpis: vi.fn(),
  movements: vi.fn(),
}))

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>()
  return {
    ...actual,
    productsApi: {
      ...actual.productsApi,
      list: mocks.productsList,
    },
    inventoryApi: {
      ...actual.inventoryApi,
      kpis: mocks.kpis,
      movements: mocks.movements,
    },
  }
})

import InventoryPage from '../../src/pages/InventoryPage'
import { I18nProvider } from '../../src/i18n'

const product: ProductSummary = {
  id: 7,
  sku: 'A-0007',
  nameEn: 'Kettle',
  nameAr: 'غلاية',
  costUsdCents: 1200,
  salePriceUsdCents: 2000,
  weightGrams: null,
  onHand: 3,
  reorderPoint: 5,
  unit: 'piece',
  categoryId: null,
  binLabel: null,
  active: true,
}

const movement: StockMovementDto = {
  id: 1,
  productId: 7,
  productNameEn: 'Kettle',
  productNameAr: 'غلاية',
  sku: 'A-0007',
  categoryColor: null,
  categoryIcon: null,
  kind: 'opening',
  rawType: 'adjustment',
  qtyChange: 3,
  qtyBefore: 0,
  qtyAfter: 3,
  unitCostUsdCents: 1200,
  referenceType: 'product/7',
  referenceId: null,
  note: 'رصيد افتتاحي',
  reason: 'opening',
  actor: 'Ahmad',
  createdAt: '2026-12-18T09:00:00Z',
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

describe('Inventory page (v2)', () => {
  it('renders alerts + movement ledger and opens the adjust modal', async () => {
    mocks.productsList.mockResolvedValue([product])
    mocks.kpis.mockResolvedValue({
      totalSkus: 1,
      lowStockCount: 1,
      binsInUse: 0,
      totalUnits: 3,
      stockValueUsdCents: 3600,
      outOfStockCount: 0,
      activeProducts: 1,
      retailStockValueUsdCents: 6000,
    })
    mocks.movements.mockResolvedValue([movement])

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root?.render(createElement(I18nProvider, null, createElement(InventoryPage)))
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(mocks.productsList).toHaveBeenCalled()
    expect(mocks.movements).toHaveBeenCalled()
    const text = container.textContent ?? ''
    expect(text).toContain('المخزون')
    expect(text).toContain('غلاية')
    expect(text).toContain('A-0007')
    expect(text).toContain('رصيد افتتاحي')

    // Header primary action opens the adjust-stock modal.
    const adjustButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('تسوية مخزون'),
    )
    expect(adjustButton).toBeTruthy()
    await act(async () => {
      adjustButton?.click()
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
  })
})

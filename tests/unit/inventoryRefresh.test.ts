// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ProductSummary } from '../../src/lib/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  archive: vi.fn(),
  remove: vi.fn(),
  adjust: vi.fn(),
  categoriesList: vi.fn(),
  categoriesCreate: vi.fn(),
  categoriesUpdate: vi.fn(),
  categoriesRemove: vi.fn(),
  kpis: vi.fn(),
}))

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>()
  return {
    ...actual,
    productsApi: {
      list: mocks.list,
      update: mocks.update,
      create: mocks.create,
      archive: mocks.archive,
      remove: mocks.remove,
      adjust: mocks.adjust,
    },
    categoriesApi: {
      list: mocks.categoriesList,
      create: mocks.categoriesCreate,
      update: mocks.categoriesUpdate,
      remove: mocks.categoriesRemove,
    },
    inventoryApi: { kpis: mocks.kpis },
  }
})

import { Inventory } from '../../src/pages/Inventory'
import { I18nProvider } from '../../src/i18n'

const product: ProductSummary = {
  id: 7,
  sku: 'A-0007',
  nameEn: 'Kettle',
  nameAr: 'غلاية',
  costUsdCents: 1200,
  weightGrams: null,
  onHand: 3,
  reorderPoint: 1,
  unit: 'piece',
  categoryId: null,
  binLabel: null,
  active: true,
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

describe('Inventory refresh after edit', () => {
  it('keeps the table rendered while the post-save refresh is in flight', async () => {
    let resolveRefresh: ((rows: ProductSummary[]) => void) | null = null
    mocks.list
      .mockResolvedValueOnce([product])
      .mockImplementationOnce(
        () =>
          new Promise<ProductSummary[]>((resolve) => {
            resolveRefresh = resolve
          }),
      )
    mocks.categoriesList.mockResolvedValue([])
    mocks.kpis.mockResolvedValue({
      totalSkus: 1,
      lowStockCount: 0,
      binsInUse: 0,
      totalUnits: 3,
      stockValueUsdCents: 3600,
    })
    mocks.update.mockResolvedValue(product)

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root?.render(createElement(I18nProvider, null, createElement(Inventory)))
    })
    expect(container.textContent).toContain('غلاية')

    const editButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'تعديل',
    )
    expect(editButton).toBeTruthy()
    await act(async () => {
      editButton?.click()
    })

    const saveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'حفظ',
    )
    expect(saveButton).toBeTruthy()
    await act(async () => {
      saveButton?.click()
    })

    expect(mocks.update).toHaveBeenCalledTimes(1)
    // The refresh is still pending, yet the table must remain visible so the
    // page height does not collapse and clamp the scroll position to the top.
    expect(resolveRefresh).not.toBeNull()
    expect(container.textContent).toContain('غلاية')

    await act(async () => {
      resolveRefresh?.([product])
    })
  })
})

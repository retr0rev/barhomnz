// @vitest-environment jsdom
/**
 * Regression coverage for resuming a held POS ticket with its customer.
 * The old resume path always cleared the selected customer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { CustomerDto, HeldCartDto, ProductSummary } from '../../src/lib/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  listProducts: vi.fn(),
  listHeld: vi.fn(),
  createHeld: vi.fn(),
  removeHeld: vi.fn(),
  listPromotions: vi.fn(),
  listCustomers: vi.fn(),
}))

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>()
  return {
    ...actual,
    productsApi: { ...actual.productsApi, list: mocks.listProducts },
    heldCartsApi: {
      ...actual.heldCartsApi,
      list: mocks.listHeld,
      create: mocks.createHeld,
      remove: mocks.removeHeld,
    },
    promotionsApi: { ...actual.promotionsApi, list: mocks.listPromotions },
    customersApi: { ...actual.customersApi, list: mocks.listCustomers },
  }
})

import PosPage from '../../src/pages/PosPage'
import { I18nProvider } from '../../src/i18n'
import { buildHeldCartRequest } from '../../src/lib/cartV2'
import { useAppStore } from '../../src/store/useAppStore'

const product: ProductSummary = {
  id: 7,
  sku: 'P-7',
  nameEn: 'Coffee',
  nameAr: 'قهوة',
  costUsdCents: 500,
  salePriceUsdCents: 1500,
  onHand: 10,
  reorderPoint: 1,
  unit: 'piece',
  baseUnit: 'piece',
  unitFactors: {},
  categoryId: null,
  binLabel: null,
  active: true,
  taxRateBp: 0,
}

const customer: CustomerDto = {
  id: 42,
  name: 'Restored Customer',
  phone: null,
  email: null,
  address: null,
  notes: null,
  loyaltyPoints: 0,
  creditBalanceUsdCents: 0,
  totalSpentUsdCents: 0,
  visits: 0,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: null,
  creditLimitUsdCents: 50000,
}

function heldCart(customerId: number): HeldCartDto {
  const request = buildHeldCartRequest({
    label: 'Counter order',
    lines: [{ productId: product.id, qty: 2, unit: 'piece', unitPriceMinor: 1500 }],
    customerId,
    discount: null,
    currency: 'USD',
    note: '',
    totalMinor: 3000,
  })
  return {
    id: 9,
    label: request.label,
    customerId: request.customerId ?? null,
    customerName: customerId === customer.id ? customer.name : null,
    payload: request.payload ?? '',
    totalMinor: request.totalMinor,
    currency: request.currency,
    itemCount: request.itemCount,
    createdAt: '2026-12-26T10:00:00Z',
  }
}

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  localStorage.setItem('barhomnz-lang', 'en')
  mocks.listProducts.mockResolvedValue([product])
  mocks.listHeld.mockResolvedValue([heldCart(customer.id)])
  mocks.createHeld.mockResolvedValue(heldCart(customer.id))
  mocks.removeHeld.mockResolvedValue({ deleted: 9 })
  mocks.listPromotions.mockResolvedValue([])
  mocks.listCustomers.mockResolvedValue([customer])
  useAppStore.setState({
    settings: null,
    settingsRaw: null,
    categories: [],
    rates: null,
    sessionUser: {
      username: 'owner',
      role: 'owner',
      permissions: ['*'],
      maxDiscountPercent: 100,
    },
  })
})

afterEach(() => {
  if (root !== null) act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('POS resume held cart', () => {
  it('restores the saved customer before making the resumed ticket active', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(createElement(I18nProvider, null, createElement(PosPage)))
    })
    await act(async () => {
      await Promise.resolve()
    })

    const heldButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Held orders"]',
    )
    expect(heldButton).toBeTruthy()
    await act(async () => {
      heldButton?.click()
    })

    const resumeButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Resume: Counter order"]',
    )
    expect(resumeButton).toBeTruthy()
    await act(async () => {
      resumeButton?.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.listCustomers).toHaveBeenCalled()
    expect(mocks.removeHeld).toHaveBeenCalledWith(9)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(container.textContent).toContain(customer.name)
  })
})

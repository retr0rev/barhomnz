import { describe, expect, it } from 'vitest'
import {
  buildHeldCartRequest,
  heldCartCustomerId,
  parseHeldPayload,
  type HeldPayload,
} from '../../src/lib/cartV2'

const lines: HeldPayload['lines'] = [
  { productId: 7, qty: 2, unit: 'piece', unitPriceMinor: 1500 },
]

describe('held-cart customer persistence', () => {
  it('stores customerId in both the snapshot and the server record', () => {
    const request = buildHeldCartRequest({
      label: '  Table 4  ',
      lines,
      customerId: 42,
      discount: { kind: 'amount', minor: 100 },
      currency: 'USD',
      note: 'call on arrival',
      totalMinor: 2900,
    })

    expect(request).toMatchObject({
      label: 'Table 4',
      customerId: 42,
      totalMinor: 2900,
      itemCount: 1,
      currency: 'USD',
    })
    const saved = JSON.parse(request.payload) as HeldPayload
    expect(saved).toMatchObject({
      v: 1,
      customerId: 42,
      lines,
      discount: { kind: 'amount', minor: 100 },
      currency: 'USD',
      note: 'call on arrival',
    })
    expect(parseHeldPayload(request.payload)?.customerId).toBe(42)
  })

  it('prefers the snapshot customer and falls back to the server DTO for legacy carts', () => {
    const request = buildHeldCartRequest({
      label: 'New cart',
      lines,
      customerId: 42,
      discount: null,
      currency: 'USD',
      note: '',
      totalMinor: 3000,
    })
    const parsed = parseHeldPayload(request.payload)
    expect(heldCartCustomerId(parsed, 99)).toBe(42)

    const legacyPayload = JSON.stringify({
      v: 1,
      lines,
      discount: null,
      currency: 'USD',
      note: '',
    })
    const legacy = parseHeldPayload(legacyPayload)
    expect(legacy?.customerId).toBeNull()
    expect(heldCartCustomerId(legacy, 77)).toBe(77)
    expect(heldCartCustomerId(null, 0)).toBeNull()
  })
})

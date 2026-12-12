import { describe, expect, it } from 'vitest'
import { formatAutoSku, parseAutoSku } from '../../server/api/_lib/sku'

describe('automatic product codes', () => {
  it('formats the sequence as A-0001 and grows past four digits', () => {
    expect(formatAutoSku(1)).toBe('A-0001')
    expect(formatAutoSku(7)).toBe('A-0007')
    expect(formatAutoSku(9999)).toBe('A-9999')
    expect(formatAutoSku(12345)).toBe('A-12345')
  })

  it('parses only the A-<digits> shape', () => {
    expect(parseAutoSku('A-0007')).toBe(7)
    expect(parseAutoSku(' A-12 ')).toBe(12)
    expect(parseAutoSku('A-')).toBeNull()
    expect(parseAutoSku('SKU-001')).toBeNull()
    expect(parseAutoSku('a-0007')).toBeNull()
    expect(parseAutoSku('A-0007X')).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'
import { ar } from '../../src/i18n/ar'
import { en } from '../../src/i18n/en'

type NestedMessages = { [key: string]: string | NestedMessages }

function flattenKeys(tree: NestedMessages, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return typeof value === 'string' ? [path] : flattenKeys(value, path)
  })
}

const enKeys = flattenKeys(en as unknown as NestedMessages)
const arKeys = flattenKeys(ar as unknown as NestedMessages)

describe('i18n catalogs', () => {
  it('EN and AR expose identical key sets', () => {
    expect(new Set(arKeys)).toEqual(new Set(enKeys))
  })

  it('has no duplicate flattened keys', () => {
    expect(enKeys).toHaveLength(new Set(enKeys).size)
    expect(arKeys).toHaveLength(new Set(arKeys).size)
  })

  it('has non-empty strings in both languages', () => {
    for (const tree of [en as unknown as NestedMessages, ar as unknown as NestedMessages]) {
      for (const key of flattenKeys(tree)) {
        const value = key.split('.').reduce<unknown>(
          (node, part) => (node as NestedMessages)[part],
          tree,
        )
        expect(typeof value).toBe('string')
        expect((value as string).trim().length).toBeGreaterThan(0)
      }
    }
  })
})

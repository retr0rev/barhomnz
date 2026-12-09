import { describe, expect, it } from 'vitest'
import { healthPayload } from '../../src/lib/health'

describe('health payload', () => {
  it('reports ok', () => {
    expect(healthPayload()).toEqual({ ok: true })
  })
})

// @vitest-environment jsdom
/**
 * Regression coverage for fail-closed boot and sign-out:
 * - a failed PIN-status request must never unlock the app;
 * - logout must reject when the server did not revoke the session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError, logout } from '../../src/lib/auth'
import { useAppStore } from '../../src/store/useAppStore'

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response
}

beforeEach(() => {
  useAppStore.setState({
    settingsRaw: null,
    settings: null,
    categories: [],
    rates: null,
    bootLoading: true,
    bootError: null,
    pinEnabled: false,
    unlocked: true,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('application boot — PIN status', () => {
  it('blocks the app instead of disabling the lock when PIN status fails', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/auth/pin') {
        return jsonResponse(503, {
          error: { code: 'INTERNAL_ERROR', message: 'PIN status unavailable' },
        })
      }
      if (url === '/api/settings') return jsonResponse(200, {})
      if (url.startsWith('/api/categories')) return jsonResponse(200, [])
      if (url.startsWith('/api/rates')) {
        return jsonResponse(200, { date: '2026-12-26', rates: { SYP: null } })
      }
      throw new Error(`Unexpected boot request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    await useAppStore.getState().boot()

    const state = useAppStore.getState()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/pin',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
    expect(state.bootError).toContain('PIN status unavailable')
    expect(state.bootLoading).toBe(false)
    expect(state.unlocked).toBe(false)
    expect(state.pinEnabled).toBe(false)
    expect(state.settings).toBeNull()
  })
})

describe('logout — server confirmation', () => {
  it('rejects a non-2xx response so the caller keeps the session visible', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(503, { error: { code: 'INTERNAL_ERROR', message: 'Could not revoke session' } }),
      ),
    )

    const error = await logout().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(AuthError)
    expect(error).toMatchObject({ code: 'INTERNAL_ERROR', status: 503 })
  })

  it('rejects a transport failure instead of claiming the cookie was cleared', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))

    await expect(logout()).rejects.toMatchObject({
      name: 'AuthError',
      code: 'NETWORK_ERROR',
      status: 0,
    })
  })

  it('resolves after a successful revocation or an already-invalid session', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response)
      .mockResolvedValueOnce({ ok: false, status: 401 } as Response)
    vi.stubGlobal('fetch', fetchMock)

    await expect(logout()).resolves.toBeUndefined()
    await expect(logout()).resolves.toBeUndefined()
  })
})

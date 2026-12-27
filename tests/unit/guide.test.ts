// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))

import { openUserGuide } from '../../src/lib/guide'

beforeEach(() => {
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__
  vi.restoreAllMocks()
})

describe('bundled user guide', () => {
  it('opens the static bundled PDF in a browser preview', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue({} as Window)

    await expect(openUserGuide()).resolves.toBe(true)
    expect(opened).toHaveBeenCalledWith('/docs/USER-GUIDE-ar.pdf', '_blank', 'noopener,noreferrer')
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('opens the resource through the fixed desktop command', async () => {
    ;(window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {}
    mocks.invoke.mockResolvedValue(true)

    await expect(openUserGuide()).resolves.toBe(true)
    expect(mocks.invoke).toHaveBeenCalledWith('open_user_guide')
  })

  it('reports an opening failure to the caller', async () => {
    ;(window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {}
    mocks.invoke.mockRejectedValue(new Error('missing resource'))

    await expect(openUserGuide()).resolves.toBe(false)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DARK_MEDIA_QUERY,
  DEFAULT_THEME_ID,
  LEGACY_THEME_STORAGE_KEY,
  THEME_IDS,
  THEME_ID_STORAGE_KEY,
  THEME_META,
  THEME_MODES,
  THEME_MODE_STORAGE_KEY,
  applyThemeToDom,
  initThemeFromStorage,
  isThemeId,
  isThemeMode,
  readStoredTheme,
  readStoredThemeId,
  readStoredThemeMode,
  resolveIsDark,
  subscribeSystemTheme,
  type ThemeId,
  type ThemeMode,
} from '../../src/lib/themes'
import { THEME_STORAGE_KEY, useAppStore } from '../../src/store/useAppStore'

type ChangeListener = (event: { matches: boolean }) => void

interface MatchMediaController {
  setMatches: (next: boolean) => void
  emit: (next?: boolean) => void
  listenerCount: () => number
  matchMedia: ReturnType<typeof vi.fn>
}

function installMatchMedia(initialMatches: boolean): MatchMediaController {
  let matches = initialMatches
  const listeners = new Set<ChangeListener>()
  const mql = {
    get matches() {
      return matches
    },
    media: DARK_MEDIA_QUERY,
    addEventListener: (_type: string, listener: ChangeListener) => {
      listeners.add(listener)
    },
    removeEventListener: (_type: string, listener: ChangeListener) => {
      listeners.delete(listener)
    },
    addListener: (listener: ChangeListener) => {
      listeners.add(listener)
    },
    removeListener: (listener: ChangeListener) => {
      listeners.delete(listener)
    },
  }
  const matchMedia = vi.fn((_query: string) => mql)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMedia as unknown as typeof window.matchMedia,
  })
  return {
    setMatches(next) {
      matches = next
    },
    emit(next) {
      if (typeof next === 'boolean') matches = next
      for (const listener of Array.from(listeners)) listener({ matches })
    },
    listenerCount: () => listeners.size,
    matchMedia: matchMedia as unknown as ReturnType<typeof vi.fn>,
  }
}

function removeMatchMedia(): void {
  Reflect.deleteProperty(window, 'matchMedia')
}

const originalMatchMedia =
  typeof window.matchMedia === 'function' ? window.matchMedia : null

function restoreMatchMedia(): void {
  if (originalMatchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    })
  } else {
    removeMatchMedia()
  }
}

function resetEnvironment(): void {
  // Explicit light mode also detaches any live `system` listener.
  useAppStore.getState().setThemeMode('light')
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.classList.remove('dark')
  useAppStore.setState({ themeId: DEFAULT_THEME_ID, themeMode: 'light', theme: 'light' })
}

beforeEach(() => {
  restoreMatchMedia()
  resetEnvironment()
})

afterEach(() => {
  resetEnvironment()
  restoreMatchMedia()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe('theme catalog', () => {
  it('exposes the five curated theme ids with forest-mist as default', () => {
    expect([...THEME_IDS]).toEqual(['forest-mist', 'dune', 'oasis', 'damask', 'slate'])
    expect(DEFAULT_THEME_ID).toBe('forest-mist')
    expect(THEME_IDS).toContain(DEFAULT_THEME_ID)
    expect([...THEME_MODES]).toEqual(['light', 'dark', 'system'])
  })

  it('has complete THEME_META for every theme', () => {
    expect(Object.keys(THEME_META).sort()).toEqual([...THEME_IDS].sort())
    const names = new Set<string>()
    for (const id of THEME_IDS) {
      const meta = THEME_META[id]
      expect(meta.id).toBe(id)
      for (const value of [meta.nameAr, meta.nameEn, meta.descriptionAr, meta.descriptionEn]) {
        expect(typeof value).toBe('string')
        expect(value.trim().length).toBeGreaterThan(0)
      }
      // Valid representative colors for the preview mockup.
      expect(meta.swatches).toHaveLength(6)
      for (const swatch of meta.swatches) {
        expect(swatch).toMatch(/^#[0-9a-f]{6}$/i)
      }
      names.add(meta.nameEn)
    }
    expect(names.size).toBe(THEME_IDS.length)
  })

  it('guards ids and modes at runtime', () => {
    expect(isThemeId('dune')).toBe(true)
    expect(isThemeId('forest-mist')).toBe(true)
    expect(isThemeId('sepia')).toBe(false)
    expect(isThemeId(null)).toBe(false)
    expect(isThemeId(3)).toBe(false)
    expect(isThemeMode('light')).toBe(true)
    expect(isThemeMode('dark')).toBe(true)
    expect(isThemeMode('system')).toBe(true)
    expect(isThemeMode('auto')).toBe(false)
    expect(isThemeMode(undefined)).toBe(false)
  })
})

describe('theme storage readers', () => {
  it('defaults to forest-mist + light when nothing is stored', () => {
    expect(readStoredTheme()).toBe('forest-mist')
    expect(readStoredThemeId()).toBe('forest-mist')
    expect(readStoredThemeMode()).toBe('light')
  })

  it('reads valid stored values', () => {
    window.localStorage.setItem(THEME_ID_STORAGE_KEY, 'oasis')
    window.localStorage.setItem(THEME_MODE_STORAGE_KEY, 'system')
    expect(readStoredTheme()).toBe('oasis')
    expect(readStoredThemeId()).toBe('oasis')
    expect(readStoredThemeMode()).toBe('system')
  })

  it('falls back to forest-mist for invalid ids', () => {
    window.localStorage.setItem(THEME_ID_STORAGE_KEY, 'neon-night')
    expect(readStoredTheme()).toBe('forest-mist')
  })

  it('infers the mode from the legacy key when the new mode key is absent', () => {
    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'dark')
    expect(readStoredThemeMode()).toBe('dark')

    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'light')
    expect(readStoredThemeMode()).toBe('light')

    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'weird')
    expect(readStoredThemeMode()).toBe('light')
  })

  it('prefers the new mode key over the legacy key', () => {
    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'dark')
    window.localStorage.setItem(THEME_MODE_STORAGE_KEY, 'light')
    expect(readStoredThemeMode()).toBe('light')

    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'light')
    window.localStorage.setItem(THEME_MODE_STORAGE_KEY, 'system')
    expect(readStoredThemeMode()).toBe('system')
  })

  it('falls back to the legacy key when the new mode key is invalid', () => {
    window.localStorage.setItem(THEME_MODE_STORAGE_KEY, 'auto')
    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'dark')
    expect(readStoredThemeMode()).toBe('dark')
  })

  it('survives unavailable localStorage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    expect(readStoredTheme()).toBe('forest-mist')
    expect(readStoredThemeMode()).toBe('light')
  })
})

describe('resolveIsDark', () => {
  it('resolves explicit modes regardless of the media query', () => {
    expect(resolveIsDark('light', () => ({ matches: true }))).toBe(false)
    expect(resolveIsDark('dark', () => ({ matches: false }))).toBe(true)
  })

  it('reads prefers-color-scheme for system mode via the supplied matcher', () => {
    const matcher = vi.fn((query: string) => ({ matches: query === DARK_MEDIA_QUERY }))
    expect(resolveIsDark('system', matcher)).toBe(true)
    expect(matcher).toHaveBeenCalledWith(DARK_MEDIA_QUERY)

    expect(resolveIsDark('system', () => ({ matches: false }))).toBe(false)
    expect(resolveIsDark('system', () => null)).toBe(false)
    expect(
      resolveIsDark('system', () => {
        throw new Error('boom')
      }),
    ).toBe(false)
  })

  it('uses window.matchMedia when no matcher is supplied', () => {
    const controller = installMatchMedia(true)
    expect(resolveIsDark('system')).toBe(true)
    controller.setMatches(false)
    expect(resolveIsDark('system')).toBe(false)
    expect(controller.matchMedia).toHaveBeenCalledWith(DARK_MEDIA_QUERY)
  })

  it('resolves to light when matchMedia is unavailable', () => {
    removeMatchMedia()
    expect(resolveIsDark('system')).toBe(false)
  })
})

describe('applyThemeToDom + initThemeFromStorage', () => {
  it('applies a light theme and persists all three keys', () => {
    const isDark = applyThemeToDom('dune', 'light')
    expect(isDark).toBe(false)
    expect(document.documentElement.dataset.theme).toBe('dune')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(THEME_ID_STORAGE_KEY)).toBe('dune')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('light')
  })

  it('applies a dark theme: dark class, dataset and legacy dark key', () => {
    const isDark = applyThemeToDom('oasis', 'dark')
    expect(isDark).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('oasis')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_ID_STORAGE_KEY)).toBe('oasis')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('dark')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')
  })

  it('resolves system mode against prefers-color-scheme and stores the legacy key accordingly', () => {
    const controller = installMatchMedia(true)
    expect(applyThemeToDom('slate', 'system')).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('slate')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('system')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')

    controller.setMatches(false)
    expect(applyThemeToDom('slate', 'system')).toBe(false)
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('system')
  })

  it('normalizes invalid ids and modes passed at runtime', () => {
    const isDark = applyThemeToDom('bogus' as ThemeId, 'auto' as ThemeMode)
    expect(isDark).toBe(false)
    expect(document.documentElement.dataset.theme).toBe('forest-mist')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(THEME_ID_STORAGE_KEY)).toBe('forest-mist')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('light')
  })

  it('initThemeFromStorage reads and applies the persisted theme', () => {
    window.localStorage.setItem(THEME_ID_STORAGE_KEY, 'damask')
    window.localStorage.setItem(THEME_MODE_STORAGE_KEY, 'dark')
    const initial = initThemeFromStorage()
    expect(initial).toEqual({ id: 'damask', mode: 'dark', isDark: true })
    expect(document.documentElement.dataset.theme).toBe('damask')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')
  })

  it('initThemeFromStorage migrates an existing legacy-only install', () => {
    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'dark')
    const initial = initThemeFromStorage()
    expect(initial).toEqual({ id: 'forest-mist', mode: 'dark', isDark: true })
    expect(document.documentElement.dataset.theme).toBe('forest-mist')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_ID_STORAGE_KEY)).toBe('forest-mist')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('dark')
  })
})

describe('subscribeSystemTheme', () => {
  it('notifies on change events and cleans up on unsubscribe', () => {
    const controller = installMatchMedia(false)
    const callback = vi.fn()
    const unsubscribe = subscribeSystemTheme(callback)
    expect(controller.listenerCount()).toBe(1)

    controller.emit(false)
    controller.emit(true)
    expect(callback.mock.calls).toEqual([[false], [true]])

    unsubscribe()
    expect(controller.listenerCount()).toBe(0)
  })

  it('is a safe no-op when matchMedia is unavailable', () => {
    removeMatchMedia()
    const callback = vi.fn()
    const unsubscribe = subscribeSystemTheme(callback)
    expect(() => unsubscribe()).not.toThrow()
    expect(callback).not.toHaveBeenCalled()
  })
})

describe('app store theme state', () => {
  it('keeps the legacy THEME_STORAGE_KEY export', () => {
    expect(THEME_STORAGE_KEY).toBe('barhomnz-theme')
    expect(LEGACY_THEME_STORAGE_KEY).toBe('barhomnz-theme')
  })

  it('setThemeId persists, applies to the DOM and keeps the current mode', () => {
    const store = useAppStore.getState()
    store.setThemeId('damask')
    let state = useAppStore.getState()
    expect(state.themeId).toBe('damask')
    expect(state.themeMode).toBe('light')
    expect(state.theme).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('damask')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(THEME_ID_STORAGE_KEY)).toBe('damask')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('light')

    store.setThemeMode('dark')
    store.setThemeId('oasis')
    state = useAppStore.getState()
    expect(state.themeId).toBe('oasis')
    expect(state.themeMode).toBe('dark')
    expect(state.theme).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('oasis')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_ID_STORAGE_KEY)).toBe('oasis')
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('dark')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')
  })

  it('setThemeMode applies light/dark, persists mode and preserves the theme id', () => {
    const store = useAppStore.getState()
    store.setThemeId('slate')
    store.setThemeMode('dark')
    let state = useAppStore.getState()
    expect(state.theme).toBe('dark')
    expect(state.themeMode).toBe('dark')
    expect(state.themeId).toBe('slate')
    expect(document.documentElement.dataset.theme).toBe('slate')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('dark')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')

    store.setThemeMode('light')
    state = useAppStore.getState()
    expect(state.theme).toBe('light')
    expect(state.themeMode).toBe('light')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('light')
  })

  it('system mode follows live prefers-color-scheme changes without changing the mode', () => {
    const controller = installMatchMedia(true)
    const store = useAppStore.getState()
    store.setThemeId('dune')
    store.setThemeMode('system')

    let state = useAppStore.getState()
    expect(state.themeMode).toBe('system')
    expect(state.theme).toBe('dark')
    expect(state.themeId).toBe('dune')
    expect(document.documentElement.dataset.theme).toBe('dune')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('system')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')
    expect(controller.listenerCount()).toBe(1)

    controller.emit(false)
    state = useAppStore.getState()
    expect(state.themeMode).toBe('system')
    expect(state.theme).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('dune')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('system')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('light')

    controller.emit(true)
    state = useAppStore.getState()
    expect(state.theme).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')

    // Leaving system mode detaches the listener.
    store.setThemeMode('light')
    expect(controller.listenerCount()).toBe(0)
    controller.emit(true)
    expect(useAppStore.getState().theme).toBe('light')
  })

  it('toggleTheme flips the resolved theme, pins an explicit mode and detaches system', () => {
    const controller = installMatchMedia(true)
    const store = useAppStore.getState()
    store.setThemeId('oasis')
    store.setThemeMode('system')
    expect(useAppStore.getState().theme).toBe('dark')

    store.toggleTheme()
    let state = useAppStore.getState()
    expect(state.theme).toBe('light')
    expect(state.themeMode).toBe('light')
    expect(state.themeId).toBe('oasis')
    expect(document.documentElement.dataset.theme).toBe('oasis')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('light')
    expect(controller.listenerCount()).toBe(0)

    // OS changes no longer affect an explicit mode.
    controller.emit(true)
    expect(useAppStore.getState().theme).toBe('light')

    store.toggleTheme()
    state = useAppStore.getState()
    expect(state.theme).toBe('dark')
    expect(state.themeMode).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(window.localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('dark')
    expect(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBe('dark')
  })
})

/**
 * Global app store (Zustand) — Barhomnz 2.0.
 *
 * Holds the booted shop settings (raw + typed v2 view), categories, today's
 * FX rates, theme/sidebar UI state, PIN lock state and the data version
 * counter pages bump after any write so the Topbar badge refreshes.
 */
import { create } from 'zustand'
import {
  categoriesApi,
  fetchRates,
  fetchSettings,
  parseSettingsV2,
  type CategorySummary,
  type FxRateV2,
  type ParsedSettingsV2,
  type SettingsMap,
} from '../lib/api'
import { pinStatus, type SessionUser } from '../lib/auth'
import {
  DEFAULT_THEME_ID,
  LEGACY_THEME_STORAGE_KEY,
  applyThemeToDom,
  isThemeId,
  isThemeMode,
  readStoredTheme,
  readStoredThemeMode,
  resolveIsDark,
  subscribeSystemTheme,
  type ThemeId,
  type ThemeMode,
} from '../lib/themes'

export type { ThemeId, ThemeMode }
export type Theme = 'light' | 'dark'

export interface AppRates {
  date: string
  SYP: FxRateV2 | null
}

interface AppState {
  settingsRaw: SettingsMap | null
  settings: ParsedSettingsV2 | null
  categories: CategorySummary[]
  rates: AppRates | null
  bootLoading: boolean
  bootError: string | null
  /** Resolved light/dark state (derived from `themeId` + `themeMode`). */
  theme: Theme
  themeId: ThemeId
  themeMode: ThemeMode
  sidebarCollapsed: boolean
  pinEnabled: boolean
  unlocked: boolean
  commandOpen: boolean
  /** Low-stock product count shown as the sidebar inventory badge. */
  lowStockCount: number
  dataVersion: number
  /** Signed-in user (role + permissions), kept in memory only. */
  sessionUser: SessionUser | null

  boot: () => Promise<void>
  refreshSettings: () => Promise<void>
  refreshCategories: () => Promise<void>
  refreshRates: (date?: string) => Promise<void>
  toggleTheme: () => void
  setThemeId: (id: ThemeId) => void
  setThemeMode: (mode: ThemeMode) => void
  toggleSidebar: () => void
  setPinEnabled: (enabled: boolean) => void
  lock: () => void
  unlock: () => void
  setCommandOpen: (open: boolean) => void
  setLowStockCount: (count: number) => void
  bumpData: () => void
  setSessionUser: (user: SessionUser | null) => void
}

/** Legacy resolved key — kept exported and still written by the theme helpers. */
export const THEME_STORAGE_KEY = LEGACY_THEME_STORAGE_KEY

const INITIAL_THEME_ID = readStoredTheme()
const INITIAL_THEME_MODE = readStoredThemeMode()

function readInitialTheme(mode: ThemeMode = INITIAL_THEME_MODE): Theme {
  return resolveIsDark(mode) ? 'dark' : 'light'
}

// Apply the persisted theme at module load so `<html data-theme>` + the
// `dark` class + the legacy key are in sync even before App mounts (and when
// `public/boot.js` did not run, e.g. tests).
applyThemeToDom(INITIAL_THEME_ID, INITIAL_THEME_MODE)

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return 'Unexpected error'
}

function readSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem('barhomnz-sidebar') === 'collapsed'
  } catch {
    return false
  }
}

/**
 * Live `prefers-color-scheme` listener, attached only while the mode is
 * `'system'`. It updates the resolved `theme` + DOM/legacy key directly
 * (never `setThemeMode`), so there is no feedback loop.
 */
let detachSystemTheme: (() => void) | null = null

function ensureSystemThemeListener(): void {
  if (detachSystemTheme) return
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  detachSystemTheme = subscribeSystemTheme((isDark) => {
    const state = useAppStore.getState()
    if (state.themeMode !== 'system') return
    applyThemeToDom(state.themeId, 'system', () => ({ matches: isDark }))
    useAppStore.setState({ theme: isDark ? 'dark' : 'light' })
  })
}

function stopSystemThemeListener(): void {
  if (!detachSystemTheme) return
  detachSystemTheme()
  detachSystemTheme = null
}

export const useAppStore = create<AppState>((set, get) => ({
  settingsRaw: null,
  settings: null,
  categories: [],
  rates: null,
  bootLoading: true,
  bootError: null,
  theme: readInitialTheme(),
  themeId: INITIAL_THEME_ID,
  themeMode: INITIAL_THEME_MODE,
  sidebarCollapsed: readSidebarCollapsed(),
  pinEnabled: false,
  unlocked: true,
  commandOpen: false,
  lowStockCount: 0,
  dataVersion: 0,
  sessionUser: null,

  boot: async () => {
    set({ bootLoading: true, bootError: null })
    try {
      const [settingsRaw, categories, ratesResponse, pinEnabled] = await Promise.all([
        fetchSettings(),
        categoriesApi.list(),
        fetchRates(),
        pinStatus(),
      ])
      set({
        settingsRaw,
        settings: parseSettingsV2(settingsRaw),
        categories,
        rates: {
          date: ratesResponse.date,
          SYP: ratesResponse.rates.SYP,
        },
        pinEnabled,
        unlocked: !pinEnabled,
        bootLoading: false,
        bootError: null,
      })
    } catch (err) {
      // An unavailable PIN-status endpoint is not proof that the lock is
      // disabled. Keep the app behind the boot-error screen and fail closed
      // until every boot dependency (including the PIN check) succeeds.
      set({ bootLoading: false, bootError: errorText(err), unlocked: false })
    }
  },

  refreshSettings: async () => {
    try {
      const settingsRaw = await fetchSettings()
      set({ settingsRaw, settings: parseSettingsV2(settingsRaw) })
    } catch {
      /* refresh errors are non-fatal; the caller surfaces its own errors */
    }
  },

  refreshCategories: async () => {
    try {
      set({ categories: await categoriesApi.list() })
    } catch {
      /* noop */
    }
  },

  refreshRates: async (date?: string) => {
    try {
      const response = await fetchRates(date)
      set({
        rates: {
          date: response.date,
          SYP: response.rates.SYP,
        },
      })
    } catch {
      /* noop */
    }
  },

  toggleTheme: () => {
    const next: Theme = get().theme === 'dark' ? 'light' : 'dark'
    // The quick toggle pins an explicit light/dark mode (leaving `system`).
    stopSystemThemeListener()
    applyThemeToDom(get().themeId, next)
    set({ theme: next, themeMode: next })
  },

  setThemeId: (id) => {
    const themeId = isThemeId(id) ? id : DEFAULT_THEME_ID
    const state = get()
    const dark = applyThemeToDom(themeId, state.themeMode)
    set({ themeId, theme: dark ? 'dark' : 'light' })
  },

  setThemeMode: (mode) => {
    const themeMode = isThemeMode(mode) ? mode : 'light'
    const state = get()
    const dark = applyThemeToDom(state.themeId, themeMode)
    if (themeMode === 'system') ensureSystemThemeListener()
    else stopSystemThemeListener()
    set({ themeMode, theme: dark ? 'dark' : 'light' })
  },

  toggleSidebar: () => {
    const next = !get().sidebarCollapsed
    try {
      window.localStorage.setItem('barhomnz-sidebar', next ? 'collapsed' : 'open')
    } catch {
      /* ignore */
    }
    set({ sidebarCollapsed: next })
  },

  setPinEnabled: (pinEnabled) => {
    set(pinEnabled ? { pinEnabled: true } : { pinEnabled: false, unlocked: true })
  },

  lock: () => {
    if (get().pinEnabled) set({ unlocked: false })
  },

  unlock: () => set({ unlocked: true }),

  setCommandOpen: (commandOpen) => set({ commandOpen }),
  setLowStockCount: (lowStockCount) => set({ lowStockCount }),

  bumpData: () => set((state) => ({ dataVersion: state.dataVersion + 1 })),

  setSessionUser: (sessionUser) => set({ sessionUser }),
}))

// If the device boots in `system` mode, follow OS scheme changes live.
if (INITIAL_THEME_MODE === 'system') ensureSystemThemeListener()

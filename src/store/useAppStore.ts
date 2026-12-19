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

export type Theme = 'light' | 'dark'

export interface AppRates {
  date: string
  TL: FxRateV2 | null
  SYP: FxRateV2 | null
}

interface AppState {
  settingsRaw: SettingsMap | null
  settings: ParsedSettingsV2 | null
  categories: CategorySummary[]
  rates: AppRates | null
  bootLoading: boolean
  bootError: string | null
  theme: Theme
  sidebarCollapsed: boolean
  pinEnabled: boolean
  unlocked: boolean
  commandOpen: boolean
  dataVersion: number
  /** Signed-in user (role + permissions), kept in memory only. */
  sessionUser: SessionUser | null

  boot: () => Promise<void>
  refreshSettings: () => Promise<void>
  refreshCategories: () => Promise<void>
  refreshRates: (date?: string) => Promise<void>
  toggleTheme: () => void
  toggleSidebar: () => void
  setPinEnabled: (enabled: boolean) => void
  lock: () => void
  unlock: () => void
  setCommandOpen: (open: boolean) => void
  bumpData: () => void
  setSessionUser: (user: SessionUser | null) => void
}

export const THEME_STORAGE_KEY = 'barhomnz-theme'

function readInitialTheme(): Theme {
  if (typeof document === 'undefined') return 'light'
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (stored === 'dark' || stored === 'light') return stored
  } catch {
    /* storage may be unavailable */
  }
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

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

export const useAppStore = create<AppState>((set, get) => ({
  settingsRaw: null,
  settings: null,
  categories: [],
  rates: null,
  bootLoading: true,
  bootError: null,
  theme: readInitialTheme(),
  sidebarCollapsed: readSidebarCollapsed(),
  pinEnabled: false,
  unlocked: true,
  commandOpen: false,
  dataVersion: 0,
  sessionUser: null,

  boot: async () => {
    set({ bootLoading: true, bootError: null })
    try {
      const [settingsRaw, categories, ratesResponse, pinEnabled] = await Promise.all([
        fetchSettings(),
        categoriesApi.list(),
        fetchRates(),
        pinStatus().catch(() => false),
      ])
      set({
        settingsRaw,
        settings: parseSettingsV2(settingsRaw),
        categories,
        rates: {
          date: ratesResponse.date,
          TL: ratesResponse.rates.TL,
          SYP: ratesResponse.rates.SYP,
        },
        pinEnabled,
        unlocked: !pinEnabled,
        bootLoading: false,
        bootError: null,
      })
    } catch (err) {
      set({ bootLoading: false, bootError: errorText(err) })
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
          TL: response.rates.TL,
          SYP: response.rates.SYP,
        },
      })
    } catch {
      /* noop */
    }
  },

  toggleTheme: () => {
    const next: Theme = get().theme === 'dark' ? 'light' : 'dark'
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark', next === 'dark')
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      /* storage errors are ignored */
    }
    set({ theme: next })
    // Keep the native Tauri window chrome in sync when running desktop.
    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        await getCurrentWindow().setTheme(next)
      } catch {
        /* not running inside Tauri (browser preview / tests) */
      }
    })()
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

  bumpData: () => set((state) => ({ dataVersion: state.dataVersion + 1 })),

  setSessionUser: (sessionUser) => set({ sessionUser }),
}))

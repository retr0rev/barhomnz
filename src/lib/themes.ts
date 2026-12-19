/**
 * Theme catalog and per-device persistence helpers (Barhomnz 4.0).
 *
 * Five curated themes each ship a complete light + dark token palette in
 * `src/index.css` under `<html data-theme="<id>">` + `<html class="dark">`.
 * Preferences live in `localStorage` per device:
 * - `barhomnz-theme-id`   — one of `THEME_IDS` (default `forest-mist`)
 * - `barhomnz-theme-mode` — `'light' | 'dark' | 'system'` (default `'light'`)
 * - `barhomnz-theme`      — legacy resolved `'light' | 'dark'`, still written
 *   for compatibility (and read as the mode fallback on older installs).
 *
 * The helpers are DOM/localStorage guarded so they are safe during SSR and
 * unit tests; `public/boot.js` mirrors this logic before first paint.
 */

export const THEME_IDS = ['forest-mist', 'dune', 'oasis', 'damask', 'slate'] as const
export type ThemeId = (typeof THEME_IDS)[number]

export const THEME_MODES = ['light', 'dark', 'system'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

export const DEFAULT_THEME_ID: ThemeId = 'forest-mist'
export const DEFAULT_THEME_MODE: ThemeMode = 'light'

export const THEME_ID_STORAGE_KEY = 'barhomnz-theme-id'
export const THEME_MODE_STORAGE_KEY = 'barhomnz-theme-mode'
/** Legacy resolved preference — kept in sync for backward compatibility. */
export const LEGACY_THEME_STORAGE_KEY = 'barhomnz-theme'

/** Media query used by `ThemeMode = 'system'`. */
export const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)'

/**
 * Order of the representative light palette hexes in `THEME_META[id].swatches`,
 * used by the Appearance tab preview mockup.
 */
export const THEME_SWATCH_ORDER = ['sidebar', 'surface', 'bg', 'brand', 'accent', 'ink'] as const
export type ThemeSwatchName = (typeof THEME_SWATCH_ORDER)[number]

export interface ThemeMeta {
  id: ThemeId
  nameAr: string
  nameEn: string
  descriptionAr: string
  descriptionEn: string
  /** `[sidebar, surface, bg, brand, accent, ink]` representative hex colors. */
  swatches: [string, string, string, string, string, string]
}

export const THEME_META: Record<ThemeId, ThemeMeta> = {
  'forest-mist': {
    id: 'forest-mist',
    nameAr: 'ضباب الغابة',
    nameEn: 'Forest Mist',
    descriptionAr: 'كحلي هادئ — المظهر الافتراضي',
    descriptionEn: 'Calm navy — the default look',
    swatches: ['#001b2e', '#ffffff', '#eef3f9', '#1d3f58', '#537692', '#001b2e'],
  },
  dune: {
    id: 'dune',
    nameAr: 'الكثبان الرملية',
    nameEn: 'Dune',
    descriptionAr: 'رملي دافئ بلمسات ذهبية',
    descriptionEn: 'Warm sand with golden tones',
    swatches: ['#2e2218', '#fffdf9', '#f7f2e8', '#7a5230', '#b07a45', '#2b2116'],
  },
  oasis: {
    id: 'oasis',
    nameAr: 'الواحة',
    nameEn: 'Oasis',
    descriptionAr: 'أخضر هادئ ومنعش',
    descriptionEn: 'Calm, refreshing greens',
    swatches: ['#0c2a1c', '#ffffff', '#eef5ef', '#1f6b4a', '#4d8b6a', '#0f2418'],
  },
  damask: {
    id: 'damask',
    nameAr: 'الدمقس',
    nameEn: 'Damask',
    descriptionAr: 'خمري فاخر بلمسات وردية',
    descriptionEn: 'Rich burgundy with rose accents',
    swatches: ['#2c1017', '#ffffff', '#f8eff0', '#7a2635', '#a24a58', '#2c1419'],
  },
  slate: {
    id: 'slate',
    nameAr: 'الأردواز',
    nameEn: 'Slate',
    descriptionAr: 'رمادي محايد أنيق',
    descriptionEn: 'Clean neutral slate gray',
    swatches: ['#1b2733', '#ffffff', '#f4f6f8', '#33495e', '#5f7d97', '#1a242f'],
  },
}

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value)
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system'
}

export type MatchMediaLike = (query: string) => { matches: boolean } | null | undefined

function readStorage(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    /* storage may be unavailable (private mode / SSR) */
    return null
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* persistence is best-effort; the theme still applies this session */
  }
}

/** Stored theme id, falling back to `forest-mist` when missing or invalid. */
export function readStoredTheme(): ThemeId {
  const stored = readStorage(THEME_ID_STORAGE_KEY)
  return isThemeId(stored) ? stored : DEFAULT_THEME_ID
}

/** Alias of `readStoredTheme` (explicit id-named variant). */
export function readStoredThemeId(): ThemeId {
  return readStoredTheme()
}

/**
 * Stored mode, falling back to the legacy resolved key (`barhomnz-theme`):
 * `'dark'` → `'dark'`, anything else → `'light'`; default `'light'`.
 */
export function readStoredThemeMode(): ThemeMode {
  const stored = readStorage(THEME_MODE_STORAGE_KEY)
  if (isThemeMode(stored)) return stored
  const legacy = readStorage(LEGACY_THEME_STORAGE_KEY)
  return legacy === 'dark' ? 'dark' : 'light'
}

/**
 * Resolve whether a mode is dark. `'system'` reads
 * `prefers-color-scheme: dark` via the supplied `matchMedia` (or
 * `window.matchMedia` when omitted); unavailable APIs resolve to light.
 */
export function resolveIsDark(mode: ThemeMode, matchMediaFn?: MatchMediaLike | null): boolean {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  try {
    const query =
      typeof matchMediaFn === 'function'
        ? matchMediaFn
        : typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? (media: string) => window.matchMedia(media)
          : null
    if (!query) return false
    const mql = query(DARK_MEDIA_QUERY)
    return Boolean(mql && mql.matches)
  } catch {
    return false
  }
}

function syncNativeWindowTheme(isDark: boolean): void {
  if (typeof window === 'undefined') return
  // Only bridge to Tauri when the desktop runtime is actually present.
  if (!('__TAURI_INTERNALS__' in window)) return
  void (async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      await getCurrentWindow().setTheme(isDark ? 'dark' : 'light')
    } catch {
      /* not running inside Tauri (browser preview / tests) */
    }
  })()
}

/**
 * Apply a theme to the document and persist the preference.
 *
 * Sets `<html data-theme="<id>">`, toggles the `dark` class, writes the two
 * new storage keys plus the legacy resolved `'light' | 'dark'` key, and syncs
 * the native Tauri window chrome when available. Returns the resolved dark
 * state.
 */
export function applyThemeToDom(
  id: ThemeId,
  mode: ThemeMode,
  matchMediaFn?: MatchMediaLike | null,
): boolean {
  const themeId = isThemeId(id) ? id : DEFAULT_THEME_ID
  const themeMode = isThemeMode(mode) ? mode : DEFAULT_THEME_MODE
  const isDark = resolveIsDark(themeMode, matchMediaFn)

  if (typeof document !== 'undefined') {
    const root = document.documentElement
    root.dataset.theme = themeId
    root.classList.toggle('dark', isDark)
  }

  writeStorage(THEME_ID_STORAGE_KEY, themeId)
  writeStorage(THEME_MODE_STORAGE_KEY, themeMode)
  writeStorage(LEGACY_THEME_STORAGE_KEY, isDark ? 'dark' : 'light')
  syncNativeWindowTheme(isDark)
  return isDark
}

export interface InitialTheme {
  id: ThemeId
  mode: ThemeMode
  isDark: boolean
}

/** Read the persisted theme + mode and apply them to the DOM. */
export function initThemeFromStorage(matchMediaFn?: MatchMediaLike | null): InitialTheme {
  const id = readStoredTheme()
  const mode = readStoredThemeMode()
  const isDark = applyThemeToDom(id, mode, matchMediaFn)
  return { id, mode, isDark }
}

/**
 * Subscribe to live `prefers-color-scheme` changes. Returns an unsubscribe
 * function; safe no-op when `matchMedia` is unavailable (SSR / bare jsdom).
 */
export function subscribeSystemTheme(callback: (isDark: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {}
  }
  let mql: MediaQueryList
  try {
    mql = window.matchMedia(DARK_MEDIA_QUERY)
  } catch {
    return () => {}
  }
  const handler = (event?: { matches?: boolean }) => {
    const isDark =
      typeof event?.matches === 'boolean' ? event.matches : Boolean(mql.matches)
    callback(isDark)
  }
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handler)
    return () => {
      try {
        mql.removeEventListener('change', handler)
      } catch {
        /* ignore */
      }
    }
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(handler)
    return () => {
      try {
        mql.removeListener(handler)
      } catch {
        /* ignore */
      }
    }
  }
  return () => {}
}

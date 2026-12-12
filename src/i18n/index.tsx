/**
 * i18n provider and hook.
 *
 * Language is persisted in `localStorage` under `barhomnz-lang`. The
 * `<html lang/dir>` attributes are also set by a pre-paint inline script in
 * `index.html` so the first paint is already mirrored; the effect here keeps
 * them in sync after a runtime toggle and writes the persisted choice.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { ar } from './ar'
import { en, type Lang, type Messages } from './en'

/** localStorage key shared with the pre-paint script in `index.html`. */
export const LANG_STORAGE_KEY = 'barhomnz-lang'

const CATALOGS: Record<Lang, Messages> = { en, ar }

const DIRECTIONS: Record<Lang, 'ltr' | 'rtl'> = { en: 'ltr', ar: 'rtl' }

export interface I18nContextValue {
  lang: Lang
  setLang: (lang: Lang) => void
  toggleLang: () => void
  dir: 'ltr' | 'rtl'
  t: Messages
}

const I18nContext = createContext<I18nContextValue | null>(null)

function readStoredLang(): Lang {
  if (typeof window === 'undefined') return 'ar'
  try {
    return window.localStorage.getItem(LANG_STORAGE_KEY) === 'en' ? 'en' : 'ar'
  } catch {
    // Storage can be unavailable (private mode); Arabic is the shop default.
    return 'ar'
  }
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(readStoredLang)

  useEffect(() => {
    const dir = DIRECTIONS[lang]
    document.documentElement.lang = lang
    document.documentElement.dir = dir
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, lang)
    } catch {
      // Persisting is best-effort; the language still applies this session.
    }
  }, [lang])

  const setLang = useCallback((next: Lang) => setLangState(next), [])
  const toggleLang = useCallback(
    () => setLangState(current => (current === 'en' ? 'ar' : 'en')),
    [],
  )

  const value = useMemo<I18nContextValue>(
    () => ({ lang, setLang, toggleLang, dir: DIRECTIONS[lang], t: CATALOGS[lang] }),
    [lang, setLang, toggleLang],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext)
  if (!value) {
    throw new Error('useI18n must be used inside <I18nProvider>')
  }
  return value
}

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DependencyList,
} from 'react'

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return 'Something went wrong'
}

export interface LoadState<T> {
  data: T | null
  loading: boolean
  error: string | null
  reload: () => Promise<void>
  setData: (data: T) => void
}

/** Small data-loading hook with stale-response protection and a reload function. */
export function useLoad<T>(loader: () => Promise<T>, deps: DependencyList = []): LoadState<T> {
  const [state, setState] = useState<{
    data: T | null
    loading: boolean
    error: string | null
  }>({ data: null, loading: true, error: null })
  const version = useRef(0)

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(async () => {
    const v = ++version.current
    setState((s) => ({ ...s, loading: true, error: null }))
    try {
      const data = await loader()
      if (v === version.current) setState({ data, loading: false, error: null })
    } catch (e) {
      if (v === version.current) {
        setState((s) => ({ ...s, loading: false, error: errorText(e) }))
      }
    }
  }, deps)

  useEffect(() => {
    void reload()
    return () => {
      version.current++
    }
  }, [reload])

  const setData = useCallback((data: T) => {
    setState({ data, loading: false, error: null })
  }, [])

  return { ...state, reload, setData }
}

export function useDebouncedValue<T>(value: T, delay = 250): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(t)
  }, [value, delay])
  return debounced
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Animate an integer from its previous value to `value` over ~600ms with an
 * ease-out curve. Disabled (returns the target immediately) when the user
 * prefers reduced motion.
 */
export function useCountUp(value: number, duration = 600): number {
  const target = Number.isFinite(value) ? value : 0
  const [display, setDisplay] = useState(() => (prefersReducedMotion() ? target : 0))
  const fromRef = useRef(prefersReducedMotion() ? target : 0)
  const frameRef = useRef<number | null>(null)

  useEffect(() => {
    if (prefersReducedMotion() || duration <= 0 || fromRef.current === target) {
      fromRef.current = target
      setDisplay(target)
      return
    }
    const from = fromRef.current
    const start = performance.now()
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - progress, 3)
      const next = Math.round(from + (target - from) * eased)
      setDisplay(next)
      if (progress < 1) {
        frameRef.current = requestAnimationFrame(tick)
      } else {
        fromRef.current = target
        setDisplay(target)
        frameRef.current = null
      }
    }
    frameRef.current = requestAnimationFrame(tick)
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
      fromRef.current = target
    }
  }, [target, duration])

  return display
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(query).matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(query)
    const handler = () => setMatches(mq.matches)
    handler()
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [query])
  return matches
}


/** Close-on-Escape for dialogs/drawers: one document listener while `active`. */
export function useEscapeKey(active: boolean, handler: () => void): void {
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handler()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [active, handler])
}

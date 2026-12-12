/**
 * Exit guard: a desktop POS must not be closed on top of an open shift.
 *
 * The window close button (and Alt+F4) is intercepted here while
 * `/api/shifts/current` reports an open shift. Instead of closing, the app
 * asks what to do: close the shift first, exit anyway, or stay. A browser
 * tab gets the same protection through `beforeunload`.
 *
 * The shift fact is read from the shared `shiftStatus` store, which the
 * top-bar `ShiftBar` publishes to after every load/open/close. Only an
 * explicit `true` blocks a close, so a cold start with an unreachable API
 * (state `null`) never traps the user in the app.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { Button, Icon, useEscapeKey } from './ui'
import {
  getShiftOpen,
  refreshShiftOpen,
  requestCloseShift,
  subscribeShiftOpen,
} from '../lib/shiftStatus'

function isDesktopShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export function ExitGuard() {
  const { t } = useI18n()
  const [shiftOpen, setShiftOpenState] = useState<boolean | null>(() => getShiftOpen())
  const [asking, setAsking] = useState(false)
  const [exiting, setExiting] = useState(false)
  // The close handler is registered once; read the live value from a ref.
  const shiftOpenRef = useRef(shiftOpen)

  useEffect(() => {
    shiftOpenRef.current = shiftOpen
  }, [shiftOpen])

  useEffect(() => subscribeShiftOpen(setShiftOpenState), [])

  // Seed the store on mount and re-sync whenever the window regains focus
  // (the shift may have been opened or closed in another view).
  useEffect(() => {
    void refreshShiftOpen()
    const onFocus = () => void refreshShiftOpen()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Desktop shell: intercept the window close before the OS destroys it.
  useEffect(() => {
    if (!isDesktopShell()) return
    let disposed = false
    let unlisten: (() => void) | undefined

    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        const stop = await getCurrentWindow().onCloseRequested((event) => {
          if (shiftOpenRef.current !== true) return
          event.preventDefault()
          setAsking(true)
        })
        if (disposed) stop()
        else unlisten = stop
      } catch {
        // Not running inside the desktop shell: the browser guard applies.
      }
    })()

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  // Browser fallback (vite dev / web build): native "leave site?" prompt.
  useEffect(() => {
    if (isDesktopShell()) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (shiftOpenRef.current !== true) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const stay = useCallback(() => {
    if (exiting) return
    setAsking(false)
  }, [exiting])

  useEscapeKey(asking, stay)

  /** Route the user to the ShiftBar close-shift dialog instead of exiting. */
  function closeShiftFirst() {
    setAsking(false)
    requestCloseShift()
  }

  /** Confirmed exit: ask the Rust shell to quit so the sidecar dies with it. */
  async function exitAnyway() {
    if (exiting) return
    setExiting(true)
    try {
      if (isDesktopShell()) {
        const { invoke } = await import('@tauri-apps/api/core')
        await invoke('quit_app')
        return
      }
      window.close()
    } catch {
      setExiting(false)
    }
  }

  if (!asking) return null

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="exit-guard-title"
      aria-describedby="exit-guard-body"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) stay()
      }}
    >
      <div className="w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop animate-dialog-in">
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-600/20">
            <Icon name="pos" className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h2 id="exit-guard-title" className="text-base font-semibold text-ink">
              {t.exitGuard.title}
            </h2>
            <p id="exit-guard-body" className="mt-1 text-sm leading-relaxed text-slate-600">
              {t.exitGuard.body}
            </p>
          </div>
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-end">
          <Button variant="ghost" onClick={stay} disabled={exiting}>
            {t.exitGuard.stay}
          </Button>
          <Button
            variant="secondary"
            onClick={() => void exitAnyway()}
            disabled={exiting}
            className="text-rose-600"
          >
            {t.exitGuard.exitAnyway}
          </Button>
          <Button onClick={closeShiftFirst} disabled={exiting} autoFocus>
            {t.exitGuard.closeShift}
          </Button>
        </div>
      </div>
    </div>
  )
}

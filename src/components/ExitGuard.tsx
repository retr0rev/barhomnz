/**
 * Exit guard: closing the desktop window always asks for confirmation.
 *
 * The window close button (and Alt+F4) is intercepted; the app never closes
 * silently. While `/api/shifts/current` reports an open shift the dialog
 * offers closing the shift first, exiting anyway, or staying. When no shift
 * is open a simple "are you sure you want to close the program?" confirmation
 * is shown instead. A browser tab keeps the native `beforeunload` prompt
 * while a shift is open.
 *
 * The shift fact is read from the shared `shiftStatus` store, which the
 * top-bar `ShiftBar` publishes to after every load/open/close.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Power, TriangleAlert } from 'lucide-react'
import { useI18n } from '../i18n'
import { Button, useEscapeKey } from './ui'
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
          // Always intercept the window close button / Alt+F4 and ask first.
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

  const shiftBlocking = shiftOpen === true

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#001b2e]/50 p-4 backdrop-blur-[2px]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="exit-guard-title"
      aria-describedby="exit-guard-body"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) stay()
      }}
    >
      <div className="w-full max-w-md animate-dialog-in space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-lift">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-warning-soft text-warning ring-1 ring-inset ring-warning/20">
            {shiftBlocking ? (
              <TriangleAlert className="size-5" aria-hidden="true" />
            ) : (
              <Power className="size-5" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <h2 id="exit-guard-title" className="font-display text-base font-semibold text-ink">
              {shiftBlocking ? t.exitGuard.title : t.exitGuard.closeTitle}
            </h2>
            <p id="exit-guard-body" className="mt-1 text-sm leading-relaxed text-muted">
              {shiftBlocking ? t.exitGuard.body : t.exitGuard.closeBody}
            </p>
          </div>
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-line pt-3 sm:flex-row sm:items-center sm:justify-end">
          {shiftBlocking ? (
            <>
              <Button variant="ghost" onClick={stay} disabled={exiting}>
                {t.exitGuard.stay}
              </Button>
              <Button
                variant="secondary"
                onClick={() => void exitAnyway()}
                disabled={exiting}
                className="text-danger"
              >
                {t.exitGuard.exitAnyway}
              </Button>
              <Button onClick={closeShiftFirst} disabled={exiting} autoFocus>
                {t.exitGuard.closeShift}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={stay} disabled={exiting} autoFocus>
                {t.exitGuard.cancel}
              </Button>
              <Button
                variant="danger"
                onClick={() => void exitAnyway()}
                disabled={exiting}
              >
                {t.exitGuard.confirmClose}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

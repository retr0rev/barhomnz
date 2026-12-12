/**
 * Update notice: one silent check per launch, then a non-blocking card when
 * GitHub has a newer release.
 *
 * Installing goes through the open-shift guard: a cash session must not be
 * replaced mid-count, so the card asks to close the shift first and wires the
 * same ShiftBar dialog the exit guard uses.
 */
import { useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import { Button, Icon } from './ui'
import { requestCloseShift, useShiftOpen } from '../lib/shiftStatus'
import { checkForUpdates, installUpdate, isDesktopShell, useUpdateState } from '../lib/updates'

export function UpdateNotice() {
  const { t } = useI18n()
  const update = useUpdateState()
  const shiftOpen = useShiftOpen()
  const [hidden, setHidden] = useState(false)
  const [needsShiftClose, setNeedsShiftClose] = useState(false)

  // Silent startup check (offline shop PCs simply get no card).
  useEffect(() => {
    if (!isDesktopShell()) return
    const timer = window.setTimeout(() => void checkForUpdates(), 2500)
    return () => window.clearTimeout(timer)
  }, [])

  const busy = update.phase === 'downloading' || update.phase === 'installing'
  const visible = !hidden && (update.phase === 'available' || busy)
  if (!visible) return null

  const percent = update.progress === null ? null : Math.round(update.progress * 100)

  function handleInstall() {
    if (shiftOpen === true) {
      setNeedsShiftClose(true)
      return
    }
    void installUpdate()
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 start-4 z-40 w-[min(23rem,calc(100vw-2rem))] rounded-xl border border-border bg-card p-4 shadow-xl"
    >
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary/10 text-primary ring-1 ring-primary/20">
          <Icon name="pos" className="h-4 w-4" />
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-ink">
            {t.updates.title}
            {update.version ? <span className="tabular-nums"> {update.version}</span> : null}
          </p>

          {busy ? (
            <div className="mt-2 space-y-1.5">
              <p className="text-xs text-slate-600">
                {update.phase === 'installing' ? t.updates.installing : t.updates.downloading}
                {update.phase === 'downloading' && percent !== null ? ` ${percent}%` : ''}
              </p>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300"
                  style={{ width: `${percent ?? 100}%` }}
                />
              </div>
            </div>
          ) : (
            <>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                {t.updates.readyHint}
              </p>
              {needsShiftClose ? (
                <p className="mt-1.5 text-xs font-medium text-amber-700">
                  {t.updates.shiftOpenBlock}
                </p>
              ) : null}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {needsShiftClose ? (
                  <Button
                    className="px-3 py-1.5 text-xs"
                    onClick={() => {
                      setNeedsShiftClose(false)
                      requestCloseShift()
                    }}
                  >
                    {t.updates.closeShift}
                  </Button>
                ) : (
                  <Button className="px-3 py-1.5 text-xs" onClick={handleInstall}>
                    {t.updates.install}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  className="px-2.5 py-1.5 text-xs"
                  onClick={() => setHidden(true)}
                >
                  {t.updates.later}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

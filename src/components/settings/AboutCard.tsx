/**
 * Settings → Data → About card: brand mark, version, in-app update
 * check/install (shared `updates.ts` state), keyboard shortcuts, and the
 * local-only note.
 */
import { useState } from 'react'
import { BookOpen, Download, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Badge, Button, Card } from '../kit'
import { openUserGuide } from '../../lib/guide'
import { BrandMark } from '../BrandMark'
import { APP_VERSION } from '../../lib/version'
import {
  checkForUpdates,
  installUpdate,
  isDesktopShell,
  useUpdateState,
} from '../../lib/updates'
import { useShiftOpen } from '../../lib/shiftStatus'
import { fill } from '../../i18n/v2/tr'
import type { SettingsStrings } from './shared'

export function AboutCard({ s }: { s: SettingsStrings }) {
  const update = useUpdateState()
  const shiftOpen = useShiftOpen()
  const desktop = isDesktopShell()
  const [guideOpening, setGuideOpening] = useState(false)

  const busy =
    update.phase === 'checking' ||
    update.phase === 'downloading' ||
    update.phase === 'installing'
  const percent = update.progress === null ? null : Math.round(update.progress * 100)

  const status = !desktop
    ? s.data.updateNotDesktop
    : update.phase === 'checking'
      ? s.data.updateChecking
      : update.phase === 'current'
        ? s.data.updateCurrent
        : update.phase === 'available'
          ? fill(s.data.updateAvailable, { version: update.version ?? '' })
          : update.phase === 'error'
            ? s.data.updateError
            : update.phase === 'downloading'
              ? percent !== null
                ? fill(s.data.updateDownloadingPercent, { percent })
                : s.data.updateDownloading
              : update.phase === 'installing'
                ? s.data.updateInstalling
                : s.data.updateIdle

  function handleInstall() {
    if (shiftOpen === true) {
      toast.error(s.data.updateShiftBlock)
      return
    }
    void installUpdate()
  }

  async function handleOpenGuide(): Promise<void> {
    if (guideOpening) return
    setGuideOpening(true)
    const opened = await openUserGuide()
    setGuideOpening(false)
    if (!opened) toast.error(s.data.guideOpenFailed)
  }

  const shortcuts: Array<{ keys: string; label: string }> = [
    { keys: 'F2', label: s.data.shortcutPos },
    { keys: 'F3', label: s.data.shortcutProducts },
    { keys: 'F4', label: s.data.shortcutSales },
    { keys: 'F9', label: s.data.shortcutCheckout },
    { keys: 'Ctrl + K', label: s.data.shortcutCommand },
    { keys: '/', label: s.data.shortcutSearch },
    { keys: 'Esc', label: s.data.shortcutEscape },
    { keys: '?', label: s.data.shortcutHelp },
  ]

  return (
    <Card className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <BrandMark size={44} />
          <div className="min-w-0">
            <p className="font-display text-base font-semibold text-ink">Barhomnz</p>
            <p className="text-xs text-muted">{s.data.aboutTagline}</p>
          </div>
        </div>
        <Badge tone="accent" className="num">
          {fill(s.data.aboutVersion, { version: APP_VERSION })}
        </Badge>
      </div>

      {/* Bundled offline guide */}
      <div className="mt-4 border-t border-line pt-4">
        <h3 className="font-display text-sm font-semibold text-ink">{s.data.guideTitle}</h3>
        <p className="mt-1 text-xs text-muted">{s.data.guideSubtitle}</p>
        <Button
          className="mt-3"
          variant="secondary"
          size="sm"
          loading={guideOpening}
          icon={<BookOpen className="size-4" />}
          onClick={() => void handleOpenGuide()}
        >
          {guideOpening ? s.data.guideOpening : s.data.openGuide}
        </Button>
      </div>

      {/* Updates */}
      <div className="mt-4 border-t border-line pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            size="sm"
            loading={update.phase === 'checking'}
            disabled={busy}
            icon={<RefreshCw className="size-4" />}
            onClick={() => void checkForUpdates()}
          >
            {s.data.checkUpdates}
          </Button>
          {update.phase === 'available' ? (
            <Button size="sm" icon={<Download className="size-4" />} onClick={handleInstall}>
              {s.data.updateInstall}
            </Button>
          ) : null}
          <p role="status" aria-live="polite" className="text-xs text-muted">
            {status}
          </p>
        </div>
        {update.phase === 'available' && shiftOpen === true ? (
          <p className="mt-2 text-xs text-warning">{s.data.updateShiftBlockHint}</p>
        ) : null}
        {update.phase === 'downloading' || update.phase === 'installing' ? (
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-300"
              style={{ width: `${percent ?? 100}%` }}
            />
          </div>
        ) : null}
      </div>

      {/* Keyboard shortcuts */}
      <div className="mt-4 border-t border-line pt-4">
        <h3 className="font-display text-sm font-semibold text-ink">
          {s.data.shortcutsTitle}
        </h3>
        <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {shortcuts.map((row) => (
            <div key={row.keys} className="flex items-center justify-between gap-3">
              <dt className="text-xs text-muted">{row.label}</dt>
              <dd className="shrink-0">
                <kbd
                  dir="ltr"
                  className="inline-block rounded-control border border-line bg-surface-2 px-2 py-1 font-mono text-xs text-muted"
                >
                  {row.keys}
                </kbd>
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <p className="mt-4 border-t border-line pt-4 text-xs text-muted">
        {s.data.localNote}
      </p>
    </Card>
  )
}

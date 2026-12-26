/**
 * Data-safety status strip on the dashboard: is the newest backup recent and
 * verified? Lets the owner take a snapshot right here or jump to the Data tab.
 */
import { CheckCircle2, RefreshCw, Plus, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { fill, tr } from '../i18n/v2/tr'
import dashboardStrings from '../i18n/v2/dashboard'
import { ApiRequestError, backupApi, type BackupStatusDto } from '../lib/api'
import { formatDateTime } from '../lib/format'
import { useLoad } from '../lib/hooks'
import { cn } from '../lib/cn'
import { navigate } from '../lib/router'
import { canAccessRoute } from '../lib/permissions'
import { useAppStore } from '../store/useAppStore'
import { Button } from './kit'

function formatWhen(iso: string, lang: Lang): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return formatDateTime(iso, lang)
}

export function BackupStatusBanner() {
  const { lang } = useI18n()
  const s = tr(dashboardStrings, lang)
  const settingsRaw = useAppStore((state) => state.settingsRaw)
  const sessionUser = useAppStore((state) => state.sessionUser)
  const dataVersion = useAppStore((state) => state.dataVersion)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const { data, loading, reload } = useLoad<BackupStatusDto | null>(async () => {
    try {
      return await backupApi.status()
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'BACKUP_UNAVAILABLE') return null
      throw err
    }
  }, [dataVersion])

  useEffect(() => {
    setNote(null)
  }, [dataVersion])

  if (loading && data === null) return null
  if (data === null) return null

  const canManage = sessionUser ? canAccessRoute(sessionUser, 'settings') : true
  const newest = data?.backups?.[0] ?? null
  const intervalHours = Math.max(1, Number(settingsRaw?.['backup_auto_interval_hours'] ?? 24) || 24)
  const newestMs = newest ? Date.parse(newest.createdAt) : NaN
  const fresh =
    newest !== null &&
    Number.isFinite(newestMs) &&
    Date.now() - newestMs <= intervalHours * 3600 * 1000
  const tone = !fresh ? 'warning' : 'success'

  async function handleCreate() {
    if (busy) return
    setBusy(true)
    setNote(null)
    try {
      await backupApi.create()
      setNote(s.backup.created)
      await reload()
    } catch {
      setNote(s.backup.createFailed)
    } finally {
      setBusy(false)
    }
  }

  const title = !newest
    ? s.backup.missingTitle
    : fresh
      ? s.backup.freshTitle
      : s.backup.staleTitle
  const detail = !newest
    ? s.backup.missingDetail
    : fresh
      ? fill(s.backup.freshDetail, { time: formatWhen(newest.createdAt, lang) })
      : fill(s.backup.staleDetail, { time: formatWhen(newest.createdAt, lang) })

  return (
    <div
      role="status"
      className={cn(
        'mb-4 flex flex-wrap items-center justify-between gap-3 rounded-card border px-4 py-3 text-xs',
        tone === 'success'
          ? 'border-tide/30 bg-tide-soft text-tide-ink'
          : 'border-warning/25 bg-warning-soft text-warning',
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-control',
            tone === 'success' ? 'bg-tide/15 text-tide-strong' : 'bg-warning/15 text-warning',
          )}
          aria-hidden="true"
        >
          {tone === 'success' ? (
            <CheckCircle2 className="size-4" />
          ) : (
            <TriangleAlert className="size-4" />
          )}
        </span>
        <div className="min-w-0">
          <p className="font-semibold">{title}</p>
          <p className="mt-0.5 text-muted">{detail}</p>
          {note ? <p className="mt-0.5 font-medium text-ink">{note}</p> : null}
        </div>
      </div>
      {canManage ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            loading={busy}
            icon={<Plus className="size-4" />}
            onClick={() => void handleCreate()}
          >
            {s.backup.createNow}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className="size-4" />}
            onClick={() => navigate('settings', { section: 'data' })}
          >
            {s.backup.manage}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export default BackupStatusBanner

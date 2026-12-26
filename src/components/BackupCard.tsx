/**
 * Data & backups card (Settings).
 *
 * Backups are local SQLite snapshots written by the sidecar into
 * `<app data>/backups`. This card can take one, save a copy through the
 * native Save dialog, delete one, or restore one.
 *
 * Restore is deliberately heavy-handed: the server snapshots the current
 * database first, swaps the file, and this card signs the user out and
 * reloads, because the restored database may not contain the current
 * session or even the same password hash.
 */
import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import { ApiRequestError, backupApi, type BackupFileDto, type BackupPreviewDto } from '../lib/api'
import { logout } from '../lib/auth'
import { saveUrl } from '../lib/download'
import { Plus } from 'lucide-react'
import { Button } from './kit'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatStamp(iso: string, lang: 'en' | 'ar'): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(lang === 'ar' ? 'ar-SY-u-nu-latn' : undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
}

export function BackupCard() {
  const { t, lang } = useI18n()

  const [dir, setDir] = useState<string | null>(null)
  const [dbSize, setDbSize] = useState(0)
  const [backups, setBackups] = useState<BackupFileDto[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null)
  const [preview, setPreview] = useState<BackupPreviewDto | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const status = await backupApi.status()
      setDir(status.dir)
      setDbSize(status.dbSizeBytes)
      setBackups(status.backups)
      setError(null)
    } catch (err) {
      setError(
        err instanceof ApiRequestError && err.code === 'BACKUP_UNAVAILABLE'
          ? t.backup.unavailable
          : t.backup.errLoad,
      )
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
    // Load once on mount; the list is refreshed after every action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function handleCreate() {
    if (busy) return
    setBusy('create')
    setError(null)
    setNote(null)
    try {
      const file = await backupApi.create()
      setNote(`${t.backup.saved} ${formatBytes(file.sizeBytes)}`)
      await load()
    } catch {
      setError(t.backup.errCreate)
    } finally {
      setBusy(null)
    }
  }

  async function handleCopyPath() {
    if (!dir) return
    try {
      await navigator.clipboard.writeText(dir)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setError(t.backup.errCopy)
    }
  }

  async function handleDownload(file: string) {
    setError(null)
    try {
      const saved = await saveUrl(backupApi.downloadUrl(file), file)
      if (saved) setNote(t.backup.copySaved)
    } catch {
      setError(t.backup.errDownload)
    }
  }

  async function handleDelete(file: string) {
    if (busy) return
    if (!window.confirm(`${t.backup.deleteConfirm}\n\n${file}`)) return
    setBusy(file)
    setError(null)
    setNote(null)
    try {
      await backupApi.remove(file)
      await load()
    } catch {
      setError(t.backup.errDelete)
    } finally {
      setBusy(null)
    }
  }

  async function openRestorePreview(file: string) {
    setRestoreTarget(file)
    setPreview(null)
    setPreviewError(null)
    setPreviewLoading(true)
    try {
      setPreview(await backupApi.preview(file))
    } catch (err) {
      setPreviewError(
        err instanceof ApiRequestError && err.message ? err.message : t.backup.previewFailed,
      )
    } finally {
      setPreviewLoading(false)
    }
  }

  function closeRestorePreview() {
    setRestoreTarget(null)
    setPreview(null)
    setPreviewError(null)
    setPreviewLoading(false)
  }

  async function handleRestore(file: string) {
    setBusy(file)
    setError(null)
    try {
      await backupApi.restore(file)
      // The restored database has its own users/sessions: sign out and let
      // the app boot against it.
      await logout().catch(() => undefined)
      window.location.reload()
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t.backup.errRestore)
      setBusy(null)
      closeRestorePreview()
    }
  }

  return (
    <section className="space-y-4 rounded-card border border-line bg-surface p-4 xl:col-span-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-ink">{t.backup.title}</h2>
          <p className="mt-1 text-xs text-muted">{t.backup.subtitle}</p>
        </div>
        <Button onClick={() => void handleCreate()} disabled={busy !== null || loading}>
          <Plus className="size-4" aria-hidden="true" />
          {busy === 'create' ? t.backup.creating : t.backup.create}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="rounded-card bg-danger-soft px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {note ? (
        <p role="status" className="rounded-card bg-success-soft px-3 py-2 text-sm text-success">
          {note}
        </p>
      ) : null}

      <div className="rounded-control border border-line bg-surface-2/60 px-3 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-muted">{t.backup.location}</p>
            <p
              className="mt-1 block w-full overflow-hidden text-start font-mono text-xs text-muted [overflow-wrap:anywhere]"
              dir="ltr"
            >
              {dir ?? '—'}
            </p>
          </div>
          <Button
            variant="ghost"
            className="h-8 shrink-0 px-2 text-xs"
            onClick={() => void handleCopyPath()}
            disabled={!dir}
          >
            {copied ? t.backup.copied : t.backup.copyPath}
          </Button>
        </div>
        <p className="mt-2 text-xs tabular-nums text-muted">
          {t.backup.dbSize}: {formatBytes(dbSize)}
        </p>
      </div>

      {loading ? (
        <div className="h-16 rounded-card bg-surface-2" />
      ) : backups.length === 0 ? (
        <p className="rounded-card border border-dashed border-line px-4 py-6 text-center text-sm text-muted">
          {t.backup.empty}
        </p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-card border border-line">
          {backups.map((backup) => {
            const restoring = restoreTarget === backup.file
            return (
              <li key={backup.file} className="px-3 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-xs text-ink" dir="ltr">
                      {backup.file}
                    </p>
                    <p className="mt-1 text-xs tabular-nums text-muted">
                      {formatStamp(backup.createdAt, lang)}
                      {', '}
                      {formatBytes(backup.sizeBytes)}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      className="h-8 px-3 text-xs"
                      onClick={() => void handleDownload(backup.file)}
                      disabled={busy !== null}
                    >
                      {t.backup.saveCopy}
                    </Button>
                    <Button
                      variant="ghost"
                      className="h-8 px-3 text-xs"
                      onClick={() => {
                        if (restoring) closeRestorePreview()
                        else void openRestorePreview(backup.file)
                      }}
                      disabled={busy !== null}
                    >
                      {t.backup.restore}
                    </Button>
                    <Button
                      variant="ghost"
                      className="h-8 px-3 text-xs text-danger hover:bg-danger-soft hover:text-danger"
                      onClick={() => void handleDelete(backup.file)}
                      disabled={busy !== null}
                    >
                      {busy === backup.file ? t.backup.working : t.backup.delete}
                    </Button>
                  </div>
                </div>

                {restoring ? (
                  <div className="mt-2 space-y-3 rounded-card border border-danger/25 bg-danger-soft p-3">
                    <div className="rounded-card border border-line bg-surface p-3">
                      <p className="text-xs font-semibold text-ink">{backup.file}</p>
                      {previewLoading ? (
                        <p className="mt-2 text-xs text-muted">{t.backup.previewLoading}</p>
                      ) : previewError ? (
                        <p role="alert" className="mt-2 text-xs text-danger">
                          {previewError}
                        </p>
                      ) : preview ? (
                        <div className="mt-2 space-y-2">
                          <p className="text-xs font-medium text-success">{t.backup.previewIntegrity}</p>
                          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
                            <div className="flex justify-between gap-2">
                              <dt className="text-muted">{t.backup.previewProducts}</dt>
                              <dd className="num font-medium text-ink">{preview.counts.products}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-muted">{t.backup.previewSales}</dt>
                              <dd className="num font-medium text-ink">{preview.counts.sales}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-muted">{t.backup.previewCustomers}</dt>
                              <dd className="num font-medium text-ink">{preview.counts.customers}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-muted">{t.backup.previewUsers}</dt>
                              <dd className="num font-medium text-ink">{preview.counts.users}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-muted">{t.backup.previewShifts}</dt>
                              <dd className="num font-medium text-ink">{preview.counts.shifts}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-muted">{t.backup.previewLatestSale}</dt>
                              <dd className="num font-medium text-ink">
                                {preview.latestSaleAt ? formatStamp(preview.latestSaleAt, lang) : t.backup.previewEmpty}
                              </dd>
                            </div>
                          </dl>
                          <p className="text-[11px] text-muted">{t.backup.previewReadOnly}</p>
                        </div>
                      ) : null}
                    </div>
                    <p className="text-sm font-semibold text-danger">{t.backup.restoreTitle}</p>
                    <p className="text-xs text-danger">{t.backup.restoreWarning}</p>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Button
                        variant="secondary"
                        className="h-8 px-3 text-xs"
                        onClick={closeRestorePreview}
                        disabled={busy !== null}
                      >
                        {t.backup.cancel}
                      </Button>
                      <Button
                        variant="danger"
                        className="h-8 px-3 text-xs"
                        onClick={() => void handleRestore(backup.file)}
                        disabled={busy !== null}
                      >
                        {busy === backup.file ? t.backup.restoring : t.backup.restoreConfirm}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      <p className="text-xs text-muted">{t.backup.note}</p>
    </section>
  )
}

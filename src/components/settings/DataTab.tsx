/**
 * Settings → Data & Backup tab: database info (path, reveal, size, counts),
 * local backups (legacy `BackupCard` wrapped in the v2 card chrome),
 * CSV exports, password-confirmed reset (demo / clear), and the About card.
 */
import { useEffect, useState, type FormEvent } from 'react'
import {
  Archive,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  HardDrive,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Button,
  Card,
  CardHeader,
  Field,
  Input,
  Modal,
  Segmented,
  Select,
  Skeleton,
} from '../kit'
import { BackupCard } from '../BackupCard'
import { AboutCard } from './AboutCard'
import { ToggleRow } from './ToggleRow'
import { useLoad } from '../../lib/hooks'
import {
  ApiRequestError,
  exportCsvUrl,
  fetchSettings,
  saveSettings,
  systemApi,
  type ReportExportType,
  type SystemResetMode,
} from '../../lib/api'
import { isDesktop, revealPath, saveUrl } from '../../lib/download'
import {
  fetchCsvTable,
  saveTablePdf,
  saveTablesPdf,
  saveXlsxTable,
  saveXlsxWorkbook,
} from '../../lib/exporting'
import {
  formatDateTime,
  formatFileSize,
  formatNumber,
  normalizeDigits,
} from '../../lib/format'
import {
  localDateStamp,
  settingsErrorMessage,
  type SettingsStrings,
} from './shared'

const EXPORT_KINDS = [
  'products',
  'sales',
  'customers',
  'inventory',
  'purchases',
  'returns',
  'expenses',
  'stock',
  'low-stock',
  'reorder',
  'dead-stock',
  'inventory-age',
] as const satisfies readonly ReportExportType[]
type ExportKind = (typeof EXPORT_KINDS)[number]
type ExportFormat = 'csv' | 'xlsx' | 'pdf'

type Lang = 'ar' | 'en'

/* ------------------------------------------------------------------ */
/* Database info                                                       */
/* ------------------------------------------------------------------ */

function DbInfoCard({ s, lang }: { s: SettingsStrings; lang: Lang }) {
  const info = useLoad(() => systemApi.dbInfo(), [])
  const [revealing, setRevealing] = useState(false)

  async function handleReveal(path: string) {
    if (!path || revealing) return
    if (!isDesktop()) {
      toast.error(s.data.revealDesktopOnly)
      return
    }
    setRevealing(true)
    try {
      const ok = await revealPath(path)
      if (!ok) toast.error(s.data.revealFailed)
    } finally {
      setRevealing(false)
    }
  }

  const tiles = info.data
    ? [
        { label: s.data.dbSize, value: formatFileSize(info.data.sizeBytes, lang) },
        { label: s.data.dbProducts, value: formatNumber(info.data.productCount, 0, 0, lang) },
        { label: s.data.dbSales, value: formatNumber(info.data.salesCount, 0, 0, lang) },
      ]
    : []

  return (
    <Card className="p-4 sm:p-6">
      <CardHeader
        title={s.data.dbTitle}
        subtitle={s.data.dbSubtitle}
        icon={<Database className="size-4" />}
        action={
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted"
            aria-label={s.data.dbRefreshAria}
            title={s.data.dbRefreshAria}
            loading={info.loading}
            onClick={() => void info.reload()}
          >
            <RefreshCw className="size-4" />
          </Button>
        }
      />

      {info.loading && !info.data ? (
        <div className="mt-4 space-y-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : info.error && !info.data ? (
        <div
          role="alert"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/20 bg-danger-soft px-4 py-3 text-xs text-danger"
        >
          <span>{s.data.dbLoadError}</span>
          <Button size="sm" variant="secondary" onClick={() => void info.reload()}>
            {s.data.dbRetry}
          </Button>
        </div>
      ) : info.data ? (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-card border border-line bg-surface-2 px-4 py-3">
            <HardDrive className="size-4 shrink-0 text-muted" />
            <span className="bidi-ltr min-w-0 flex-1 break-all font-mono text-xs text-muted">
              {info.data.path || '—'}
            </span>
            <Button
              size="sm"
              variant="secondary"
              loading={revealing}
              icon={<FolderOpen className="size-4" />}
              disabled={!info.data.path}
              onClick={() => void handleReveal(info.data?.path ?? '')}
            >
              {s.data.reveal}
            </Button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {tiles.map((tile) => (
              <div
                key={tile.label}
                className="rounded-control border border-line bg-surface-2/60 px-3 py-3"
              >
                <p className="text-xs text-muted">{tile.label}</p>
                <p className="num mt-1 text-sm font-semibold text-ink">{tile.value}</p>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </Card>
  )
}

/* ------------------------------------------------------------------ */
/* Backups (legacy BackupCard in v2 chrome)                            */
/* ------------------------------------------------------------------ */

function BackupSection({ s }: { s: SettingsStrings }) {
  return (
    <Card className="p-4 sm:p-6">
      <CardHeader
        title={s.data.backupTitle}
        subtitle={s.data.backupSubtitle}
        icon={<Archive className="size-4" />}
      />
      {/* BackupCard renders its own section + header; strip that chrome and
          keep its create button aligned with the v2 card header. */}
      <div className="mt-4 [&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0 [&>section]:shadow-none [&>section>div:first-child]:justify-end [&>section>div:first-child>div:first-child]:hidden">
        <BackupCard />
      </div>
    </Card>
  )
}

/* ------------------------------------------------------------------ */
/* Automatic backups (scheduled + optional cloud folder mirror)        */
/* ------------------------------------------------------------------ */

function parseBoundedIntInput(text: string, min: number, max: number): number | null {
  const raw = normalizeDigits(text ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

type AutoBackupErrors = Partial<Record<'intervalHours' | 'keep' | 'extraDir', string>>

function AutoBackupCard({ s, lang }: { s: SettingsStrings; lang: Lang }) {
  const settings = useLoad(() => fetchSettings(), [])
  const [enabled, setEnabled] = useState(false)
  const [onShiftClose, setOnShiftClose] = useState(true)
  const [intervalHours, setIntervalHours] = useState('24')
  const [keep, setKeep] = useState('7')
  const [extraDir, setExtraDir] = useState('')
  const [errors, setErrors] = useState<AutoBackupErrors>({})
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const map = settings.data
    if (!map) return
    setEnabled(map['backup_auto_enabled'] === '1')
    setOnShiftClose((map['backup_on_shift_close'] ?? '1') !== '0')
    setIntervalHours((map['backup_auto_interval_hours'] ?? '').trim() || '24')
    setKeep((map['backup_auto_keep'] ?? '').trim() || '7')
    setExtraDir(map['backup_extra_dir'] ?? '')
    setErrors({})
  }, [settings.data])

  function clearError(field: keyof AutoBackupErrors) {
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const nextErrors: AutoBackupErrors = {}
    const intervalValue = parseBoundedIntInput(intervalHours, 1, 720)
    if (intervalValue === null) nextErrors.intervalHours = s.data.autoErrInterval
    const keepValue = parseBoundedIntInput(keep, 1, 365)
    if (keepValue === null) nextErrors.keep = s.data.autoErrKeep
    const rawDir = extraDir
    const trimmedDir = rawDir.trim()
    if (/[\u0000-\u001F\u007F]/.test(rawDir) || trimmedDir.length > 500) {
      nextErrors.extraDir = s.data.autoErrDir
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (intervalValue === null || keepValue === null) return

    setErrors({})
    setSaving(true)
    try {
      const saved = await saveSettings({
        backup_auto_enabled: enabled ? '1' : '0',
        backup_on_shift_close: onShiftClose ? '1' : '0',
        backup_auto_interval_hours: String(intervalValue),
        backup_auto_keep: String(keepValue),
        backup_extra_dir: trimmedDir,
      })
      settings.setData(saved)
      toast.success(s.data.autoSaved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.data.autoErrGeneric))
    } finally {
      setSaving(false)
    }
  }

  const rawLastAt = (settings.data?.['backup_auto_last_at'] ?? '').trim()
  const lastAtLabel = rawLastAt
    ? Number.isFinite(new Date(rawLastAt).getTime())
      ? formatDateTime(rawLastAt, lang)
      : rawLastAt
    : s.data.autoLastNever

  return (
    <Card className="p-4 sm:p-6">
      <CardHeader
        title={s.data.autoTitle}
        subtitle={s.data.autoSubtitle}
        icon={<RefreshCw className="size-4" />}
      />

      {settings.loading && !settings.data ? (
        <div className="mt-4 space-y-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : settings.error && !settings.data ? (
        <div
          role="alert"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/20 bg-danger-soft px-4 py-3 text-xs text-danger"
        >
          <span>{s.data.autoLoadError}</span>
          <Button size="sm" variant="secondary" onClick={() => void settings.reload()}>
            {s.data.autoRetry}
          </Button>
        </div>
      ) : (
        <form
          onSubmit={(event) => void handleSubmit(event)}
          noValidate
          className="mt-4 space-y-4"
        >
          <ToggleRow
            label={s.data.autoEnabled}
            hint={s.data.autoEnabledHint}
            checked={enabled}
            onChange={setEnabled}
            disabled={saving}
          />
          <ToggleRow
            label={s.data.autoOnShiftClose}
            hint={s.data.autoOnShiftCloseHint}
            checked={onShiftClose}
            onChange={setOnShiftClose}
            disabled={saving}
          />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={s.data.autoInterval}
              hint={s.data.autoIntervalHint}
              htmlFor="auto-backup-interval"
              error={errors.intervalHours}
            >
              <Input
                id="auto-backup-interval"
                inputMode="numeric"
                autoComplete="off"
                className="num"
                dir="ltr"
                value={intervalHours}
                disabled={saving}
                onChange={(event) => {
                  setIntervalHours(event.target.value)
                  clearError('intervalHours')
                }}
                invalid={Boolean(errors.intervalHours)}
              />
            </Field>
            <Field
              label={s.data.autoKeep}
              hint={s.data.autoKeepHint}
              htmlFor="auto-backup-keep"
              error={errors.keep}
            >
              <Input
                id="auto-backup-keep"
                inputMode="numeric"
                autoComplete="off"
                className="num"
                dir="ltr"
                value={keep}
                disabled={saving}
                onChange={(event) => {
                  setKeep(event.target.value)
                  clearError('keep')
                }}
                invalid={Boolean(errors.keep)}
              />
            </Field>
          </div>
          <Field
            label={s.data.autoExtraDir}
            hint={s.data.autoExtraDirHint}
            htmlFor="auto-backup-extra-dir"
            error={errors.extraDir}
          >
            <Input
              id="auto-backup-extra-dir"
              dir="ltr"
              autoComplete="off"
              className="text-start font-mono text-xs"
              placeholder={s.data.autoExtraDirPlaceholder}
              value={extraDir}
              disabled={saving}
              onChange={(event) => {
                setExtraDir(event.target.value)
                clearError('extraDir')
              }}
              invalid={Boolean(errors.extraDir)}
            />
          </Field>
          <p className="text-xs text-muted">
            {s.data.autoLastRun}{' '}
            <span className="num font-medium text-ink">{lastAtLabel}</span>
          </p>
          <div className="flex justify-end border-t border-line pt-4">
            <Button type="submit" loading={saving}>
              {s.data.autoSave}
            </Button>
          </div>
        </form>
      )}
    </Card>
  )
}

/* ------------------------------------------------------------------ */
/* CSV export                                                          */
/* ------------------------------------------------------------------ */

function CsvExportCard({ s }: { s: SettingsStrings }) {
  const { lang } = useI18n()
  const rtl = lang === 'ar'
  const stamp = localDateStamp()
  const [kind, setKind] = useState<ExportKind>('products')
  const [format, setFormat] = useState<ExportFormat>('csv')
  const [busy, setBusy] = useState<string | null>(null)

  const kindLabel = (k: ExportKind): string => s.data.exportKinds[k]

  async function handleExportKind(target: ExportKind, fmt: ExportFormat) {
    if (busy) return
    setBusy('kind')
    const label = kindLabel(target)
    const base = `barhomnz-${target}-${stamp}`
    try {
      let saved = false
      if (fmt === 'csv') {
        saved = await saveUrl(exportCsvUrl(target), `${base}.csv`)
      } else {
        const table = await fetchCsvTable(exportCsvUrl(target))
        if (fmt === 'xlsx') {
          saved = await saveXlsxTable(`${base}.xlsx`, {
            sheetName: label,
            headers: table.headers,
            rows: table.rows,
            rtl,
          })
        } else {
          saved = await saveTablePdf(`${base}.pdf`, table, {
            title: label,
            rtl,
            maxRows: 600,
            moreNote: s.data.exportMoreNote,
          })
        }
      }
      if (saved) toast.success(fill(s.data.exported, { label }))
    } catch {
      toast.error(s.data.csvError)
    } finally {
      setBusy(null)
    }
  }

  async function handleExportAll(fmt: 'xlsx' | 'pdf') {
    if (busy) return
    setBusy(`all-${fmt}`)
    const base = `barhomnz-all-data-${stamp}`
    try {
      const tables = await Promise.all(
        EXPORT_KINDS.map(async (k) => ({
          kind: k,
          label: kindLabel(k),
          table: await fetchCsvTable(exportCsvUrl(k)),
        })),
      )
      let saved = false
      if (fmt === 'xlsx') {
        saved = await saveXlsxWorkbook(
          `${base}.xlsx`,
          tables.map((entry) => ({
            name: entry.label,
            headers: entry.table.headers,
            rows: entry.table.rows,
            rtl,
          })),
        )
      } else {
        saved = await saveTablesPdf(
          `${base}.pdf`,
          tables.map((entry) => ({
            title: entry.label,
            headers: entry.table.headers,
            rows: entry.table.rows,
          })),
          {
            title: s.data.exportAllTitle,
            subtitle: s.data.exportAllSubtitle,
            rtl,
            maxRows: 250,
            moreNote: s.data.exportMoreNote,
          },
        )
      }
      if (saved) toast.success(s.data.exportAllDone)
    } catch {
      toast.error(s.data.csvError)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card className="p-4 sm:p-6">
      <CardHeader
        title={s.data.csvTitle}
        subtitle={s.data.csvSubtitle}
        icon={<FileSpreadsheet className="size-4" />}
      />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          icon={<FileSpreadsheet className="size-4" />}
          loading={busy === 'all-xlsx'}
          disabled={busy !== null}
          onClick={() => void handleExportAll('xlsx')}
        >
          {s.data.exportAllExcel}
        </Button>
        <Button
          variant="secondary"
          icon={<FileText className="size-4" />}
          loading={busy === 'all-pdf'}
          disabled={busy !== null}
          onClick={() => void handleExportAll('pdf')}
        >
          {s.data.exportAllPdf}
        </Button>
      </div>
      <p className="mt-2 text-xs text-muted">{s.data.exportAllNote}</p>

      <div className="mt-5 border-t border-line pt-4">
        <p className="text-xs font-medium text-ink">{s.data.exportSingleTitle}</p>
        <div className="mt-2 flex flex-wrap items-end gap-3">
          <div className="w-full sm:w-56">
            <label className="mb-2 block text-xs font-medium text-ink" htmlFor="export-kind">
              {s.data.exportKindLabel}
            </label>
            <Select
              id="export-kind"
              value={kind}
              onChange={(event) => setKind(event.target.value as ExportKind)}
              disabled={busy !== null}
            >
              {EXPORT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {kindLabel(k)}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <p className="mb-2 text-xs font-medium text-ink">{s.data.exportFormatLabel}</p>
            <Segmented
              size="sm"
              value={format}
              onChange={(value) => setFormat(value as ExportFormat)}
              options={[
                { value: 'csv', label: s.data.exportFormatCsv },
                { value: 'xlsx', label: s.data.exportFormatXlsx },
                { value: 'pdf', label: s.data.exportFormatPdf },
              ]}
            />
          </div>
          <Button
            variant="secondary"
            icon={<Download className="size-4" />}
            loading={busy === 'kind'}
            disabled={busy !== null}
            onClick={() => void handleExportKind(kind, format)}
          >
            {s.data.exportButton}
          </Button>
        </div>
      </div>
      <p className="mt-3 text-xs text-muted">{s.data.csvNote}</p>
    </Card>
  )
}

/* ------------------------------------------------------------------ */
/* Reset data (danger)                                                 */
/* ------------------------------------------------------------------ */

function ResetDataCard({
  s,
  boot,
  bumpData,
  refreshCategories,
}: {
  s: SettingsStrings
  boot: () => Promise<void>
  bumpData: () => void
  refreshCategories: () => Promise<void>
}) {
  const [mode, setMode] = useState<SystemResetMode | null>(null)
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  function openModal(next: SystemResetMode) {
    setMode(next)
    setPassword('')
    setError(null)
  }

  function closeModal() {
    if (submitting) return
    setMode(null)
    setPassword('')
    setError(null)
  }

  async function handleConfirm(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (!mode || submitting) return
    if (!password.trim()) {
      setError(s.data.resetPasswordRequired)
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = await systemApi.reset(mode, password)
      toast.success(mode === 'demo' ? s.data.resetDemoDone : s.data.resetClearDone, {
        description: result.backupFile
          ? fill(s.data.resetBackupSaved, { file: result.backupFile })
          : undefined,
      })
      setMode(null)
      setPassword('')
      await boot()
      await refreshCategories()
      bumpData()
    } catch (err) {
      const message =
        err instanceof ApiRequestError
          ? err.code === 'INVALID_CREDENTIALS'
            ? s.data.errInvalidPassword
            : err.code === 'BACKUP_FAILED'
              ? s.data.errBackupFailed
              : s.data.errReset
          : s.data.errReset
      setError(message)
      toast.error(message)
    } finally {
      setSubmitting(false)
    }
  }

  const dialogTitle =
    mode === 'demo' ? s.data.resetDemoTitle : s.data.resetClearTitle

  return (
    <>
      <Card className="border-danger/25 p-4 sm:p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-control bg-danger-soft text-danger">
              <TriangleAlert className="size-4" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-ink">
                {s.data.resetTitle}
              </h3>
              <p className="mt-1 text-xs text-muted">{s.data.resetSubtitle}</p>
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => openModal('demo')}>
            {s.data.resetDemo}
          </Button>
          <Button variant="danger" onClick={() => openModal('clear')}>
            {s.data.resetClear}
          </Button>
        </div>
        <p className="mt-3 text-xs text-muted">{s.data.resetCardNote}</p>
      </Card>

      <Modal
        open={mode !== null}
        onClose={closeModal}
        title={dialogTitle}
        description={s.data.resetModalDesc}
        size="sm"
        dismissible={!submitting}
        icon={<TriangleAlert className="size-4" />}
        closeLabel={s.common.cancel}
        footer={
          <>
            <Button variant="secondary" onClick={closeModal} disabled={submitting}>
              {s.common.cancel}
            </Button>
            <Button
              type="submit"
              form="reset-data-form"
              variant="danger"
              loading={submitting}
            >
              {s.data.resetConfirm}
            </Button>
          </>
        }
      >
        <form
          id="reset-data-form"
          onSubmit={(event) => void handleConfirm(event)}
          noValidate
          className="space-y-3 text-sm text-ink"
        >
          <p>{mode === 'demo' ? s.data.resetDemoBody : s.data.resetClearBody}</p>
          <p className="font-medium text-danger">{s.data.resetIrreversible}</p>
          <p className="rounded-control border border-line bg-surface-2 px-3 py-2 text-xs text-muted">
            {s.data.resetBackupNotice}
          </p>
          <Field
            label={s.data.resetPasswordLabel}
            required
            htmlFor="reset-password"
            error={error}
          >
            <Input
              id="reset-password"
              type="password"
              dir="ltr"
              autoComplete="current-password"
              value={password}
              disabled={submitting}
              onChange={(event) => {
                setPassword(event.target.value)
                if (error) setError(null)
              }}
              invalid={Boolean(error)}
              data-autofocus
            />
          </Field>
        </form>
      </Modal>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Tab                                                                 */
/* ------------------------------------------------------------------ */

export function DataTab({
  boot,
  bumpData,
  refreshCategories,
  canReset,
}: {
  boot: () => Promise<void>
  bumpData: () => void
  refreshCategories: () => Promise<void>
  /** Only the owner (`data_reset`) may reset data; managers keep backups/exports. */
  canReset: boolean
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  return (
    <div className="space-y-4">
      <DbInfoCard s={s} lang={lang} />
      <BackupSection s={s} />
      <AutoBackupCard s={s} lang={lang} />
      <CsvExportCard s={s} />
      {canReset ? (
        <ResetDataCard
          s={s}
          boot={boot}
          bumpData={bumpData}
          refreshCategories={refreshCategories}
        />
      ) : null}
      <AboutCard s={s} />
    </div>
  )
}

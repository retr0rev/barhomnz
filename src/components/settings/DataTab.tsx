/**
 * Settings → Data & Backup tab: database info (path, reveal, size, counts),
 * local backups (legacy `BackupCard` wrapped in the v2 card chrome),
 * CSV exports, password-confirmed reset (demo / clear), and the About card.
 */
import { useState, type FormEvent } from 'react'
import {
  Archive,
  Database,
  FileSpreadsheet,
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
  Skeleton,
} from '../kit'
import { BackupCard } from '../BackupCard'
import { AboutCard } from './AboutCard'
import { useLoad } from '../../lib/hooks'
import {
  ApiRequestError,
  exportCsvUrl,
  systemApi,
  type SystemResetMode,
} from '../../lib/api'
import { isDesktop, revealPath, saveUrl } from '../../lib/download'
import { formatFileSize, formatNumber } from '../../lib/format'
import {
  localDateStamp,
  type SettingsStrings,
} from './shared'

const CSV_KINDS = ['products', 'sales', 'inventory', 'purchases'] as const
type CsvKind = (typeof CSV_KINDS)[number]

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
    <Card className="p-5 sm:p-6">
      <CardHeader
        title={s.data.dbTitle}
        subtitle={s.data.dbSubtitle}
        icon={<Database className="size-5" />}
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
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-3 text-[12.5px] text-danger"
        >
          <span>{s.data.dbLoadError}</span>
          <Button size="sm" variant="secondary" onClick={() => void info.reload()}>
            {s.data.dbRetry}
          </Button>
        </div>
      ) : info.data ? (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface-2 px-4 py-3">
            <HardDrive className="size-4 shrink-0 text-muted" />
            <span className="bidi-ltr min-w-0 flex-1 break-all font-mono text-[11px] text-muted">
              {info.data.path || '—'}
            </span>
            <Button
              size="sm"
              variant="secondary"
              loading={revealing}
              icon={<FolderOpen className="size-3.5" />}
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
                className="rounded-xl border border-line bg-surface-2/60 px-3 py-2.5"
              >
                <p className="text-[10.5px] text-muted">{tile.label}</p>
                <p className="num mt-0.5 text-[14px] font-semibold text-ink">{tile.value}</p>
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
    <Card className="p-5 sm:p-6">
      <CardHeader
        title={s.data.backupTitle}
        subtitle={s.data.backupSubtitle}
        icon={<Archive className="size-5" />}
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
/* CSV export                                                          */
/* ------------------------------------------------------------------ */

function CsvExportCard({ s }: { s: SettingsStrings }) {
  const [exportingKind, setExportingKind] = useState<CsvKind | null>(null)

  async function handleExport(kind: CsvKind) {
    if (exportingKind) return
    setExportingKind(kind)
    const label = s.data.csvKinds[kind]
    try {
      const saved = await saveUrl(
        exportCsvUrl(kind),
        `barhomnz-${kind}-${localDateStamp()}.csv`,
      )
      if (saved) toast.success(fill(s.data.csvExported, { label }))
    } catch {
      toast.error(s.data.csvError)
    } finally {
      setExportingKind(null)
    }
  }

  return (
    <Card className="p-5 sm:p-6">
      <CardHeader
        title={s.data.csvTitle}
        subtitle={s.data.csvSubtitle}
        icon={<FileSpreadsheet className="size-5" />}
      />
      <div className="mt-4 flex flex-wrap gap-2">
        {CSV_KINDS.map((kind) => (
          <Button
            key={kind}
            variant="secondary"
            size="sm"
            icon={<FileSpreadsheet className="size-3.5" />}
            loading={exportingKind === kind}
            disabled={exportingKind !== null}
            onClick={() => void handleExport(kind)}
          >
            {fill(s.data.csvButton, { label: s.data.csvKinds[kind] })}
          </Button>
        ))}
      </div>
      <p className="mt-3 text-[11.5px] leading-6 text-muted">{s.data.csvNote}</p>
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
      <Card className="border-danger/25 p-5 sm:p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-danger-soft text-danger">
              <TriangleAlert className="size-5" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-[16px] font-semibold leading-6 text-ink">
                {s.data.resetTitle}
              </h3>
              <p className="mt-0.5 text-[12.5px] leading-5 text-muted">{s.data.resetSubtitle}</p>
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
        <p className="mt-3 text-[11.5px] leading-6 text-muted">{s.data.resetCardNote}</p>
      </Card>

      <Modal
        open={mode !== null}
        onClose={closeModal}
        title={dialogTitle}
        description={s.data.resetModalDesc}
        size="sm"
        dismissible={!submitting}
        icon={<TriangleAlert className="size-5" />}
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
          className="space-y-3 text-[13px] leading-6 text-ink"
        >
          <p>{mode === 'demo' ? s.data.resetDemoBody : s.data.resetClearBody}</p>
          <p className="font-medium text-danger">{s.data.resetIrreversible}</p>
          <p className="rounded-xl border border-line bg-surface-2 px-3 py-2 text-[12px] leading-5 text-muted">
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

/**
 * Settings → Audit log tab: filterable read-only view over `GET /api/audit`
 * with a details modal (before/after/metadata JSON) and CSV export.
 */
import { useState, type FormEvent } from 'react'
import { Download, FileSpreadsheet, FileText, Filter, RefreshCw, ScrollText, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Skeleton,
} from '../kit'
import { auditApi, type AuditListParams, type AuditRowDto } from '../../lib/api'
import { useLoad } from '../../lib/hooks'
import { formatDateTime } from '../../lib/format'
import { saveUrl } from '../../lib/download'
import { fetchCsvTable, saveTablePdf, saveXlsxTable } from '../../lib/exporting'
import { localDateStamp, roleLabel, type SettingsStrings } from './shared'

const AUDIT_ACTIONS = [
  'user.create',
  'user.update',
  'sale.create',
  'sale.refund',
  'promotion.create',
  'promotion.update',
  'promotion.delete',
  'purchase.return',
  'cash_movement.create',
  'stocktake.create',
  'stocktake.complete',
  'stocktake.cancel',
  'product.image.update',
  'product.image.delete',
] as const

const LIMITS = [100, 200, 500, 1000] as const

function entityText(row: AuditRowDto): string {
  const type = row.entityType?.trim() ?? ''
  const id = row.entityId?.trim() ?? ''
  if (!type && !id) return '—'
  if (type && id) return `${type} #${id}`
  return type || id
}

function JsonBlock({
  label,
  value,
  noneLabel,
}: {
  label: string
  value: Record<string, unknown> | null
  noneLabel: string
}) {
  return (
    <div>
      <h4 className="mb-2 text-xs font-semibold text-ink">{label}</h4>
      {value ? (
        <pre
          dir="ltr"
          className="thin-scroll max-h-64 overflow-auto rounded-control border border-line bg-surface-2 p-3 text-start font-mono text-xs text-ink"
        >
          {JSON.stringify(value, null, 2)}
        </pre>
      ) : (
        <p className="rounded-control border border-line bg-surface-2/60 px-3 py-2 text-xs text-muted">
          {noneLabel}
        </p>
      )}
    </div>
  )
}

export function AuditTab() {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)
  const actions = s.audit.actions as Record<string, string>

  const [q, setQ] = useState('')
  const [username, setUsername] = useState('')
  const [action, setAction] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [limit, setLimit] = useState(200)
  const [applied, setApplied] = useState<AuditListParams>({ limit: 200 })
  const [selected, setSelected] = useState<AuditRowDto | null>(null)
  const [exporting, setExporting] = useState<'csv' | 'xlsx' | 'pdf' | null>(null)

  const list = useLoad(() => auditApi.list(applied), [applied])
  const rows = list.data

  function actionLabel(code: string): string | null {
    return Object.prototype.hasOwnProperty.call(actions, code) ? actions[code] : null
  }

  function handleApply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const next: AuditListParams = { limit }
    const qTrim = q.trim()
    if (qTrim) next.q = qTrim
    const userTrim = username.trim()
    if (userTrim) next.username = userTrim
    if (action) next.action = action
    if (from) next.from = from
    if (to) next.to = to
    setApplied(next)
  }

  function handleReset() {
    setQ('')
    setUsername('')
    setAction('')
    setFrom('')
    setTo('')
    setLimit(200)
    setApplied({ limit: 200 })
  }

  async function handleExport(format: 'csv' | 'xlsx' | 'pdf') {
    if (exporting) return
    setExporting(format)
    const url = auditApi.exportCsvUrl(applied)
    const base = `barhomnz-audit-${localDateStamp()}`
    try {
      let saved = false
      if (format === 'csv') {
        saved = await saveUrl(url, `${base}.csv`)
      } else {
        const table = await fetchCsvTable(url)
        if (format === 'xlsx') {
          saved = await saveXlsxTable(`${base}.xlsx`, {
            sheetName: s.tabs.audit,
            headers: table.headers,
            rows: table.rows,
            rtl: lang === 'ar',
          })
        } else {
          saved = await saveTablePdf(`${base}.pdf`, table, {
            title: s.tabs.audit,
            rtl: lang === 'ar',
            maxRows: 600,
            moreNote: s.data.exportMoreNote,
          })
        }
      }
      if (saved) toast.success(s.audit.exportSaved)
    } catch {
      toast.error(s.audit.exportError)
    } finally {
      setExporting(null)
    }
  }

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-6">
        <CardHeader
          title={s.audit.title}
          subtitle={s.audit.subtitle}
          icon={<ScrollText className="size-4" />}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                icon={<Download className="size-4" />}
                loading={exporting === 'csv'}
                disabled={exporting !== null}
                onClick={() => void handleExport('csv')}
              >
                {s.audit.exportCsv}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<FileSpreadsheet className="size-4" />}
                loading={exporting === 'xlsx'}
                disabled={exporting !== null}
                onClick={() => void handleExport('xlsx')}
              >
                {s.audit.exportXlsx}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<FileText className="size-4" />}
                loading={exporting === 'pdf'}
                disabled={exporting !== null}
                onClick={() => void handleExport('pdf')}
              >
                {s.audit.exportPdf}
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted"
                aria-label={s.audit.refreshAria}
                title={s.audit.refreshAria}
                loading={list.loading}
                onClick={() => void list.reload()}
              >
                <RefreshCw className="size-4" />
              </Button>
            </div>
          }
        />
        <form onSubmit={handleApply} noValidate className="mt-4 space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Field label={s.audit.qLabel} htmlFor="audit-q">
              <Input
                id="audit-q"
                leading={<Search className="size-4" />}
                autoComplete="off"
                value={q}
                onChange={(event) => setQ(event.target.value)}
                placeholder={s.audit.qPlaceholder}
              />
            </Field>
            <Field label={s.audit.usernameLabel} htmlFor="audit-username">
              <Input
                id="audit-username"
                dir="ltr"
                className="text-start"
                autoComplete="off"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder={s.audit.usernamePlaceholder}
              />
            </Field>
            <Field label={s.audit.actionLabel} htmlFor="audit-action">
              <Select
                id="audit-action"
                value={action}
                onChange={(event) => setAction(event.target.value)}
              >
                <option value="">{s.audit.allActions}</option>
                {AUDIT_ACTIONS.map((code) => (
                  <option key={code} value={code}>
                    {actions[code]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={s.audit.fromLabel} htmlFor="audit-from">
              <Input
                id="audit-from"
                type="date"
                dir="ltr"
                className="num text-start"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </Field>
            <Field label={s.audit.toLabel} htmlFor="audit-to">
              <Input
                id="audit-to"
                type="date"
                dir="ltr"
                className="num text-start"
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </Field>
            <Field label={s.audit.limitLabel} htmlFor="audit-limit">
              <Select
                id="audit-limit"
                value={String(limit)}
                onChange={(event) => setLimit(Number(event.target.value))}
              >
                {LIMITS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
            <Button
              type="button"
              variant="secondary"
              icon={<X className="size-4" />}
              onClick={handleReset}
            >
              {s.audit.reset}
            </Button>
            <Button type="submit" icon={<Filter className="size-4" />} loading={list.loading}>
              {s.audit.apply}
            </Button>
          </div>
        </form>
      </Card>

      <Card className="overflow-hidden">
        {rows ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-4">
            <p className="text-xs text-muted">{fill(s.audit.count, { count: rows.length })}</p>
          </div>
        ) : null}

        {list.error ? (
          <div className="p-4">
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/20 bg-danger-soft px-4 py-3 text-xs text-danger"
            >
              <span>{s.audit.loadError}</span>
              <Button size="sm" variant="secondary" onClick={() => void list.reload()}>
                {s.audit.retry}
              </Button>
            </div>
          </div>
        ) : null}

        {list.loading && !rows ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : rows && rows.length === 0 ? (
          <EmptyState
            compact
            icon={<ScrollText className="size-4" />}
            title={s.audit.emptyTitle}
            description={s.audit.emptyDesc}
          />
        ) : rows ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[900px] text-start text-xs">
              <thead>
                <tr>
                  <th className="px-4 py-3 text-start font-medium">{s.audit.colDateTime}</th>
                  <th className="px-4 py-3 text-start font-medium">{s.audit.colUser}</th>
                  <th className="px-4 py-3 text-start font-medium">{s.audit.colAction}</th>
                  <th className="px-4 py-3 text-start font-medium">{s.audit.colEntity}</th>
                  <th className="px-4 py-3 text-start font-medium">{s.audit.colSummary}</th>
                  <th className="px-4 py-3 text-end font-medium">{s.audit.colDetails}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const label = actionLabel(row.action)
                  return (
                    <tr key={row.id}>
                      <td className="num whitespace-nowrap px-4 py-3 text-muted">
                        {row.createdAt ? formatDateTime(row.createdAt, lang) : '—'}
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-ink">{row.username ?? '—'}</p>
                        {row.role ? (
                          <Badge tone="neutral" className="mt-1">
                            {roleLabel(row.role, s)}
                          </Badge>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        {label ? (
                          <>
                            <p className="font-medium text-ink">{label}</p>
                            <p dir="ltr" className="mt-1 font-mono text-xs text-muted">
                              {row.action}
                            </p>
                          </>
                        ) : (
                          <span dir="ltr" className="font-mono text-xs text-ink">
                            {row.action}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span dir="ltr" className="font-mono text-xs text-muted">
                          {entityText(row)}
                        </span>
                      </td>
                      <td className="max-w-[280px] px-4 py-3 text-ink">
                        {row.summary ? (
                          <span className="line-clamp-2" title={row.summary}>
                            {row.summary}
                          </span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-end">
                        <Button variant="secondary" size="sm" onClick={() => setSelected(row)}>
                          {s.audit.details}
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </Card>

      <Modal
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={s.audit.detailsTitle}
        description={
          selected ? fill(s.audit.detailsDesc, { id: selected.id }) : undefined
        }
        size="lg"
        icon={<ScrollText className="size-4" />}
        closeLabel={s.common.close}
        footer={
          <Button variant="secondary" onClick={() => setSelected(null)}>
            {s.audit.close}
          </Button>
        }
      >
        {selected ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 rounded-card border border-line bg-surface-2/60 px-4 py-3 text-xs sm:grid-cols-2">
              <div>
                <p className="text-muted">{s.audit.colDateTime}</p>
                <p className="num mt-1 text-ink">
                  {selected.createdAt ? formatDateTime(selected.createdAt, lang) : '—'}
                </p>
              </div>
              <div>
                <p className="text-muted">{s.audit.colUser}</p>
                <p className="mt-1 text-ink">
                  {selected.username ?? '—'}
                  {selected.role ? ` · ${roleLabel(selected.role, s)}` : ''}
                </p>
              </div>
              <div>
                <p className="text-muted">{s.audit.colAction}</p>
                <p className="mt-1 text-ink">
                  {actionLabel(selected.action) ?? selected.action}{' '}
                  <span dir="ltr" className="font-mono text-xs text-muted">
                    {selected.action}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-muted">{s.audit.colEntity}</p>
                <p dir="ltr" className="mt-1 font-mono text-xs text-ink">
                  {entityText(selected)}
                </p>
              </div>
            </div>

            {selected.summary ? (
              <div>
                <h4 className="text-xs font-semibold text-ink">{s.audit.summaryLabel}</h4>
                <p className="mt-1 whitespace-pre-wrap text-xs text-ink">
                  {selected.summary}
                </p>
              </div>
            ) : null}

            <JsonBlock label={s.audit.beforeLabel} value={selected.before} noneLabel="—" />
            <JsonBlock label={s.audit.afterLabel} value={selected.after} noneLabel="—" />
            <JsonBlock
              label={s.audit.metadataLabel}
              value={selected.metadata}
              noneLabel="—"
            />
          </div>
        ) : null}
      </Modal>
    </div>
  )
}

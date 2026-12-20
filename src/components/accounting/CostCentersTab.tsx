/**
 * Cost centers tab (v5.0 advanced suite):
 * - management of cost centers (add/edit/archive/delete) for accounting
 *   managers, and
 * - the cost-center P&L report for a period (defaults: month start .. today).
 */
import { useMemo, useState, type FormEvent } from 'react'
import {
  Building2,
  Check,
  FileBarChart,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { ApiRequestError } from '../../lib/api'
import {
  costCentersApi,
  type CostCenterDto,
  type CostCenterReportDto,
} from '../../lib/costBudgetApi'
import { formatBusinessDate, formatNumber } from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import costCentersStrings from '../../i18n/v2/costCenters'
import { useAppStore } from '../../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  Segmented,
  Switch,
} from '../kit'
import {
  accountingErrorText,
  firstOfMonthIso,
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  SectionTitle,
  TableSkeleton,
  todayIso,
  useAsyncData,
  type AccountingStrings,
} from './shared'

type CostCentersStrings = (typeof costCentersStrings)['ar']

function costCenterErrorText(
  err: unknown,
  s: AccountingStrings,
  cs: CostCentersStrings,
): string {
  if (err instanceof ApiRequestError) {
    const map = cs.errors.codes as Record<string, string | undefined>
    if (Object.prototype.hasOwnProperty.call(map, err.code) && map[err.code]) {
      return map[err.code] as string
    }
  }
  return accountingErrorText(err, s)
}

/* -------------------------------------------------------------------------- */
/*  Tab shell                                                                  */
/* -------------------------------------------------------------------------- */

export function CostCentersTab({ canManage = false }: { canManage?: boolean }) {
  const { lang } = useI18n()
  const cs = tr(costCentersStrings, lang)
  const [section, setSection] = useState<'list' | 'report'>('list')

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          value={section}
          onChange={setSection}
          options={[
            {
              value: 'list',
              label: cs.tabs.list,
              icon: <Building2 className="size-4" />,
            },
            {
              value: 'report',
              label: cs.tabs.report,
              icon: <FileBarChart className="size-4" />,
            },
          ]}
        />
      </div>
      {section === 'list' ? (
        <CostCenterListSection canManage={canManage} />
      ) : (
        <CostCenterReportSection />
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Cost centers list                                                          */
/* -------------------------------------------------------------------------- */

function CostCenterListSection({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)

  const listState = useAsyncData<CostCenterDto[]>(() => costCentersApi.list(true), [])
  const rows = useMemo(() => listState.data ?? [], [listState.data])

  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; row: CostCenterDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<CostCenterDto | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const showSkeleton = listState.loading && listState.data === null
  const fatalError = listState.error !== null && listState.data === null

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await costCentersApi.remove(deleteTarget.id)
      toast.success(
        fill(cs.toasts.deleted, {
          name: `${deleteTarget.code} — ${localizedPair(deleteTarget, lang)}`,
        }),
      )
      setDeleteTarget(null)
      await listState.reload()
    } catch (err) {
      setDeleteError(costCenterErrorText(err, s, cs))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-4">
      {listState.error !== null && listState.data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(listState.error, s, cs.common.refreshError)}
          retryLabel={cs.common.retry}
          onRetry={() => void listState.reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {cs.list.title}
              </h2>
              {listState.data !== null ? (
                <Badge tone="neutral" className="num">
                  {rows.length}
                </Badge>
              ) : null}
            </div>
            <p className="mt-0.5 text-[11.5px] text-muted">{cs.list.subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={cs.common.refresh}
              title={cs.common.refresh}
              onClick={() => void listState.reload()}
            >
              <RefreshCw className={'size-4' + (listState.loading ? ' animate-spin' : '')} />
            </Button>
            {canManage ? (
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setModal({ mode: 'create' })}
              >
                {cs.list.add}
              </Button>
            ) : null}
          </div>
        </div>

        {showSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[720px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={5} cols={canManage ? 5 : 4} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={cs.list.loadErrorTitle}
              description={accountingErrorText(
                listState.error,
                s,
                cs.list.loadErrorDescription,
              )}
              retryLabel={cs.common.retry}
              onRetry={() => void listState.reload()}
            />
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<Building2 className="size-6" />}
            title={cs.list.emptyTitle}
            description={cs.list.emptyDescription}
            action={
              canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {cs.list.add}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[720px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {cs.list.thCode}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {cs.list.thNameAr}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {cs.list.thNameEn}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {cs.list.thStatus}
                  </th>
                  {canManage ? (
                    <th
                      scope="col"
                      className="whitespace-nowrap px-4 py-2.5 text-end font-medium"
                    >
                      {cs.list.thActions}
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.id}
                    className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                  >
                    <td className="whitespace-nowrap px-4 py-3.5">
                      <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                        {row.code}
                      </span>
                    </td>
                    <td className="px-3 py-3.5 text-[12.5px] text-ink">{row.nameAr}</td>
                    <td className="px-3 py-3.5 text-[12.5px] text-ink">{row.nameEn}</td>
                    <td className="whitespace-nowrap px-3 py-3.5">
                      <Badge tone={row.active ? 'success' : 'neutral'} dot>
                        {row.active ? cs.common.active : cs.common.inactive}
                      </Badge>
                    </td>
                    {canManage ? (
                      <td className="whitespace-nowrap px-4 py-3.5 text-end">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(cs.list.editAria, { code: row.code })}
                            title={fill(cs.list.editAria, { code: row.code })}
                            onClick={() => setModal({ mode: 'edit', row })}
                          >
                            <Pencil className="size-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(cs.list.deleteAria, { code: row.code })}
                            title={fill(cs.list.deleteAria, { code: row.code })}
                            onClick={() => {
                              setDeleteError(null)
                              setDeleteTarget(row)
                            }}
                            className="text-danger hover:bg-danger-soft"
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {modal ? (
        <CostCenterFormModal
          mode={modal.mode}
          row={modal.mode === 'edit' ? modal.row : null}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null)
            void listState.reload()
          }}
        />
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          open
          title={cs.list.deleteTitle}
          description={fill(cs.list.deleteDescription, {
            name: `${deleteTarget.code} — ${localizedPair(deleteTarget, lang)}`,
          })}
          confirmLabel={cs.list.deleteConfirm}
          cancelLabel={cs.common.cancel}
          loading={deleting}
          onConfirm={() => void handleDelete()}
          onClose={() => {
            if (deleting) return
            setDeleteTarget(null)
            setDeleteError(null)
          }}
        >
          {deleteError ? <InlineAlert tone="danger">{deleteError}</InlineAlert> : null}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Create / edit modal                                                        */
/* -------------------------------------------------------------------------- */

function CostCenterFormModal({
  mode,
  row,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit'
  row: CostCenterDto | null
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)
  const isEdit = mode === 'edit' && row !== null

  const [code, setCode] = useState(row?.code ?? '')
  const [nameAr, setNameAr] = useState(row?.nameAr ?? '')
  const [nameEn, setNameEn] = useState(row?.nameEn ?? '')
  const [active, setActive] = useState(row?.active ?? true)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [apiError, setApiError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of keys) {
        if (next[key] !== undefined) {
          delete next[key]
          changed = true
        }
      }
      return changed ? next : prev
    })
    setApiError(null)
  }

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}
    const trimmedCode = code.trim()
    const trimmedAr = nameAr.trim()
    const trimmedEn = nameEn.trim()

    if (!trimmedCode) next.code = cs.form.errors.codeRequired
    else if (trimmedCode.length > 40) next.code = cs.form.errors.codeTooLong
    if (!trimmedAr) next.nameAr = cs.form.errors.nameArRequired
    else if (trimmedAr.length > 120) next.nameAr = cs.form.errors.nameTooLong
    if (!trimmedEn) next.nameEn = cs.form.errors.nameEnRequired
    else if (trimmedEn.length > 120) next.nameEn = cs.form.errors.nameTooLong

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    setErrors({})
    setApiError(null)
    setSaving(true)
    try {
      const saved = isEdit
        ? await costCentersApi.update(row.id, {
            code: trimmedCode,
            nameAr: trimmedAr,
            nameEn: trimmedEn,
            active,
          })
        : await costCentersApi.create({
            code: trimmedCode,
            nameAr: trimmedAr,
            nameEn: trimmedEn,
            active,
          })
      toast.success(
        fill(isEdit ? cs.toasts.updated : cs.toasts.created, {
          name: `${saved.code} — ${localizedPair(saved, lang)}`,
        }),
      )
      onSaved()
    } catch (err) {
      setApiError(costCenterErrorText(err, s, cs))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'cost-center-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="md"
      dismissible={!saving}
      title={isEdit ? cs.form.editTitle : cs.form.createTitle}
      description={isEdit ? cs.form.editDescription : cs.form.createDescription}
      icon={<Building2 className="size-5" />}
      closeLabel={cs.common.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {cs.form.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {saving ? cs.form.saving : cs.form.save}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-4"
      >
        {apiError ? <InlineAlert tone="danger">{apiError}</InlineAlert> : null}
        <SectionTitle>{isEdit ? cs.form.editTitle : cs.form.createTitle}</SectionTitle>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label={cs.form.code}
            required
            error={errors.code}
            htmlFor="cost-center-code"
            className="sm:col-span-2"
          >
            <Input
              id="cost-center-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value)
                clearError('code')
              }}
              placeholder={cs.form.codePlaceholder}
              invalid={!!errors.code}
              disabled={saving}
              maxLength={60}
              autoComplete="off"
              data-autofocus
            />
          </Field>
          <Field
            label={cs.form.nameAr}
            required
            error={errors.nameAr}
            htmlFor="cost-center-name-ar"
          >
            <Input
              id="cost-center-name-ar"
              value={nameAr}
              onChange={(e) => {
                setNameAr(e.target.value)
                clearError('nameAr')
              }}
              placeholder={cs.form.nameArPlaceholder}
              invalid={!!errors.nameAr}
              disabled={saving}
              maxLength={140}
              autoComplete="off"
            />
          </Field>
          <Field
            label={cs.form.nameEn}
            required
            error={errors.nameEn}
            htmlFor="cost-center-name-en"
          >
            <Input
              id="cost-center-name-en"
              value={nameEn}
              onChange={(e) => {
                setNameEn(e.target.value)
                clearError('nameEn')
              }}
              placeholder={cs.form.nameEnPlaceholder}
              invalid={!!errors.nameEn}
              disabled={saving}
              maxLength={140}
              autoComplete="off"
              dir="ltr"
              className="text-start"
            />
          </Field>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-ink">{cs.form.active}</p>
            <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
              {cs.form.activeHint}
            </p>
          </div>
          <Switch
            checked={active}
            onChange={(next) => {
              setActive(next)
              clearError('active')
            }}
            disabled={saving}
            label={cs.form.active}
          />
        </div>
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Report section                                                             */
/* -------------------------------------------------------------------------- */

function CostCenterReportSection() {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const initialFrom = useMemo(() => firstOfMonthIso(), [])
  const initialTo = useMemo(() => todayIso(), [])
  const [from, setFrom] = useState(initialFrom)
  const [to, setTo] = useState(initialTo)
  const [applied, setApplied] = useState({ from: initialFrom, to: initialTo })
  const [rangeError, setRangeError] = useState<string | null>(null)

  const reportState = useAsyncData<CostCenterReportDto>(
    () => costCentersApi.report(applied),
    [applied.from, applied.to],
  )
  const report = reportState.data

  const showSkeleton = reportState.loading && reportState.data === null
  const fatalError = reportState.error !== null && reportState.data === null

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function handleApply() {
    const nextFrom = from.trim()
    const nextTo = to.trim()
    if (!isIsoDate(nextFrom) || !isIsoDate(nextTo) || nextFrom > nextTo) {
      setRangeError(cs.report.invalidRange)
      return
    }
    setRangeError(null)
    if (nextFrom === applied.from && nextTo === applied.to) {
      void reportState.reload()
    } else {
      setApplied({ from: nextFrom, to: nextTo })
    }
  }

  function handlePrint() {
    if (!report) return
    const html = buildCostCenterReportPrintHtml(report, { shopName, lang, cs })
    printDocumentHtml(html, { title: `${cs.report.title} — ${shopName}` })
  }

  const totalLines = useMemo(
    () => (report ? report.rows.reduce((sum, row) => sum + row.linesCount, 0) : 0),
    [report],
  )

  return (
    <div className="space-y-4">
      {reportState.error !== null && reportState.data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(reportState.error, s, cs.common.refreshError)}
          retryLabel={cs.common.retry}
          onRetry={() => void reportState.reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {cs.report.title}
              </h2>
              <p className="mt-0.5 text-[11.5px] text-muted">{cs.report.subtitle}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="icon"
                aria-label={cs.common.refresh}
                title={cs.common.refresh}
                onClick={() => void reportState.reload()}
              >
                <RefreshCw
                  className={'size-4' + (reportState.loading ? ' animate-spin' : '')}
                />
              </Button>
              <Button
                variant="secondary"
                icon={<Printer className="size-4" />}
                onClick={handlePrint}
                disabled={!report || report.rows.length === 0}
              >
                {cs.report.print}
              </Button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12 lg:items-end">
            <Field label={cs.report.from} htmlFor="cc-report-from" className="lg:col-span-3">
              <Input
                id="cc-report-from"
                type="date"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value)
                  setRangeError(null)
                }}
                invalid={!!rangeError}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field label={cs.report.to} htmlFor="cc-report-to" className="lg:col-span-3">
              <Input
                id="cc-report-to"
                type="date"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value)
                  setRangeError(null)
                }}
                invalid={!!rangeError}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <div className="lg:col-span-3">
              <Button
                variant="secondary"
                onClick={handleApply}
                loading={reportState.loading}
              >
                {cs.report.apply}
              </Button>
            </div>
          </div>

          {rangeError ? <InlineAlert tone="danger">{rangeError}</InlineAlert> : null}
        </div>

        {showSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[760px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={6} cols={5} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={cs.report.loadErrorTitle}
              description={accountingErrorText(
                reportState.error,
                s,
                cs.report.loadErrorDescription,
              )}
              retryLabel={cs.common.retry}
              onRetry={() => void reportState.reload()}
            />
          </div>
        ) : report === null ? null : report.rows.length === 0 ? (
          <EmptyState
            icon={<FileBarChart className="size-6" />}
            title={cs.report.emptyTitle}
            description={cs.report.emptyDescription}
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[760px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {cs.report.thCostCenter}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {cs.report.thRevenue}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {cs.report.thExpense}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {cs.report.thNet}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {cs.report.thLines}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row) => {
                  const isUnassigned = row.costCenterId === null
                  const name = localizedPair(
                    { nameAr: row.nameAr, nameEn: row.nameEn },
                    lang,
                    cs.report.unassigned,
                  )
                  return (
                    <tr
                      key={row.costCenterId === null ? 'unassigned' : row.costCenterId}
                      className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                    >
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          {row.code ? (
                            <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                              {row.code}
                            </span>
                          ) : null}
                          <span
                            className={
                              'text-[12.5px] ' +
                              (isUnassigned ? 'italic text-muted' : 'text-ink')
                            }
                          >
                            {name}
                          </span>
                        </div>
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end text-[12.5px] text-ink">
                        {formatUsd(row.revenueUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end text-[12.5px] text-ink">
                        {formatUsd(row.expenseUsdCents, lang)}
                      </td>
                      <td
                        className={
                          'num whitespace-nowrap px-3 py-3.5 text-end text-[12.5px] font-semibold ' +
                          (row.netUsdCents < 0 ? 'text-danger' : 'text-ink')
                        }
                      >
                        {formatUsd(row.netUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-4 py-3.5 text-end text-[12.5px] text-ink">
                        {formatNumber(row.linesCount, 0, 0, lang)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-line bg-surface-2/60">
                  <td className="px-4 py-3 text-[12px] font-semibold text-ink">
                    {cs.report.totals}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(report.totals.revenueUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(report.totals.expenseUsdCents, lang)}
                  </td>
                  <td
                    className={
                      'num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold ' +
                      (report.totals.netUsdCents < 0 ? 'text-danger' : 'text-ink')
                    }
                  >
                    {formatUsd(report.totals.netUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-4 py-3 text-end text-[12.5px] font-semibold text-ink">
                    {formatNumber(totalLines, 0, 0, lang)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        {report !== null && report.rows.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5 text-[11.5px] text-muted sm:px-5">
            <span>
              {fill('{from} — {to}', {
                from: formatBusinessDate(report.from, lang),
                to: formatBusinessDate(report.to, lang),
              })}
            </span>
            <span>{cs.report.netHint}</span>
          </div>
        ) : null}
      </Card>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Printable report                                                           */
/* -------------------------------------------------------------------------- */

const PRINT_COLORS = {
  navy: '#001b2e',
  deep: '#1d3f58',
  mid: '#537692',
  light: '#b3cde4',
  tint: '#eef3f9',
  white: '#ffffff',
  danger: '#b42318',
} as const

const PRINT_FONT = "'Segoe UI', Tahoma, Arial, sans-serif"

function printedAtText(lang: Lang): string {
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date())
  } catch {
    return new Date().toLocaleString()
  }
}

function thPrint(label: string, align: 'start' | 'end' = 'start'): string {
  return `<th style="padding:7px 8px;border:1px solid ${PRINT_COLORS.mid};background:${PRINT_COLORS.deep};color:${PRINT_COLORS.white};font-weight:600;font-size:11px;text-align:${align};">${escapeHtml(label)}</th>`
}

function tdPrint(
  html: string,
  align: 'start' | 'end' = 'start',
  extra = '',
): string {
  return `<td style="padding:6px 8px;border:1px solid ${PRINT_COLORS.light};font-size:11px;vertical-align:top;text-align:${align};${extra}">${html}</td>`
}

function buildCostCenterReportPrintHtml(
  report: CostCenterReportDto,
  options: { shopName: string; lang: Lang; cs: CostCentersStrings },
): string {
  const { shopName, lang, cs } = options
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const money = (cents: number) => escapeHtml(formatUsd(cents, lang))
  const headerAlign: 'start' | 'end' = 'end'
  const metaAlign: 'start' | 'end' = lang === 'ar' ? 'end' : 'start'

  const bodyRows = report.rows
    .map((row) => {
      const isUnassigned = row.costCenterId === null
      const name = localizedPair(
        { nameAr: row.nameAr, nameEn: row.nameEn },
        lang,
        cs.report.unassigned,
      )
      const label = row.code ? `${row.code} — ${name}` : name
      const nameHtml = isUnassigned
        ? `<span style="color:${PRINT_COLORS.mid};font-style:italic;">${escapeHtml(label)}</span>`
        : `<span style="font-weight:600;">${escapeHtml(row.code ?? '')}</span>${row.code ? ' — ' : ''}${escapeHtml(name)}`
      return (
        '<tr>' +
        tdPrint(nameHtml, 'start') +
        tdPrint(money(row.revenueUsdCents), 'end') +
        tdPrint(money(row.expenseUsdCents), 'end') +
        tdPrint(
          money(row.netUsdCents),
          'end',
          `font-weight:700;${row.netUsdCents < 0 ? `color:${PRINT_COLORS.danger};` : ''}`,
        ) +
        tdPrint(escapeHtml(formatNumber(row.linesCount, 0, 0, lang)), 'end') +
        '</tr>'
      )
    })
    .join('')

  const totalLines = report.rows.reduce((sum, row) => sum + row.linesCount, 0)
  const totalsRow =
    '<tr>' +
    tdPrint(
      escapeHtml(cs.report.totals),
      'start',
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    tdPrint(
      money(report.totals.revenueUsdCents),
      'end',
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    tdPrint(
      money(report.totals.expenseUsdCents),
      'end',
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    tdPrint(
      money(report.totals.netUsdCents),
      'end',
      `font-weight:700;background:${PRINT_COLORS.tint};${
        report.totals.netUsdCents < 0 ? `color:${PRINT_COLORS.danger};` : ''
      }`,
    ) +
    tdPrint(
      escapeHtml(formatNumber(totalLines, 0, 0, lang)),
      'end',
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    '</tr>'

  return (
    `<div dir="${dir}" style="font-family:${PRINT_FONT};color:${PRINT_COLORS.navy};">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:2px solid ${PRINT_COLORS.deep};padding-bottom:10px;">` +
    `<div>` +
    `<div style="font-size:16px;font-weight:700;">${escapeHtml(shopName)}</div>` +
    `<div style="font-size:13px;font-weight:600;color:${PRINT_COLORS.deep};margin-top:2px;">${escapeHtml(cs.report.title)}</div>` +
    `</div>` +
    `<div style="text-align:${metaAlign};font-size:10.5px;color:${PRINT_COLORS.mid};line-height:1.7;">` +
    `<div>${escapeHtml(cs.report.periodLabel)}: ${escapeHtml(formatBusinessDate(report.from, lang))} — ${escapeHtml(formatBusinessDate(report.to, lang))}</div>` +
    `<div>${escapeHtml(cs.report.printedAt)}: ${escapeHtml(printedAtText(lang))}</div>` +
    `</div>` +
    `</div>` +
    `<table style="width:100%;border-collapse:collapse;margin-top:10px;">` +
    `<thead><tr>` +
    thPrint(cs.report.thCostCenter, 'start') +
    thPrint(cs.report.thRevenue, headerAlign) +
    thPrint(cs.report.thExpense, headerAlign) +
    thPrint(cs.report.thNet, headerAlign) +
    thPrint(cs.report.thLines, headerAlign) +
    `</tr></thead>` +
    `<tbody>${bodyRows}</tbody>` +
    `<tfoot>${totalsRow}</tfoot>` +
    `</table>` +
    `<div style="margin-top:8px;font-size:10px;color:${PRINT_COLORS.mid};">${escapeHtml(cs.report.netHint)}</div>` +
    `</div>`
  )
}

export default CostCentersTab

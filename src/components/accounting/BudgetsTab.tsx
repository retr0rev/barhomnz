/**
 * Budgets tab (v5.0 advanced suite): budgets per fiscal year with planned
 * annual amounts per revenue/expense account, actuals from active P&L
 * journal lines, variance/utilization, create/edit/delete, and a printable
 * budget-vs-actual report.
 */
import { useMemo, useState, type FormEvent } from 'react'
import {
  Check,
  FileBarChart,
  Pencil,
  PiggyBank,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { accountingApi, ApiRequestError, type AccountDto } from '../../lib/api'
import { budgetsApi, type BudgetDto } from '../../lib/costBudgetApi'
import {
  formatBusinessDate,
  formatNumber,
  formatPercentBp,
  toMajorInput,
} from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import budgetsStrings from '../../i18n/v2/budgets'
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
  Select,
  StatCard,
  Textarea,
} from '../kit'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isGroupAccount,
  LoadErrorCard,
  localizedPair,
  parseUsdCentsText,
  RefreshErrorBanner,
  SectionTitle,
  TableSkeleton,
  todayIso,
  useAsyncData,
  type AccountingStrings,
} from './shared'

type BudgetsStrings = (typeof budgetsStrings)['ar']

function budgetErrorText(
  err: unknown,
  s: AccountingStrings,
  bs: BudgetsStrings,
): string {
  if (err instanceof ApiRequestError) {
    const map = bs.errors.codes as Record<string, string | undefined>
    if (Object.prototype.hasOwnProperty.call(map, err.code) && map[err.code]) {
      return map[err.code] as string
    }
  }
  return accountingErrorText(err, s)
}

function yearOptions(currentYear: number, extra: number[] = []): number[] {
  const set = new Set<number>()
  for (let y = currentYear - 5; y <= currentYear + 5; y += 1) set.add(y)
  for (const y of extra) {
    if (Number.isInteger(y) && y >= 1900 && y <= 9999) set.add(y)
  }
  return Array.from(set).sort((a, b) => a - b)
}

/* -------------------------------------------------------------------------- */
/*  Tab                                                                        */
/* -------------------------------------------------------------------------- */

export function BudgetsTab({ canManage = false }: { canManage?: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const bs = tr(budgetsStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const todayDate = useMemo(() => todayIso(), [])
  const currentYear = Number(todayDate.slice(0, 4))

  const [year, setYear] = useState(currentYear)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; budget: BudgetDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<BudgetDto | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const accountsState = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: '1' }),
    [],
  )
  const plAccounts = useMemo(
    () =>
      (accountsState.data ?? []).filter(
        (a) =>
          a.active &&
          !isGroupAccount(a) &&
          (a.type === 'revenue' || a.type === 'expense'),
      ),
    [accountsState.data],
  )

  const budgetsState = useAsyncData<BudgetDto[]>(
    () => budgetsApi.list({ year }),
    [year],
  )
  const budgets = useMemo(() => budgetsState.data ?? [], [budgetsState.data])
  const selected = useMemo(
    () => budgets.find((b) => b.id === selectedId) ?? budgets[0] ?? null,
    [budgets, selectedId],
  )

  const showSkeleton = budgetsState.loading && budgetsState.data === null
  const fatalError = budgetsState.error !== null && budgetsState.data === null

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  const yearChoices = useMemo(
    () => yearOptions(currentYear, [year, ...budgets.map((b) => b.fiscalYear)]),
    [currentYear, year, budgets],
  )

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await budgetsApi.remove(deleteTarget.id)
      toast.success(fill(bs.toasts.deleted, { name: deleteTarget.name }))
      setDeleteTarget(null)
      if (selectedId === deleteTarget.id) setSelectedId(null)
      await budgetsState.reload()
    } catch (err) {
      setDeleteError(budgetErrorText(err, s, bs))
    } finally {
      setDeleting(false)
    }
  }

  function handlePrint() {
    if (!selected) return
    const html = buildBudgetPrintHtml(selected, { shopName, lang, bs })
    printDocumentHtml(html, {
      title: `${bs.print.title} — ${selected.name} (${selected.fiscalYear})`,
    })
  }

  function handleSaved(saved: BudgetDto) {
    setModal(null)
    setSelectedId(saved.id)
    if (saved.fiscalYear !== year) {
      setYear(saved.fiscalYear)
    } else {
      void budgetsState.reload()
    }
  }

  const selectedTotalBudget = selected?.totalBudgetUsdCents ?? 0
  const selectedTotalActual = selected?.totalActualUsdCents ?? 0
  const selectedVariance = selectedTotalActual - selectedTotalBudget
  const selectedUtilizationBp =
    selectedTotalBudget > 0
      ? Math.round((selectedTotalActual / selectedTotalBudget) * 10000)
      : null

  return (
    <div className="space-y-4">
      {budgetsState.error !== null && budgetsState.data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(budgetsState.error, s, bs.common.refreshError)}
          retryLabel={bs.common.retry}
          onRetry={() => void budgetsState.reload()}
        />
      ) : null}

      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-[16px] font-semibold text-ink">
              {bs.list.title}
            </h2>
            <p className="mt-0.5 text-[11.5px] text-muted">{bs.list.subtitle}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={bs.list.refresh}
              title={bs.list.refresh}
              onClick={() => void budgetsState.reload()}
            >
              <RefreshCw
                className={'size-4' + (budgetsState.loading ? ' animate-spin' : '')}
              />
            </Button>
            {canManage ? (
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setModal({ mode: 'create' })}
              >
                {bs.list.add}
              </Button>
            ) : null}
          </div>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-12 lg:items-end">
          <Field
            label={bs.year.label}
            hint={bs.year.hint}
            htmlFor="budgets-year"
            className="lg:col-span-3"
          >
            <Select
              id="budgets-year"
              value={String(year)}
              onChange={(e) => {
                setYear(Number(e.target.value))
                setSelectedId(null)
              }}
              disabled={budgetsState.loading}
            >
              {yearChoices.map((y) => (
                <option key={y} value={String(y)}>
                  {y}
                </option>
              ))}
            </Select>
          </Field>

          {budgets.length > 0 ? (
            <Field
              label={bs.list.budgetLabel}
              htmlFor="budgets-select"
              className="lg:col-span-4"
            >
              <Select
                id="budgets-select"
                value={selected ? String(selected.id) : ''}
                onChange={(e) => setSelectedId(Number(e.target.value))}
              >
                {selected ? null : <option value="">{bs.list.emptySelect}</option>}
                {budgets.map((b) => (
                  <option key={b.id} value={String(b.id)}>
                    {b.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 lg:col-span-5">
            {canManage && selected ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Pencil className="size-4" />}
                  onClick={() => setModal({ mode: 'edit', budget: selected })}
                >
                  {bs.list.edit}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 className="size-4" />}
                  onClick={() => {
                    setDeleteError(null)
                    setDeleteTarget(selected)
                  }}
                  className="text-danger hover:bg-danger-soft"
                >
                  {bs.list.delete}
                </Button>
              </>
            ) : null}
            {selected ? (
              <Button
                variant="secondary"
                size="sm"
                icon={<Printer className="size-4" />}
                onClick={handlePrint}
              >
                {bs.list.print}
              </Button>
            ) : null}
          </div>
        </div>
      </Card>

      {showSkeleton ? (
        <Card className="overflow-hidden">
          <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 xl:grid-cols-4 sm:p-5">
            {[0, 1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-[86px] animate-pulse rounded-2xl border border-line bg-surface-2/50"
              />
            ))}
          </div>
          <div className="thin-scroll overflow-x-auto border-t border-line">
            <table className="w-full min-w-[860px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={6} cols={6} />
              </tbody>
            </table>
          </div>
        </Card>
      ) : fatalError ? (
        <LoadErrorCard
          title={bs.list.loadErrorTitle}
          description={accountingErrorText(
            budgetsState.error,
            s,
            bs.list.loadErrorDescription,
          )}
          retryLabel={bs.list.retry}
          onRetry={() => void budgetsState.reload()}
        />
      ) : budgets.length === 0 ? (
        <Card>
          <EmptyState
            icon={<PiggyBank className="size-6" />}
            title={bs.list.noBudgets}
            description={bs.list.noBudgetsHint}
            action={
              canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {bs.list.add}
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : selected ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              label={bs.summary.totalBudget}
              value={formatUsd(selectedTotalBudget, lang)}
              icon={<PiggyBank className="size-5" />}
              tone="brand"
              hint={fill(bs.summary.linesHint, {
                count: formatNumber(selected.lines.length, 0, 0, lang),
              })}
            />
            <StatCard
              label={bs.summary.totalActual}
              value={formatUsd(selectedTotalActual, lang)}
              icon={<FileBarChart className="size-5" />}
              tone="info"
              hint={fill(bs.print.subtitle, { year: selected.fiscalYear })}
            />
            <StatCard
              label={bs.summary.variance}
              value={formatUsd(selectedVariance, lang)}
              icon={<Pencil className="size-5" />}
              tone="accent"
              hint={bs.table.varianceHint}
            />
            <StatCard
              label={bs.summary.utilization}
              value={
                selectedUtilizationBp === null
                  ? '—'
                  : formatPercentBp(selectedUtilizationBp, 1, lang)
              }
              icon={<Check className="size-5" />}
              tone="warning"
              hint={bs.summary.lineCount}
            />
          </div>

          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {selected.name}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {selected.fiscalYear}
                  </Badge>
                </div>
                {selected.note ? (
                  <p className="mt-0.5 whitespace-pre-wrap text-[11.5px] text-muted">
                    {selected.note}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Printer className="size-4" />}
                  onClick={handlePrint}
                >
                  {bs.list.print}
                </Button>
                {canManage ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Pencil className="size-4" />}
                    onClick={() => setModal({ mode: 'edit', budget: selected })}
                  >
                    {bs.list.edit}
                  </Button>
                ) : null}
              </div>
            </div>

            {selected.lines.length === 0 ? (
              <EmptyState
                icon={<FileBarChart className="size-6" />}
                title={bs.table.emptyTitle}
                description={bs.table.emptyDescription}
                action={
                  canManage ? (
                    <Button
                      variant="secondary"
                      icon={<Pencil className="size-4" />}
                      onClick={() => setModal({ mode: 'edit', budget: selected })}
                    >
                      {bs.list.edit}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[860px] text-start text-sm">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-2.5 text-start font-medium"
                      >
                        {bs.table.thAccount}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {bs.table.thType}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-end font-medium"
                      >
                        {bs.table.thBudget}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-end font-medium"
                      >
                        {bs.table.thActual}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-end font-medium"
                      >
                        {bs.table.thVariance}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-2.5 text-end font-medium"
                      >
                        {bs.table.thUtilization}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.lines.map((line) => {
                      const accountName = localizedPair(
                        { nameAr: line.nameAr, nameEn: line.nameEn },
                        lang,
                      )
                      const zero = line.varianceUsdCents === 0
                      const favorable =
                        line.type === 'revenue'
                          ? line.varianceUsdCents > 0
                          : line.varianceUsdCents < 0
                      const varianceClass = zero
                        ? 'text-muted'
                        : favorable
                          ? 'text-success'
                          : 'text-danger'
                      return (
                        <tr
                          key={line.accountId}
                          className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                        >
                          <td className="px-4 py-3.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                                {line.code}
                              </span>
                              <span className="text-[12.5px] text-ink">{accountName}</span>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-3.5">
                            <Badge tone={line.type === 'revenue' ? 'success' : 'danger'}>
                              {bs.types[line.type]}
                            </Badge>
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3.5 text-end text-[12.5px] text-ink">
                            {formatUsd(line.amountUsdCents, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3.5 text-end text-[12.5px] text-ink">
                            {formatUsd(line.actualUsdCents, lang)}
                          </td>
                          <td
                            className={
                              'num whitespace-nowrap px-3 py-3.5 text-end text-[12.5px] font-semibold ' +
                              varianceClass
                            }
                          >
                            {formatUsd(line.varianceUsdCents, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-4 py-3.5 text-end text-[12.5px] text-ink">
                            {line.utilizationBp === null
                              ? '—'
                              : formatPercentBp(line.utilizationBp, 1, lang)}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-line bg-surface-2/60">
                      <td
                        colSpan={2}
                        className="px-4 py-3 text-[12px] font-semibold text-ink"
                      >
                        {bs.table.totals}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                        {formatUsd(selectedTotalBudget, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                        {formatUsd(selectedTotalActual, lang)}
                      </td>
                      <td
                        className={
                          'num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold ' +
                          (selectedVariance === 0
                            ? 'text-ink'
                            : selectedVariance > 0
                              ? 'text-success'
                              : 'text-danger')
                        }
                      >
                        {formatUsd(selectedVariance, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-4 py-3 text-end text-[12.5px] font-semibold text-ink">
                        {selectedUtilizationBp === null
                          ? '—'
                          : formatPercentBp(selectedUtilizationBp, 1, lang)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}

            <div className="border-t border-line px-4 py-2.5 text-[11.5px] leading-5 text-muted sm:px-5">
              {bs.table.varianceHint}
            </div>
          </Card>
        </>
      ) : null}

      {modal ? (
        <BudgetFormModal
          mode={modal.mode}
          budget={modal.mode === 'edit' ? modal.budget : null}
          accounts={plAccounts}
          accountsLoading={accountsState.loading && accountsState.data === null}
          defaultYear={year}
          yearChoices={yearChoices}
          onClose={() => setModal(null)}
          onSaved={handleSaved}
        />
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          open
          title={bs.list.deleteTitle}
          description={fill(bs.list.deleteDescription, {
            name: deleteTarget.name,
            year: deleteTarget.fiscalYear,
          })}
          confirmLabel={bs.list.deleteConfirm}
          cancelLabel={bs.common.cancel}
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

interface BudgetAccountOption {
  accountId: number
  code: string
  nameAr: string
  nameEn: string
  type: 'revenue' | 'expense'
}

function BudgetFormModal({
  mode,
  budget,
  accounts,
  accountsLoading,
  defaultYear,
  yearChoices,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit'
  budget: BudgetDto | null
  accounts: AccountDto[]
  accountsLoading: boolean
  defaultYear: number
  yearChoices: number[]
  onClose: () => void
  onSaved: (saved: BudgetDto) => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const bs = tr(budgetsStrings, lang)
  const isEdit = mode === 'edit' && budget !== null

  const [name, setName] = useState(budget?.name ?? '')
  const [note, setNote] = useState(budget?.note ?? '')
  const [yearValue, setYearValue] = useState(
    String(budget?.fiscalYear ?? defaultYear),
  )
  const [amounts, setAmounts] = useState<Record<number, string>>(() => {
    const initial: Record<number, string> = {}
    for (const line of budget?.lines ?? []) {
      initial[line.accountId] = toMajorInput(line.amountUsdCents, 'USD')
    }
    return initial
  })
  const [filter, setFilter] = useState('')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [apiError, setApiError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const accountRows = useMemo<BudgetAccountOption[]>(() => {
    const map = new Map<number, BudgetAccountOption>()
    for (const a of accounts) {
      map.set(a.id, {
        accountId: a.id,
        code: a.code,
        nameAr: a.nameAr,
        nameEn: a.nameEn,
        type: a.type === 'revenue' ? 'revenue' : 'expense',
      })
    }
    for (const line of budget?.lines ?? []) {
      if (map.has(line.accountId)) continue
      map.set(line.accountId, {
        accountId: line.accountId,
        code: line.code,
        nameAr: line.nameAr,
        nameEn: line.nameEn,
        type: line.type,
      })
    }
    return Array.from(map.values()).sort((a, b) =>
      a.code.toLowerCase().localeCompare(b.code.toLowerCase()),
    )
  }, [accounts, budget])

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return accountRows
    return accountRows.filter((row) => {
      return (
        row.code.toLowerCase().includes(q) ||
        row.nameAr.toLowerCase().includes(q) ||
        row.nameEn.toLowerCase().includes(q)
      )
    })
  }, [accountRows, filter])

  const totalPlanned = useMemo(() => {
    let total = 0
    for (const row of accountRows) {
      const parsed = parseUsdCentsText(amounts[row.accountId] ?? '')
      if (parsed !== null) total += parsed
    }
    return total
  }, [accountRows, amounts])

  const yearChoicesWithCurrent = useMemo(() => {
    const value = Number(yearValue)
    if (!yearChoices.includes(value)) {
      return [...yearChoices, value].sort((a, b) => a - b)
    }
    return yearChoices
  }, [yearChoices, yearValue])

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

    const trimmedName = name.trim()
    if (!trimmedName) next.name = bs.form.errors.nameRequired
    else if (trimmedName.length > 120) next.name = bs.form.errors.nameTooLong

    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) next.note = bs.form.errors.noteTooLong

    const parsedYear = Number(yearValue)
    if (
      !isEdit &&
      (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 9999)
    ) {
      next.year = bs.form.errors.yearInvalid
    }

    const lines: Array<{ accountId: number; amountUsdCents: number }> = []
    for (const row of accountRows) {
      const cents = parseUsdCentsText(amounts[row.accountId] ?? '')
      if (cents === null) {
        next[`amount-${row.accountId}`] = bs.form.errors.amountInvalid
        continue
      }
      if (cents > 0) {
        lines.push({ accountId: row.accountId, amountUsdCents: cents })
      }
    }

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    setErrors({})
    setApiError(null)
    setSaving(true)
    try {
      const saved = isEdit
        ? await budgetsApi.update(budget.id, {
            name: trimmedName,
            note: trimmedNote || null,
            lines,
          })
        : await budgetsApi.create({
            year: parsedYear,
            name: trimmedName,
            note: trimmedNote || null,
            lines,
          })
      toast.success(
        fill(isEdit ? bs.toasts.updated : bs.toasts.created, { name: saved.name }),
      )
      onSaved(saved)
    } catch (err) {
      setApiError(budgetErrorText(err, s, bs))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'budget-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="3xl"
      dismissible={!saving}
      title={isEdit ? bs.form.editTitle : bs.form.createTitle}
      description={isEdit ? bs.form.editDescription : bs.form.createDescription}
      icon={<PiggyBank className="size-5" />}
      closeLabel={bs.form.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {bs.form.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {saving ? bs.form.saving : bs.form.save}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-5"
      >
        {apiError ? <InlineAlert tone="danger">{apiError}</InlineAlert> : null}

        <section>
          <SectionTitle>{isEdit ? bs.form.editTitle : bs.form.createTitle}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={bs.form.name}
              required
              error={errors.name}
              htmlFor="budget-name"
            >
              <Input
                id="budget-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  clearError('name')
                }}
                placeholder={bs.form.namePlaceholder}
                invalid={!!errors.name}
                disabled={saving}
                maxLength={140}
                autoComplete="off"
                data-autofocus
              />
            </Field>

            <Field
              label={bs.form.year}
              required
              error={errors.year}
              htmlFor="budget-year-field"
            >
              {isEdit ? (
                <Input
                  id="budget-year-field"
                  value={yearValue}
                  disabled
                  dir="ltr"
                  className="num text-start"
                />
              ) : (
                <Select
                  id="budget-year-field"
                  value={yearValue}
                  onChange={(e) => {
                    setYearValue(e.target.value)
                    clearError('year')
                  }}
                  invalid={!!errors.year}
                  disabled={saving}
                >
                  {yearChoicesWithCurrent.map((y) => (
                    <option key={y} value={String(y)}>
                      {y}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              label={bs.form.note}
              error={errors.note}
              htmlFor="budget-note"
              className="sm:col-span-2"
            >
              <Textarea
                id="budget-note"
                value={note}
                onChange={(e) => {
                  setNote(e.target.value)
                  clearError('note')
                }}
                placeholder={bs.form.notePlaceholder}
                invalid={!!errors.note}
                disabled={saving}
                rows={2}
                maxLength={1020}
              />
            </Field>
          </div>
        </section>

        <section>
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0">
              <SectionTitle>{bs.form.linesTitle}</SectionTitle>
              <p className="mt-0 text-[11.5px] leading-5 text-muted">
                {bs.form.linesHint}
              </p>
            </div>
            <div className="w-full sm:w-64">
              <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={bs.form.filterPlaceholder}
                aria-label={bs.form.filterPlaceholder}
                leading={<Search className="size-4" />}
                autoComplete="off"
                disabled={saving}
              />
            </div>
          </div>

          {!isEdit && accountsLoading && accountRows.length === 0 ? (
            <div className="space-y-2 rounded-2xl border border-line p-3">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-10 animate-pulse rounded-xl bg-surface-2/60"
                />
              ))}
            </div>
          ) : accountRows.length === 0 ? (
            <InlineAlert tone="warning">{bs.form.noAccounts}</InlineAlert>
          ) : (
            <div className="thin-scroll max-h-[380px] overflow-y-auto overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[560px] text-start text-sm">
                <thead>
                  <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                    <th
                      scope="col"
                      className="sticky top-0 z-10 whitespace-nowrap bg-surface-2 px-3 py-2.5 text-start font-medium"
                    >
                      {bs.table.thAccount}
                    </th>
                    <th
                      scope="col"
                      className="sticky top-0 z-10 whitespace-nowrap bg-surface-2 px-3 py-2.5 text-start font-medium"
                    >
                      {bs.table.thType}
                    </th>
                    <th
                      scope="col"
                      className="sticky top-0 z-10 whitespace-nowrap bg-surface-2 px-3 py-2.5 text-end font-medium"
                    >
                      {bs.form.amount}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr className="border-t border-line/70">
                      <td
                        colSpan={3}
                        className="px-3 py-8 text-center text-[12px] text-muted"
                      >
                        {bs.form.noAccountsMatch}
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map((row) => {
                      const amountKey = `amount-${row.accountId}`
                      const amountError = errors[amountKey]
                      return (
                        <tr
                          key={row.accountId}
                          className="border-t border-line/70 align-middle"
                        >
                          <td className="px-3 py-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                                {row.code}
                              </span>
                              <span className="text-[12.5px] text-ink">
                                {localizedPair(row, lang)}
                              </span>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <Badge tone={row.type === 'revenue' ? 'success' : 'danger'}>
                              {bs.types[row.type]}
                            </Badge>
                          </td>
                          <td className="px-3 py-2.5">
                            <Input
                              value={amounts[row.accountId] ?? ''}
                              onChange={(e) => {
                                const value = e.target.value
                                setAmounts((prev) => ({
                                  ...prev,
                                  [row.accountId]: value,
                                }))
                                clearError(amountKey)
                              }}
                              placeholder="0.00"
                              inputMode="decimal"
                              dir="ltr"
                              className="num min-w-[140px] text-start"
                              leading={
                                <span className="text-[12px] font-medium text-muted">
                                  $
                                </span>
                              }
                              invalid={!!amountError}
                              disabled={saving}
                              aria-label={`${row.code} — ${localizedPair(row, lang)}`}
                              autoComplete="off"
                            />
                            {amountError ? (
                              <p className="mt-1 text-[11px] text-danger">{amountError}</p>
                            ) : null}
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-surface-2/50 px-3.5 py-3">
            <span className="text-[12px] font-medium text-muted">
              {bs.form.totalPlanned}
            </span>
            <span className="num font-display text-[16px] font-semibold text-ink">
              {formatUsd(totalPlanned, lang)}
            </span>
          </div>
        </section>
      </form>
    </Modal>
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
  success: '#0f6b4a',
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

function tdPrint(html: string, align: 'start' | 'end' = 'start', extra = ''): string {
  return `<td style="padding:6px 8px;border:1px solid ${PRINT_COLORS.light};font-size:11px;vertical-align:top;text-align:${align};${extra}">${html}</td>`
}

function buildBudgetPrintHtml(
  budget: BudgetDto,
  options: { shopName: string; lang: Lang; bs: BudgetsStrings },
): string {
  const { shopName, lang, bs } = options
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const money = (cents: number) => escapeHtml(formatUsd(cents, lang))
  const align: 'end' = 'end'
  const metaAlign: 'start' | 'end' = lang === 'ar' ? 'end' : 'start'

  const totalBudget = budget.totalBudgetUsdCents
  const totalActual = budget.totalActualUsdCents
  const totalVariance = totalActual - totalBudget
  const totalUtilizationBp =
    totalBudget > 0 ? Math.round((totalActual / totalBudget) * 10000) : null

  const bodyRows = budget.lines
    .map((line) => {
      const name = localizedPair(
        { nameAr: line.nameAr, nameEn: line.nameEn },
        lang,
      )
      const zero = line.varianceUsdCents === 0
      const favorable =
        line.type === 'revenue'
          ? line.varianceUsdCents > 0
          : line.varianceUsdCents < 0
      const varianceColor = zero
        ? PRINT_COLORS.deep
        : favorable
          ? PRINT_COLORS.success
          : PRINT_COLORS.danger
      return (
        '<tr>' +
        tdPrint(
          `<span style="font-weight:600;">${escapeHtml(line.code)}</span> — ${escapeHtml(name)}`,
          'start',
        ) +
        tdPrint(escapeHtml(bs.types[line.type]), 'start') +
        tdPrint(money(line.amountUsdCents), align) +
        tdPrint(money(line.actualUsdCents), align) +
        tdPrint(money(line.varianceUsdCents), align, `font-weight:700;color:${varianceColor};`) +
        tdPrint(
          line.utilizationBp === null
            ? '—'
            : escapeHtml(formatPercentBp(line.utilizationBp, 1, lang)),
          align,
        ) +
        '</tr>'
      )
    })
    .join('')

  const totalsRow =
    '<tr>' +
    tdPrint(
      escapeHtml(bs.print.totals),
      'start',
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    tdPrint('', 'start', `background:${PRINT_COLORS.tint};`) +
    tdPrint(
      money(totalBudget),
      align,
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    tdPrint(
      money(totalActual),
      align,
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    tdPrint(
      money(totalVariance),
      align,
      `font-weight:700;background:${PRINT_COLORS.tint};color:${
        totalVariance === 0
          ? PRINT_COLORS.deep
          : totalVariance > 0
            ? PRINT_COLORS.success
            : PRINT_COLORS.danger
      };`,
    ) +
    tdPrint(
      totalUtilizationBp === null
        ? '—'
        : escapeHtml(formatPercentBp(totalUtilizationBp, 1, lang)),
      align,
      `font-weight:700;background:${PRINT_COLORS.tint};`,
    ) +
    '</tr>'

  return (
    `<div dir="${dir}" style="font-family:${PRINT_FONT};color:${PRINT_COLORS.navy};">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:2px solid ${PRINT_COLORS.deep};padding-bottom:10px;">` +
    `<div>` +
    `<div style="font-size:16px;font-weight:700;">${escapeHtml(shopName)}</div>` +
    `<div style="font-size:13px;font-weight:600;color:${PRINT_COLORS.deep};margin-top:2px;">${escapeHtml(bs.print.title)}</div>` +
    `<div style="font-size:11.5px;color:${PRINT_COLORS.deep};margin-top:3px;">${escapeHtml(budget.name)} — ${escapeHtml(fill(bs.print.subtitle, { year: budget.fiscalYear }))}</div>` +
    (budget.note
      ? `<div style="font-size:10.5px;color:${PRINT_COLORS.mid};margin-top:2px;">${escapeHtml(budget.note)}</div>`
      : '') +
    `</div>` +
    `<div style="text-align:${metaAlign};font-size:10.5px;color:${PRINT_COLORS.mid};line-height:1.7;">` +
    `<div>${escapeHtml(bs.form.year)}: ${escapeHtml(budget.fiscalYear)}</div>` +
    `<div>${escapeHtml(bs.print.printedAt)}: ${escapeHtml(printedAtText(lang))}</div>` +
    `</div>` +
    `</div>` +
    `<table style="width:100%;border-collapse:collapse;margin-top:10px;">` +
    `<thead><tr>` +
    thPrint(bs.print.account, 'start') +
    thPrint(bs.print.type, 'start') +
    thPrint(bs.print.budget, align) +
    thPrint(bs.print.actual, align) +
    thPrint(bs.print.variance, align) +
    thPrint(bs.print.utilization, align) +
    `</tr></thead>` +
    `<tbody>${bodyRows}</tbody>` +
    `<tfoot>${totalsRow}</tfoot>` +
    `</table>` +
    `<div style="margin-top:8px;font-size:10px;color:${PRINT_COLORS.mid};">${escapeHtml(bs.table.varianceHint)}</div>` +
    `<div style="margin-top:3px;font-size:10px;color:${PRINT_COLORS.mid};">${escapeHtml(formatBusinessDate(todayIso(), lang))}</div>` +
    `</div>`
  )
}

export default BudgetsTab

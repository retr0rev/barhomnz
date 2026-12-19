import { useMemo, useState, type FormEvent } from 'react'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  Banknote,
  CheckCircle2,
  Clock,
  Landmark,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type ChequeDirection,
  type ChequeDto,
  type ChequeStatus,
  type ChequeStatusInput,
} from '../../lib/api'
import { formatBusinessDate, formatMoney, formatNumber } from '../../lib/format'
import { useDebouncedValue } from '../../lib/hooks'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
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
} from '../kit'
import { ChequeModal } from './ChequeModal'
import {
  accountingErrorText,
  CHEQUE_STATUS_TONE,
  formatUsd,
  isIsoDate,
  LoadErrorCard,
  RefreshErrorBanner,
  TableSkeleton,
  todayIso,
  useAsyncData,
} from './shared'

const DIRECTIONS: readonly ChequeDirection[] = ['incoming', 'outgoing']
const STATUSES: readonly ChequeStatus[] = [
  'pending',
  'deposited',
  'cleared',
  'bounced',
  'cancelled',
]

interface TransitionDef {
  to: ChequeStatus
  icon: LucideIcon
  className?: string
}

const TRANSITIONS: Record<ChequeStatus, TransitionDef[]> = {
  pending: [
    { to: 'deposited', icon: Landmark, className: 'text-brand' },
    { to: 'cleared', icon: CheckCircle2, className: 'text-success' },
    { to: 'bounced', icon: Undo2, className: 'text-danger hover:bg-danger-soft' },
    { to: 'cancelled', icon: Ban, className: 'text-danger hover:bg-danger-soft' },
  ],
  deposited: [
    { to: 'cleared', icon: CheckCircle2, className: 'text-success' },
    { to: 'bounced', icon: Undo2, className: 'text-danger hover:bg-danger-soft' },
    { to: 'pending', icon: Clock },
    { to: 'cancelled', icon: Ban, className: 'text-danger hover:bg-danger-soft' },
  ],
  cleared: [
    { to: 'bounced', icon: Undo2, className: 'text-danger hover:bg-danger-soft' },
  ],
  bounced: [
    { to: 'pending', icon: Clock },
    { to: 'deposited', icon: Landmark, className: 'text-brand' },
    { to: 'cancelled', icon: Ban, className: 'text-danger hover:bg-danger-soft' },
  ],
  cancelled: [],
}

export function ChequesTab({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)

  const [directionFilter, setDirectionFilter] = useState<'all' | ChequeDirection>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | ChequeStatus>('all')
  const [overdueOnly, setOverdueOnly] = useState(false)
  const [q, setQ] = useState('')
  const debouncedQ = useDebouncedValue(q, 300)
  const [refreshTick, setRefreshTick] = useState(0)

  const listState = useAsyncData<ChequeDto[]>(
    () =>
      accountingApi.cheques.list({
        direction: directionFilter === 'all' ? undefined : directionFilter,
        status: statusFilter === 'all' ? undefined : statusFilter,
        q: debouncedQ.trim() || undefined,
        overdue: overdueOnly ? true : undefined,
      }),
    [directionFilter, statusFilter, debouncedQ, overdueOnly, refreshTick],
  )
  const allState = useAsyncData<ChequeDto[]>(
    () => accountingApi.cheques.list(),
    [refreshTick],
  )

  const cheques = useMemo(() => listState.data ?? [], [listState.data])
  const summaryRows = useMemo(
    () => allState.data ?? listState.data ?? [],
    [allState.data, listState.data],
  )
  const summary = useMemo(() => {
    let incoming = 0
    let outgoing = 0
    let overdue = 0
    for (const c of summaryRows) {
      if (c.status === 'pending' || c.status === 'deposited') {
        if (c.direction === 'incoming') incoming += c.amountUsdCents
        else outgoing += c.amountUsdCents
      }
      if (c.isOverdue) overdue += 1
    }
    return { incoming, outgoing, overdue }
  }, [summaryRows])

  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; cheque: ChequeDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<ChequeDto | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [transitionTarget, setTransitionTarget] = useState<{
    cheque: ChequeDto
    to: ChequeStatus
  } | null>(null)

  const loading = listState.loading
  const showSkeleton = loading && listState.data === null
  const fatalError = listState.error !== null && listState.data === null

  const filtersActive =
    directionFilter !== 'all' || statusFilter !== 'all' || overdueOnly || q.trim() !== ''

  function refreshAll() {
    setRefreshTick((tick) => tick + 1)
  }

  function clearFilters() {
    setDirectionFilter('all')
    setStatusFilter('all')
    setOverdueOnly(false)
    setQ('')
  }

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await accountingApi.cheques.remove(deleteTarget.id)
      toast.success(fill(s.cheques.toasts.deleted, { no: deleteTarget.chequeNo }))
      setDeleteTarget(null)
      refreshAll()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-4">
      {listState.error !== null && listState.data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(listState.error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void listState.reload()}
        />
      ) : null}

      {/* Summary */}
      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard
          label={s.cheques.summaryIncoming}
          value={formatUsd(summary.incoming, lang)}
          icon={<ArrowDownLeft className="size-5" />}
          tone="brand"
          hint={s.cheques.summaryOpenHint}
          loading={allState.loading && allState.data === null}
        />
        <StatCard
          label={s.cheques.summaryOutgoing}
          value={formatUsd(summary.outgoing, lang)}
          icon={<ArrowUpRight className="size-5" />}
          tone="accent"
          hint={s.cheques.summaryOpenHint}
          loading={allState.loading && allState.data === null}
        />
        <StatCard
          label={s.cheques.summaryOverdue}
          value={formatNumber(summary.overdue, 0, 0, lang)}
          icon={<TriangleAlert className="size-5" />}
          tone={summary.overdue > 0 ? 'danger' : 'warning'}
          hint={s.cheques.summaryOverdueHint}
          loading={allState.loading && allState.data === null}
        />
      </div>

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {s.tabs.cheques}
              </h2>
              <Badge tone="neutral" className="num">
                {showSkeleton ? '…' : formatNumber(cheques.length, 0, 0, lang)}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={s.cheques.searchPlaceholder}
                aria-label={s.cheques.searchAria}
                leading={<Search className="size-4" />}
                trailing={
                  q ? (
                    <button
                      type="button"
                      onClick={() => setQ('')}
                      aria-label={s.common.clear}
                      title={s.common.clear}
                      className="rounded p-0.5 text-muted transition hover:text-ink"
                    >
                      <X className="size-3.5" />
                    </button>
                  ) : undefined
                }
                wrapperClassName="w-full sm:w-72"
                autoComplete="off"
              />
              <Button
                variant="secondary"
                size="icon"
                aria-label={s.cheques.refreshAria}
                title={s.common.refresh}
                onClick={refreshAll}
              >
                <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
              </Button>
              {canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {s.cheques.newCheque}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={s.cheques.directionFilter} htmlFor="cheque-filter-direction">
              <Select
                id="cheque-filter-direction"
                value={directionFilter}
                onChange={(e) =>
                  setDirectionFilter(e.target.value as 'all' | ChequeDirection)
                }
              >
                <option value="all">{s.cheques.directionAll}</option>
                {DIRECTIONS.map((d) => (
                  <option key={d} value={d}>
                    {s.cheques.direction[d]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={s.cheques.statusFilter} htmlFor="cheque-filter-status">
              <Select
                id="cheque-filter-status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | ChequeStatus)}
              >
                <option value="all">{s.cheques.statusAll}</option>
                {STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {s.cheques.status[st]}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex items-end gap-2">
              <Button
                variant={overdueOnly ? 'soft' : 'secondary'}
                aria-pressed={overdueOnly}
                aria-label={s.cheques.overdueOnlyAria}
                icon={<TriangleAlert className="size-4" />}
                onClick={() => setOverdueOnly((value) => !value)}
                className="w-full sm:w-auto"
              >
                {s.cheques.overdueOnly}
              </Button>
            </div>
            <div className="flex items-end justify-start lg:justify-end">
              <Button
                variant="ghost"
                size="sm"
                onClick={clearFilters}
                disabled={!filtersActive}
                className="text-muted"
              >
                {s.journal.clearFilters}
              </Button>
            </div>
          </div>
        </div>

        {showSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1180px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={6} cols={8} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={s.cheques.loadErrorTitle}
              description={accountingErrorText(
                listState.error,
                s,
                s.cheques.loadErrorDescription,
              )}
              retryLabel={s.common.retry}
              onRetry={() => void listState.reload()}
            />
          </div>
        ) : listState.data === null ? null : cheques.length === 0 ? (
          filtersActive ? (
            <EmptyState
              icon={<Search className="size-6" />}
              title={s.cheques.noMatchTitle}
              description={s.cheques.noMatchDescription}
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  {s.journal.clearFilters}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<Banknote className="size-6" />}
              title={s.cheques.emptyTitle}
              description={s.cheques.emptyDescription}
              action={
                canManage ? (
                  <Button
                    icon={<Plus className="size-4" />}
                    onClick={() => setModal({ mode: 'create' })}
                  >
                    {s.cheques.newCheque}
                  </Button>
                ) : undefined
              }
            />
          )
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1180px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {s.cheques.thChequeNo}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.cheques.thDirection}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.cheques.thParty}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.cheques.thBank}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.cheques.thAmount}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.cheques.thDueDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.cheques.thIssueDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.cheques.thStatus}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {s.cheques.thActions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {cheques.map((c) => {
                  const editable = c.status === 'pending' || c.status === 'deposited'
                  const partyTypeLabel =
                    c.partyType === 'customer'
                      ? s.partyTypes.customer
                      : c.partyType === 'supplier'
                        ? s.partyTypes.supplier
                        : s.partyTypes.other
                  return (
                    <tr
                      key={c.id}
                      className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                    >
                      <td className="px-4 py-3.5 align-top">
                        <p className="num text-[12.5px] font-semibold text-ink">
                          {c.chequeNo}
                        </p>
                        {c.reference ? (
                          <p className="mt-0.5 max-w-[160px] truncate text-[11px] text-muted">
                            {fill(s.cheques.refLabel, { ref: c.reference })}
                          </p>
                        ) : null}
                        {c.notes ? (
                          <p
                            className="mt-0.5 max-w-[180px] truncate text-[11px] text-muted"
                            title={c.notes}
                          >
                            {c.notes}
                          </p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-top">
                        <Badge tone={c.direction === 'incoming' ? 'brand' : 'accent'} dot>
                          {s.cheques.direction[c.direction]}
                        </Badge>
                      </td>
                      <td className="px-3 py-3.5 align-top">
                        <p className="max-w-[180px] truncate text-[12.5px] font-medium text-ink">
                          {c.partyName}
                        </p>
                        <p className="mt-0.5 text-[11px] text-muted">{partyTypeLabel}</p>
                      </td>
                      <td className="px-3 py-3.5 align-top">
                        <p className="max-w-[160px] truncate text-[12px] text-ink">
                          {c.bankName || '—'}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 text-end align-top">
                        <p className="num text-[12.5px] font-semibold text-ink">
                          {formatMoney(c.amountMinor, c.currency, lang)}
                        </p>
                        {c.currency !== 'USD' ? (
                          <p className="num mt-0.5 text-[11px] text-muted">
                            {fill(s.cheques.usdEquivalent, {
                              amount: formatMoney(c.amountUsdCents, 'USD', lang),
                            })}
                          </p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-top">
                        <p className="num text-[12px] text-ink">
                          {formatBusinessDate(c.dueDate, lang)}
                        </p>
                        {c.isOverdue ? (
                          <Badge tone="danger" dot className="mt-1">
                            {s.cheques.overdueBadge}
                          </Badge>
                        ) : null}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 align-top text-[12px] text-muted">
                        {c.issueDate ? formatBusinessDate(c.issueDate, lang) : '—'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-top">
                        <Badge tone={CHEQUE_STATUS_TONE[c.status]} dot>
                          {s.cheques.status[c.status]}
                        </Badge>
                        {c.clearedAt ? (
                          <p className="num mt-1 text-[11px] text-muted">
                            {fill(s.cheques.clearedAt, {
                              date: formatBusinessDate(c.clearedAt.slice(0, 10), lang),
                            })}
                          </p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-end align-top">
                        {canManage ? (
                          <div className="flex flex-wrap items-center justify-end gap-0.5">
                            {TRANSITIONS[c.status].map((transition) => {
                              const label = fill(s.cheques.actionAria, {
                                no: c.chequeNo,
                                status: s.cheques.status[transition.to],
                              })
                              const Icon = transition.icon
                              return (
                                <Button
                                  key={transition.to}
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={label}
                                  title={label}
                                  onClick={() =>
                                    setTransitionTarget({ cheque: c, to: transition.to })
                                  }
                                  className={transition.className}
                                >
                                  <Icon className="size-4" />
                                </Button>
                              )
                            })}
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.cheques.editAria, { no: c.chequeNo })}
                              title={
                                editable
                                  ? fill(s.cheques.editAria, { no: c.chequeNo })
                                  : s.cheques.editDisabledHint
                              }
                              disabled={!editable}
                              onClick={() => setModal({ mode: 'edit', cheque: c })}
                            >
                              <Pencil className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.cheques.deleteAria, { no: c.chequeNo })}
                              title={
                                editable
                                  ? fill(s.cheques.deleteAria, { no: c.chequeNo })
                                  : s.cheques.deleteDisabledHint
                              }
                              disabled={!editable}
                              onClick={() => setDeleteTarget(c)}
                              className="text-danger hover:bg-danger-soft"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        ) : (
                          <span className="text-[12px] text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {modal ? (
        <ChequeModal
          key={modal.mode === 'edit' ? `edit-${modal.cheque.id}` : 'create'}
          mode={modal.mode}
          cheque={modal.mode === 'edit' ? modal.cheque : null}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null)
            refreshAll()
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.cheques.deleteDialog.title}
        confirmLabel={s.cheques.deleteDialog.confirm}
        cancelLabel={s.cheques.deleteDialog.cancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2">
            <p className="font-medium text-ink">
              {fill(s.cheques.deleteDialog.message, {
                no: deleteTarget.chequeNo,
                party: deleteTarget.partyName,
              })}
            </p>
            <p className="text-[12.5px] leading-6 text-muted">
              {s.cheques.deleteDialog.warning}
            </p>
          </div>
        ) : null}
      </ConfirmDialog>

      {transitionTarget ? (
        <ChequeTransitionModal
          key={`${transitionTarget.cheque.id}-${transitionTarget.to}`}
          cheque={transitionTarget.cheque}
          to={transitionTarget.to}
          onClose={() => setTransitionTarget(null)}
          onDone={() => {
            setTransitionTarget(null)
            refreshAll()
          }}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Status transition confirm modal                                            */
/* -------------------------------------------------------------------------- */

function ChequeTransitionModal({
  cheque,
  to,
  onClose,
  onDone,
}: {
  cheque: ChequeDto
  to: ChequeStatus
  onClose: () => void
  onDone: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = todayIso()
  const needsDate = to === 'cleared' || (to === 'bounced' && cheque.status === 'cleared')

  const [date, setDate] = useState(today)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  function handleClose() {
    if (saving) return
    onClose()
  }

  const title =
    to === 'cleared'
      ? s.cheques.transitionDialog.titleCleared
      : to === 'bounced'
        ? s.cheques.transitionDialog.titleBounced
        : to === 'cancelled'
          ? s.cheques.transitionDialog.titleCancelled
          : to === 'deposited'
            ? s.cheques.transitionDialog.titleDeposited
            : s.cheques.transitionDialog.titlePending

  const description =
    to === 'cleared'
      ? fill(
          cheque.direction === 'incoming'
            ? s.cheques.transitionDialog.descClearedIncoming
            : s.cheques.transitionDialog.descClearedOutgoing,
          { no: cheque.chequeNo },
        )
      : to === 'bounced'
        ? fill(
            cheque.status === 'cleared'
              ? s.cheques.transitionDialog.descBouncedFromCleared
              : s.cheques.transitionDialog.descBounced,
            { no: cheque.chequeNo },
          )
        : to === 'cancelled'
          ? fill(s.cheques.transitionDialog.descCancelled, { no: cheque.chequeNo })
          : to === 'deposited'
            ? fill(s.cheques.transitionDialog.descDeposited, { no: cheque.chequeNo })
            : fill(s.cheques.transitionDialog.descPending, { no: cheque.chequeNo })

  const dangerTone = to === 'bounced' || to === 'cancelled'

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    let trimmedDate = ''
    if (needsDate) {
      trimmedDate = date.trim()
      const next: Record<string, string> = {}
      if (!trimmedDate) next.date = s.cheques.transitionDialog.errors.dateRequired
      else if (!isIsoDate(trimmedDate)) {
        next.date = s.cheques.transitionDialog.errors.dateInvalid
      } else if (trimmedDate > today) {
        next.date = s.cheques.transitionDialog.errors.dateFuture
      }
      if (Object.keys(next).length > 0) {
        setErrors(next)
        return
      }
    }
    setErrors({})
    setSaving(true)
    try {
      const input: ChequeStatusInput = needsDate
        ? { status: to, date: trimmedDate }
        : { status: to }
      const updated = await accountingApi.cheques.setStatus(cheque.id, input)
      if (to === 'cleared') {
        toast.success(fill(s.cheques.toasts.statusChangedCleared, { no: updated.chequeNo }))
      } else if (to === 'bounced') {
        toast.success(
          fill(s.cheques.toasts.statusChangedBounced, { no: updated.chequeNo }),
        )
      } else {
        toast.success(
          fill(s.cheques.toasts.statusChanged, {
            no: updated.chequeNo,
            status: s.cheques.status[to],
          }),
        )
      }
      onDone()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'cheque-transition-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="sm"
      dismissible={!saving}
      title={title}
      description={description}
      icon={
        to === 'cleared' ? (
          <CheckCircle2 className="size-5" />
        ) : to === 'deposited' ? (
          <Landmark className="size-5" />
        ) : to === 'pending' ? (
          <Clock className="size-5" />
        ) : to === 'bounced' ? (
          <Undo2 className="size-5" />
        ) : (
          <Ban className="size-5" />
        )
      }
      closeLabel={s.cheques.transitionDialog.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.cheques.transitionDialog.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant={dangerTone ? 'danger' : 'primary'}
            loading={saving}
          >
            {s.cheques.transitionDialog.confirm}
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
        {needsDate ? (
          <Field
            label={s.cheques.transitionDialog.date}
            required
            error={errors.date}
            hint={s.cheques.transitionDialog.dateHint}
            htmlFor="cheque-transition-date"
          >
            <Input
              id="cheque-transition-date"
              type="date"
              value={date}
              max={today}
              onChange={(e) => {
                setDate(e.target.value)
                setErrors((prev) => ({ ...prev, date: undefined }))
              }}
              invalid={!!errors.date}
              disabled={saving}
              dir="ltr"
              className="num text-start"
              data-autofocus
            />
          </Field>
        ) : null}
      </form>
    </Modal>
  )
}

export default ChequesTab

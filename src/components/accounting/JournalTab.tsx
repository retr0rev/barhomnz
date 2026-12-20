import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  NotebookPen,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type JournalEntryDto,
  type JournalEntryListResponse,
} from '../../lib/api'
import { formatBusinessDate, formatDateTime } from '../../lib/format'
import { useDebouncedValue } from '../../lib/hooks'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import costCentersStrings from '../../i18n/v2/costCenters'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Skeleton,
  Textarea,
} from '../kit'
import { JournalEntryModal } from './JournalEntryModal'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isIsoDate,
  linePartyText,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  sourceTypeLabel,
  TableSkeleton,
  todayIso,
  useAsyncData,
} from './shared'

const PAGE_SIZE = 100

const SOURCE_FILTER_KEYS = [
  'manual',
  'sale',
  'refund',
  'purchase',
  'purchase_return',
  'supplier_payment',
  'expense',
  'cash_movement',
  'inventory_adjustment',
  'cheque_cleared',
  'fixed_asset',
  'fixed_asset_depreciation',
  'opening_balance',
  'receipt_voucher',
  'payment_voucher',
  'opening_entry',
  'closing_entry',
] as const

export function JournalTab({
  canManage,
  quickQuery,
  onQuickQueryConsumed,
}: {
  canManage: boolean
  quickQuery?: string
  onQuickQueryConsumed?: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)

  const accountsState = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: 'all' }),
    [],
  )
  const accounts = useMemo(() => accountsState.data ?? [], [accountsState.data])

  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [sourceType, setSourceType] = useState('all')
  const [accountId, setAccountId] = useState('')
  const [q, setQ] = useState(() => quickQuery ?? '')
  const debouncedQ = useDebouncedValue(q, 300)
  const [page, setPage] = useState(0)

  // Party "view entries" navigation arrives as a quick query prop.
  useEffect(() => {
    if (quickQuery === undefined || quickQuery === '') return
    setQ(quickQuery)
    setPage(0)
    onQuickQueryConsumed?.()
  }, [quickQuery, onQuickQueryConsumed])

  useEffect(() => {
    setPage(0)
  }, [debouncedQ])

  const rangeInvalid = from !== '' && to !== '' && from > to

  const { data, loading, error, reload } = useAsyncData<JournalEntryListResponse | null>(
    async () => {
      if (rangeInvalid) return null
      const parsedAccount = accountId === '' ? undefined : Number(accountId)
      return accountingApi.journal.list({
        from: from || undefined,
        to: to || undefined,
        sourceType: sourceType === 'all' ? undefined : sourceType,
        accountId:
          parsedAccount !== undefined && Number.isSafeInteger(parsedAccount) && parsedAccount > 0
            ? parsedAccount
            : undefined,
        q: debouncedQ.trim() || undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      })
    },
    [rangeInvalid, from, to, sourceType, accountId, debouncedQ, page],
  )

  const [entryModalOpen, setEntryModalOpen] = useState(false)

  // Detail modal state
  const [detailId, setDetailId] = useState<number | null>(null)
  const [detail, setDetail] = useState<JournalEntryDto | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<unknown>(null)
  const detailVersion = useRef(0)

  const loadDetail = useCallback(async (id: number) => {
    const version = ++detailVersion.current
    setDetailLoading(true)
    setDetailError(null)
    try {
      const entry = await accountingApi.journal.get(id)
      if (version === detailVersion.current) {
        setDetail(entry)
        setDetailLoading(false)
      }
    } catch (err) {
      if (version === detailVersion.current) {
        setDetailError(err)
        setDetailLoading(false)
      }
    }
  }, [])

  function openDetail(id: number) {
    setDetailId(id)
    setDetail(null)
    setDetailError(null)
    void loadDetail(id)
  }

  function closeDetail() {
    detailVersion.current++
    setDetailId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
  }

  const [reverseTarget, setReverseTarget] = useState<JournalEntryDto | null>(null)

  function clearFilters() {
    setFrom('')
    setTo('')
    setSourceType('all')
    setAccountId('')
    setQ('')
    setPage(0)
  }

  const filtersActive =
    from !== '' ||
    to !== '' ||
    sourceType !== 'all' ||
    accountId !== '' ||
    q.trim() !== ''

  const entries = data?.entries ?? []
  const total = data?.total ?? 0
  const showInitialSkeleton = loading && data === null && !rangeInvalid
  const fatalError = error !== null && data === null && !rangeInvalid

  const firstIndex = total === 0 ? 0 : (data?.offset ?? 0) + 1
  const lastIndex =
    data === null ? 0 : Math.min(data.offset + data.entries.length, total)
  const hasPrev = page > 0 && !loading
  const hasNext =
    data !== null && data.offset + data.entries.length < data.total && !loading

  return (
    <div className="space-y-4">
      {error !== null && data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {s.tabs.journal}
              </h2>
              {data !== null ? (
                <Badge tone="neutral" className="num">
                  {total}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="icon"
                aria-label={s.common.refresh}
                title={s.common.refresh}
                onClick={() => void reload()}
              >
                <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
              </Button>
              {canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setEntryModalOpen(true)}
                >
                  {s.journal.newEntry}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
            <Field label={s.journal.from} htmlFor="journal-from" className="lg:col-span-2">
              <Input
                id="journal-from"
                type="date"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value)
                  setPage(0)
                }}
                invalid={rangeInvalid}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field label={s.journal.to} htmlFor="journal-to" className="lg:col-span-2">
              <Input
                id="journal-to"
                type="date"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value)
                  setPage(0)
                }}
                invalid={rangeInvalid}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field
              label={s.journal.sourceType}
              htmlFor="journal-source"
              className="lg:col-span-2"
            >
              <Select
                id="journal-source"
                value={sourceType}
                onChange={(e) => {
                  setSourceType(e.target.value)
                  setPage(0)
                }}
              >
                <option value="all">{s.journal.sourceAll}</option>
                {SOURCE_FILTER_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {s.sourceTypes[key]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={s.journal.accountFilter}
              htmlFor="journal-account"
              className="lg:col-span-2"
            >
              <Select
                id="journal-account"
                value={accountId}
                onChange={(e) => {
                  setAccountId(e.target.value)
                  setPage(0)
                }}
              >
                <option value="">{s.journal.accountAll}</option>
                {accounts.map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.code} — {localizedPair(a, lang)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={s.common.search} htmlFor="journal-search" className="lg:col-span-4">
              <Input
                id="journal-search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={s.journal.searchPlaceholder}
                aria-label={s.journal.searchAria}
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
                autoComplete="off"
              />
            </Field>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {rangeInvalid ? (
              <InlineAlert tone="danger" className="w-full">
                {s.journal.invalidRange}
              </InlineAlert>
            ) : (
              <span className="text-[11.5px] text-muted">{s.journal.filtersTitle}</span>
            )}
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

        {rangeInvalid ? (
          <div className="px-4 py-10 text-center text-[12.5px] text-muted sm:px-5">
            {s.journal.invalidRange}
          </div>
        ) : showInitialSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1020px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={7} cols={7} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={s.journal.loadErrorTitle}
              description={accountingErrorText(error, s, s.journal.loadErrorDescription)}
              retryLabel={s.common.retry}
              onRetry={() => void reload()}
            />
          </div>
        ) : data === null ? null : entries.length === 0 ? (
          filtersActive ? (
            <EmptyState
              icon={<Search className="size-6" />}
              title={s.journal.emptyTitle}
              description={s.journal.emptyDescription}
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  {s.journal.clearFilters}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<NotebookPen className="size-6" />}
              title={s.journal.noEntriesTitle}
              description={s.journal.noEntriesDescription}
              action={
                canManage ? (
                  <Button
                    icon={<Plus className="size-4" />}
                    onClick={() => setEntryModalOpen(true)}
                  >
                    {s.journal.emptyCta}
                  </Button>
                ) : undefined
              }
            />
          )
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1020px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {s.journal.thEntryNo}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.journal.thDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.journal.thDescription}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.journal.thSource}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.journal.thDebit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.journal.thCredit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.journal.thStatus}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {s.journal.thActions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr
                    key={entry.id}
                    onClick={() => openDetail(entry.id)}
                    className="cursor-pointer border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                  >
                    <td className="whitespace-nowrap px-4 py-3.5 align-middle">
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          openDetail(entry.id)
                        }}
                        aria-label={fill(s.journal.openAria, { entryNo: entry.entryNo })}
                        className="num rounded text-[12.5px] font-semibold text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {entry.entryNo}
                      </button>
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3.5 align-middle text-[12px] text-muted">
                      {formatBusinessDate(entry.entryDate, lang)}
                    </td>
                    <td className="px-3 py-3.5 align-middle">
                      <p
                        className={
                          'max-w-[320px] truncate text-[12.5px] text-ink ' +
                          (entry.voided ? 'line-through opacity-70' : '')
                        }
                        title={entry.description}
                      >
                        {entry.description}
                      </p>
                      {entry.sourceRef ? (
                        <p className="mt-0.5 max-w-[320px] truncate text-[11px] text-muted">
                          {fill(s.journal.sourceRefLabel, { ref: entry.sourceRef })}
                        </p>
                      ) : null}
                      {entry.note ? (
                        <p
                          className="mt-0.5 max-w-[320px] truncate text-[11px] text-muted"
                          title={entry.note}
                        >
                          {entry.note}
                        </p>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3.5 align-middle">
                      <Badge
                        tone={
                          entry.isReversal
                            ? 'warning'
                            : entry.sourceType === null
                              ? 'brand'
                              : 'neutral'
                        }
                      >
                        {sourceTypeLabel(entry.sourceType, s)}
                      </Badge>
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] text-ink">
                      {formatUsd(entry.totalDebitUsdCents, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] text-ink">
                      {formatUsd(entry.totalCreditUsdCents, lang)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3.5 align-middle">
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge tone={entry.sourceType === null ? 'brand' : 'neutral'}>
                          {entry.sourceType === null
                            ? s.journal.manualBadge
                            : s.journal.autoBadge}
                        </Badge>
                        {entry.isReversal ? (
                          <Badge tone="warning">{s.journal.reversalBadge}</Badge>
                        ) : null}
                        {entry.voided ? (
                          <Badge tone="danger">{s.journal.voidedBadge}</Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-end align-middle">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={fill(s.journal.openAria, { entryNo: entry.entryNo })}
                        title={fill(s.journal.openAria, { entryNo: entry.entryNo })}
                        onClick={(ev) => {
                          ev.stopPropagation()
                          openDetail(entry.id)
                        }}
                      >
                        <Eye className="size-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {data !== null && !rangeInvalid ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 sm:px-5"
            aria-label={s.journal.pageAria}
          >
            <p className="num text-[12px] text-muted">
              {total === 0
                ? s.journal.pageInfoEmpty
                : fill(s.journal.pageInfo, {
                    from: firstIndex,
                    to: lastIndex,
                    total,
                  })}
            </p>
            <div className="flex items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                icon={<ChevronLeft className="size-4" />}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={!hasPrev}
              >
                {s.journal.prevPage}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                iconEnd={<ChevronRight className="size-4" />}
                onClick={() => setPage((p) => p + 1)}
                disabled={!hasNext}
              >
                {s.journal.nextPage}
              </Button>
            </div>
          </div>
        ) : null}
      </Card>

      {entryModalOpen ? (
        <JournalEntryModal
          accounts={accounts}
          onClose={() => setEntryModalOpen(false)}
          onSaved={() => {
            setEntryModalOpen(false)
            setPage(0)
            void reload()
          }}
        />
      ) : null}

      {detailId !== null ? (
        <JournalDetailModal
          entry={detail}
          loading={detailLoading}
          error={detailError}
          canManage={canManage}
          onClose={closeDetail}
          onRetry={() => void loadDetail(detailId)}
          onRequestReverse={(entry) => setReverseTarget(entry)}
        />
      ) : null}

      {reverseTarget ? (
        <ReverseEntryModal
          entry={reverseTarget}
          onClose={() => setReverseTarget(null)}
          onReversed={() => {
            setReverseTarget(null)
            void reload()
            if (detailId !== null) void loadDetail(detailId)
          }}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Detail modal                                                               */
/* -------------------------------------------------------------------------- */

function JournalDetailModal({
  entry,
  loading,
  error,
  canManage,
  onClose,
  onRetry,
  onRequestReverse,
}: {
  entry: JournalEntryDto | null
  loading: boolean
  error: unknown
  canManage: boolean
  onClose: () => void
  onRetry: () => void
  onRequestReverse: (entry: JournalEntryDto) => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)

  const canReverse =
    entry !== null &&
    canManage &&
    entry.sourceType === null &&
    !entry.voided &&
    !entry.isReversal &&
    entry.reversesEntryId === null &&
    entry.voidedByEntryId === null

  const balanced =
    entry !== null &&
    entry.totalDebitUsdCents === entry.totalCreditUsdCents &&
    entry.totalDebitUsdCents > 0

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={s.journalDetail.title}
      description={
        entry
          ? fill(s.journalDetail.description, { entryNo: entry.entryNo })
          : s.journalDetail.loading
      }
      icon={<NotebookPen className="size-5" />}
      closeLabel={s.journalDetail.close}
      footer={
        <>
          {canReverse && entry ? (
            <Button
              variant="danger"
              icon={<RotateCcw className="size-4" />}
              onClick={() => onRequestReverse(entry)}
              className="me-auto"
            >
              {s.journalDetail.reverseAction}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={onClose}>
            {s.journalDetail.close}
          </Button>
        </>
      }
    >
      {loading && entry === null ? (
        <div className="space-y-4" aria-busy="true">
          <div className="grid gap-3 sm:grid-cols-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-14 rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-48 rounded-2xl" />
          <p className="text-center text-[12px] text-muted">{s.journalDetail.loading}</p>
        </div>
      ) : error !== null && entry === null ? (
        <InlineAlert
          tone="danger"
          action={
            <Button variant="ghost" size="sm" onClick={onRetry} className="h-8 text-danger">
              {s.common.retry}
            </Button>
          }
        >
          {accountingErrorText(error, s, s.journalDetail.loadError)}
        </InlineAlert>
      ) : entry === null ? null : (
        <div className="space-y-4">
          {error !== null ? (
            <InlineAlert
              tone="warning"
              action={
                <Button size="sm" variant="ghost" onClick={onRetry} className="h-8">
                  {s.common.retry}
                </Button>
              }
            >
              {accountingErrorText(error, s, s.journalDetail.loadError)}
            </InlineAlert>
          ) : null}

          {entry.voided && entry.voidedByEntryId !== null ? (
            <InlineAlert tone="warning">
              {fill(s.journalDetail.voidedNotice, { id: entry.voidedByEntryId })}
            </InlineAlert>
          ) : null}
          {entry.isReversal && entry.reversesEntryId !== null ? (
            <InlineAlert tone="info">
              {fill(s.journalDetail.reversalNotice, { id: entry.reversesEntryId })}
            </InlineAlert>
          ) : null}

          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.entryNo}</dt>
              <dd className="num mt-0.5 text-[12.5px] font-semibold text-ink">
                {entry.entryNo}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.date}</dt>
              <dd className="num mt-0.5 text-[12.5px] text-ink">
                {formatBusinessDate(entry.entryDate, lang)}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2 sm:col-span-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.descriptionLabel}</dt>
              <dd className="mt-0.5 text-[13px] font-medium text-ink">
                {entry.description}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.source}</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge
                  tone={
                    entry.isReversal
                      ? 'warning'
                      : entry.sourceType === null
                        ? 'brand'
                        : 'neutral'
                  }
                >
                  {sourceTypeLabel(entry.sourceType, s)}
                </Badge>
                {entry.sourceRef ? (
                  <span className="text-[12px] text-ink">
                    {s.journalDetail.sourceRef}: {entry.sourceRef}
                  </span>
                ) : null}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.status}</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge tone={entry.sourceType === null ? 'brand' : 'neutral'}>
                  {entry.sourceType === null ? s.journal.manualBadge : s.journal.autoBadge}
                </Badge>
                {entry.isReversal ? (
                  <Badge tone="warning">{s.journal.reversalBadge}</Badge>
                ) : null}
                {entry.voided ? (
                  <Badge tone="danger">{s.journal.voidedBadge}</Badge>
                ) : null}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.createdBy}</dt>
              <dd className="mt-0.5 text-[12.5px] text-ink">
                {entry.createdBy || s.common.unknown}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
              <dt className="text-[11px] text-muted">{s.journalDetail.createdAt}</dt>
              <dd className="num mt-0.5 text-[12.5px] text-ink">
                {formatDateTime(entry.createdAt, lang) || '—'}
              </dd>
            </div>
            {entry.note ? (
              <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2 sm:col-span-2">
                <dt className="text-[11px] text-muted">{s.journalDetail.note}</dt>
                <dd className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-6 text-ink">
                  {entry.note}
                </dd>
              </div>
            ) : null}
          </dl>

          <section>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-[13px] font-semibold text-ink">
                {s.journalDetail.linesTitle}
              </h3>
              <Badge tone={balanced ? 'success' : 'danger'} dot>
                {balanced ? s.journalDetail.balanced : s.journalDetail.unbalanced}
              </Badge>
            </div>
            <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[800px] text-start text-sm">
                <thead>
                  <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                      {s.journalDetail.thAccount}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                      {s.journalDetail.thMemo}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                      {s.journalDetail.thParty}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                      {cs.fields.costCenter}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                      {s.journalDetail.thDebit}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                      {s.journalDetail.thCredit}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {entry.lines.map((line) => {
                    const accountName = localizedPair(
                      { nameAr: line.accountNameAr, nameEn: line.accountNameEn },
                      lang,
                    )
                    const party = linePartyText(line, s)
                    const costCenterName = line.costCenterId != null
                      ? localizedPair(
                          {
                            nameAr: line.costCenterNameAr ?? null,
                            nameEn: line.costCenterNameEn ?? null,
                          },
                          lang,
                        )
                      : ''
                    const costCenterText = line.costCenterId != null
                      ? line.costCenterCode
                        ? `${line.costCenterCode} — ${costCenterName}`
                        : costCenterName
                      : ''
                    return (
                      <tr key={line.id} className="border-t border-line/70 align-top">
                        <td className="px-3 py-2.5">
                          <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                            {line.accountCode}
                          </span>
                          <p className="mt-1 text-[12.5px] text-ink">{accountName}</p>
                        </td>
                        <td className="px-3 py-2.5 text-[12px] text-muted">
                          {line.memo || '—'}
                        </td>
                        <td className="px-3 py-2.5 text-[12px] text-ink">
                          {party || '—'}
                        </td>
                        <td className="px-3 py-2.5 text-[12px] text-ink">
                          {costCenterText || '—'}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                          {line.debitUsdCents > 0 ? formatUsd(line.debitUsdCents, lang) : '—'}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                          {line.creditUsdCents > 0 ? formatUsd(line.creditUsdCents, lang) : '—'}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-line bg-surface-2/60">
                    <td colSpan={4} className="px-3 py-2.5 text-[12px] font-semibold text-ink">
                      {s.journalDetail.totals}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                      {formatUsd(entry.totalDebitUsdCents, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                      {formatUsd(entry.totalCreditUsdCents, lang)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>
        </div>
      )}
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Reverse entry modal                                                        */
/* -------------------------------------------------------------------------- */

function ReverseEntryModal({
  entry,
  onClose,
  onReversed,
}: {
  entry: JournalEntryDto
  onClose: () => void
  onReversed: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = todayIso()

  const [entryDate, setEntryDate] = useState(today)
  const [reason, setReason] = useState('')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    const next: Record<string, string> = {}
    const trimmedDate = entryDate.trim()
    if (!trimmedDate) next.entryDate = s.journalDetail.reverseDialog.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) {
      next.entryDate = s.journalDetail.reverseDialog.errors.dateInvalid
    } else if (trimmedDate > today) {
      next.entryDate = s.journalDetail.reverseDialog.errors.dateFuture
    }
    const trimmedReason = reason.trim()
    if (trimmedReason.length > 300) {
      next.reason = s.journalDetail.reverseDialog.errors.reasonTooLong
    }
    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }
    setErrors({})
    setSaving(true)
    try {
      await accountingApi.journal.reverse(entry.id, {
        entryDate: trimmedDate,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      })
      toast.success(
        fill(s.journalDetail.toasts.reversed, {
          entryNo: entry.entryNo,
        }),
      )
      onReversed()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'reverse-entry-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="md"
      dismissible={!saving}
      title={s.journalDetail.reverseDialog.title}
      description={fill(s.journalDetail.reverseDialog.description, {
        entryNo: entry.entryNo,
      })}
      icon={<RotateCcw className="size-5" />}
      closeLabel={s.journalDetail.reverseDialog.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.journalDetail.reverseDialog.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="danger"
            loading={saving}
            icon={<RotateCcw className="size-4" />}
          >
            {s.journalDetail.reverseDialog.confirm}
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
        <Field
          label={s.journalDetail.reverseDialog.date}
          required
          error={errors.entryDate}
          hint={s.journalDetail.reverseDialog.dateHint}
          htmlFor="reverse-entry-date"
        >
          <Input
            id="reverse-entry-date"
            type="date"
            value={entryDate}
            max={today}
            onChange={(e) => {
              setEntryDate(e.target.value)
              setErrors((prev) => ({ ...prev, entryDate: undefined }))
            }}
            invalid={!!errors.entryDate}
            disabled={saving}
            dir="ltr"
            className="num text-start"
            data-autofocus
          />
        </Field>
        <Field
          label={s.journalDetail.reverseDialog.reason}
          error={errors.reason}
          htmlFor="reverse-entry-reason"
        >
          <Textarea
            id="reverse-entry-reason"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value)
              setErrors((prev) => ({ ...prev, reason: undefined }))
            }}
            placeholder={s.journalDetail.reverseDialog.reasonPlaceholder}
            invalid={!!errors.reason}
            disabled={saving}
            rows={3}
            maxLength={320}
          />
        </Field>
      </form>
    </Modal>
  )
}

export default JournalTab

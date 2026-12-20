/**
 * Receipt/payment vouchers tab (Barhomnz 4.1).
 *
 * Lists vouchers with kind/date/search filters, opens the create modal,
 * details modal, print builder and reverse confirmation dialog.
 */
import { useState, type FormEvent } from 'react'
import {
  Banknote,
  Eye,
  Printer,
  RefreshCw,
  ReceiptText,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type VoucherDto,
  type VoucherKind,
  type VoucherListResponse,
} from '../../lib/api'
import { formatBusinessDate, formatMoney } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import { useDebouncedValue } from '../../lib/hooks'
import type { CurrencyCode } from '../../../shared/types'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import costCentersStrings from '../../i18n/v2/costCenters'
import { useAppStore } from '../../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Textarea,
} from '../kit'
import { buildVoucherPrintHtml } from './print'
import { VoucherDetailModal } from './VoucherDetailModal'
import { VoucherModal } from './VoucherModal'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  localizedPair,
  partyTypeText,
  RefreshErrorBanner,
  TableSkeleton,
  todayIso,
  useAsyncData,
} from './shared'

const LIST_LIMIT = 200

function voucherCurrency(code: VoucherDto['currency']): CurrencyCode {
  return code === 'SYP' ? 'SYP' : 'USD'
}

export function VouchersTab({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const [kindFilter, setKindFilter] = useState<'all' | VoucherKind>('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [q, setQ] = useState('')
  const debouncedQ = useDebouncedValue(q, 300)

  const [createKind, setCreateKind] = useState<VoucherKind | null>(null)
  const [detailVoucher, setDetailVoucher] = useState<VoucherDto | null>(null)
  const [reverseTarget, setReverseTarget] = useState<VoucherDto | null>(null)

  const rangeInvalid =
    (from !== '' && !isIsoDate(from)) ||
    (to !== '' && !isIsoDate(to)) ||
    (from !== '' && to !== '' && from > to)

  const { data, loading, error, reload } = useAsyncData<VoucherListResponse | null>(
    async () => {
      if (rangeInvalid) return null
      return accountingApi.vouchers.list({
        kind: kindFilter === 'all' ? undefined : kindFilter,
        from: from || undefined,
        to: to || undefined,
        query: debouncedQ.trim() || undefined,
        limit: LIST_LIMIT,
        offset: 0,
      })
    },
    [rangeInvalid, kindFilter, from, to, debouncedQ],
  )

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  const filtersActive =
    kindFilter !== 'all' || from !== '' || to !== '' || q.trim() !== ''

  function clearFilters() {
    setKindFilter('all')
    setFrom('')
    setTo('')
    setQ('')
  }

  function handlePrint(voucher: VoucherDto) {
    const html = buildVoucherPrintHtml(voucher, { shopName, lang, s })
    const title = voucher.kind === 'receipt' ? s.vouchers.receiptTitle : s.vouchers.paymentTitle
    printDocumentHtml(html, { title: `${title} ${voucher.voucherNo} — ${shopName}` })
  }

  const rows = data?.rows ?? []
  const total = data?.total ?? 0
  const showInitialSkeleton = loading && data === null && !rangeInvalid
  const fatalError = error !== null && data === null && !rangeInvalid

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
                {s.vouchers.title}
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
                <>
                  <Button
                    icon={<ReceiptText className="size-4" />}
                    onClick={() => setCreateKind('receipt')}
                  >
                    {s.vouchers.newReceipt}
                  </Button>
                  <Button
                    variant="secondary"
                    icon={<Banknote className="size-4" />}
                    onClick={() => setCreateKind('payment')}
                  >
                    {s.vouchers.newPayment}
                  </Button>
                </>
              ) : null}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
            <Field label={s.vouchers.kindFilter} htmlFor="vouchers-kind" className="lg:col-span-2">
              <Select
                id="vouchers-kind"
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value as 'all' | VoucherKind)}
              >
                <option value="all">{s.vouchers.kindAll}</option>
                <option value="receipt">{s.vouchers.kind.receipt}</option>
                <option value="payment">{s.vouchers.kind.payment}</option>
              </Select>
            </Field>
            <Field label={s.vouchers.from} htmlFor="vouchers-from" className="lg:col-span-2">
              <Input
                id="vouchers-from"
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                invalid={rangeInvalid}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field label={s.vouchers.to} htmlFor="vouchers-to" className="lg:col-span-2">
              <Input
                id="vouchers-to"
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                invalid={rangeInvalid}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field
              label={s.common.search}
              htmlFor="vouchers-search"
              className="lg:col-span-6"
            >
              <Input
                id="vouchers-search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={s.vouchers.searchPlaceholder}
                aria-label={s.vouchers.searchAria}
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
                {s.vouchers.invalidRange}
              </InlineAlert>
            ) : (
              <span className="text-[11.5px] text-muted">{s.vouchers.subtitle}</span>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={clearFilters}
              disabled={!filtersActive}
              className="text-muted"
            >
              {s.vouchers.clearFilters}
            </Button>
          </div>
        </div>

        {rangeInvalid ? (
          <div className="px-4 py-10 text-center text-[12.5px] text-muted sm:px-5">
            {s.vouchers.invalidRange}
          </div>
        ) : showInitialSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1260px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={6} cols={10} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={s.vouchers.loadErrorTitle}
              description={accountingErrorText(error, s, s.vouchers.loadErrorDescription)}
              retryLabel={s.common.retry}
              onRetry={() => void reload()}
            />
          </div>
        ) : data === null ? null : rows.length === 0 ? (
          filtersActive ? (
            <EmptyState
              icon={<Search className="size-6" />}
              title={s.vouchers.noMatchTitle}
              description={s.vouchers.noMatchDescription}
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  {s.vouchers.clearFilters}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<ReceiptText className="size-6" />}
              title={s.vouchers.emptyTitle}
              description={s.vouchers.emptyDescription}
              action={
                canManage ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      icon={<ReceiptText className="size-4" />}
                      onClick={() => setCreateKind('receipt')}
                    >
                      {s.vouchers.newReceipt}
                    </Button>
                    <Button
                      variant="secondary"
                      icon={<Banknote className="size-4" />}
                      onClick={() => setCreateKind('payment')}
                    >
                      {s.vouchers.newPayment}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          )
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1460px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {s.vouchers.thVoucherNo}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thKind}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thParty}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thMethod}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.vouchers.thAmount}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thContraAccount}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {cs.fields.costCenter}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thStatus}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thEntryNo}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thDescription}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {s.vouchers.thActions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((voucher) => {
                  const isReceipt = voucher.kind === 'receipt'
                  const canReverse = canManage && voucher.status === 'active'
                  const contraName = localizedPair(
                    {
                      nameAr: voucher.contraAccountNameAr,
                      nameEn: voucher.contraAccountNameEn,
                    },
                    lang,
                  )
                  const partyTypeLabel = partyTypeText(voucher.partyType, s)
                  const costCenterName =
                    voucher.costCenterId != null
                      ? localizedPair(
                          {
                            nameAr: voucher.costCenterNameAr ?? null,
                            nameEn: voucher.costCenterNameEn ?? null,
                          },
                          lang,
                        )
                      : ''
                  const costCenterText =
                    voucher.costCenterId != null
                      ? voucher.costCenterCode
                        ? `${voucher.costCenterCode} — ${costCenterName}`
                        : costCenterName
                      : ''
                  return (
                    <tr
                      key={voucher.id}
                      className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                    >
                      <td className="whitespace-nowrap px-4 py-3 align-top">
                        <button
                          type="button"
                          onClick={() => setDetailVoucher(voucher)}
                          aria-label={fill(s.vouchers.viewAria, { no: voucher.voucherNo })}
                          className="num rounded text-[12.5px] font-semibold text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {voucher.voucherNo}
                        </button>
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 align-top text-[12px] text-muted">
                        {formatBusinessDate(voucher.voucherDate, lang)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <Badge tone={isReceipt ? 'success' : 'warning'}>
                          {isReceipt ? s.vouchers.kind.receipt : s.vouchers.kind.payment}
                        </Badge>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <p className="text-[12.5px] font-medium text-ink">
                          {voucher.partyName?.trim() || s.common.unnamed}
                        </p>
                        {partyTypeLabel ? (
                          <p className="mt-0.5 text-[11px] text-muted">{partyTypeLabel}</p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 align-top text-[12px] text-ink">
                        {s.vouchers.methods[voucher.method]}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-end align-top">
                        <p className="num text-[12.5px] font-semibold text-ink">
                          {formatMoney(voucher.amountMinor, voucherCurrency(voucher.currency), lang)}
                        </p>
                        {voucher.currency !== 'USD' ? (
                          <p className="num mt-0.5 text-[11px] text-muted">
                            {fill(s.vouchers.usdEquivalent, {
                              amount: formatUsd(voucher.amountUsdCents, lang),
                            })}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                          {voucher.contraAccountCode}
                        </span>
                        <p className="mt-0.5 max-w-[170px] truncate text-[11px] text-muted" title={contraName}>
                          {contraName}
                        </p>
                      </td>
                      <td className="px-3 py-3 align-top">
                        {costCenterText ? (
                          <p
                            className="max-w-[170px] truncate text-[12px] text-ink"
                            title={costCenterText}
                          >
                            {costCenterText}
                          </p>
                        ) : (
                          <span className="text-[12px] text-muted">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <Badge tone={voucher.status === 'active' ? 'success' : 'danger'} dot>
                          {s.vouchers.status[voucher.status]}
                        </Badge>
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 align-top text-[12px] text-ink">
                        {voucher.entryNo}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <p
                          className="max-w-[220px] truncate text-[12.5px] text-ink"
                          title={voucher.description}
                        >
                          {voucher.description}
                        </p>
                        {voucher.reference?.trim() ? (
                          <p className="mt-0.5 max-w-[220px] truncate text-[11px] text-muted">
                            {fill(s.journal.sourceRefLabel, { ref: voucher.reference.trim() })}
                          </p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-end align-top">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(s.vouchers.viewAria, { no: voucher.voucherNo })}
                            title={fill(s.vouchers.viewAria, { no: voucher.voucherNo })}
                            onClick={() => setDetailVoucher(voucher)}
                          >
                            <Eye className="size-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(s.vouchers.printAria, { no: voucher.voucherNo })}
                            title={fill(s.vouchers.printAria, { no: voucher.voucherNo })}
                            onClick={() => handlePrint(voucher)}
                          >
                            <Printer className="size-4" />
                          </Button>
                          {canReverse ? (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.vouchers.reverseAria, { no: voucher.voucherNo })}
                              title={fill(s.vouchers.reverseAria, { no: voucher.voucherNo })}
                              onClick={() => setReverseTarget(voucher)}
                              className="text-danger hover:bg-danger-soft"
                            >
                              <RotateCcw className="size-4" />
                            </Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {data !== null && !rangeInvalid ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5 text-[11.5px] text-muted sm:px-5">
            <span className="num">
              {fill(s.vouchers.showingAll, { count: rows.length, total })}
            </span>
            <span>{s.vouchers.subtitle}</span>
          </div>
        ) : null}
      </Card>

      {createKind ? (
        <VoucherModal
          key={createKind}
          kind={createKind}
          onClose={() => setCreateKind(null)}
          onSaved={() => {
            setCreateKind(null)
            void reload()
          }}
        />
      ) : null}

      {detailVoucher ? (
        <VoucherDetailModal
          voucher={detailVoucher}
          canManage={canManage}
          onClose={() => setDetailVoucher(null)}
          onRequestReverse={(target) => {
            setDetailVoucher(null)
            setReverseTarget(target)
          }}
        />
      ) : null}

      {reverseTarget ? (
        <VoucherReverseModal
          voucher={reverseTarget}
          onClose={() => setReverseTarget(null)}
          onReversed={() => {
            setReverseTarget(null)
            void reload()
          }}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Reverse confirmation dialog                                                */
/* -------------------------------------------------------------------------- */

function VoucherReverseModal({
  voucher,
  onClose,
  onReversed,
}: {
  voucher: VoucherDto
  onClose: () => void
  onReversed: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = todayIso()

  const [entryDate, setEntryDate] = useState(today)
  const [note, setNote] = useState('')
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
    if (!trimmedDate) next.entryDate = s.vouchers.reverseDialog.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) {
      next.entryDate = s.vouchers.reverseDialog.errors.dateInvalid
    } else if (trimmedDate > today) {
      next.entryDate = s.vouchers.reverseDialog.errors.dateFuture
    } else if (trimmedDate < voucher.voucherDate) {
      next.entryDate = s.vouchers.reverseDialog.errors.dateBeforeVoucher
    }
    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) {
      next.note = s.vouchers.reverseDialog.errors.noteTooLong
    }
    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }
    setErrors({})
    setSaving(true)
    try {
      await accountingApi.vouchers.reverse(voucher.id, {
        entryDate: trimmedDate,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      })
      toast.success(fill(s.vouchers.toasts.reversed, { no: voucher.voucherNo }))
      onReversed()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'voucher-reverse-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="md"
      dismissible={!saving}
      title={s.vouchers.reverseDialog.title}
      description={fill(s.vouchers.reverseDialog.description, { no: voucher.voucherNo })}
      icon={<RotateCcw className="size-5" />}
      closeLabel={s.vouchers.reverseDialog.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.vouchers.reverseDialog.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="danger"
            loading={saving}
            icon={<RotateCcw className="size-4" />}
          >
            {s.vouchers.reverseDialog.confirm}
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
          label={s.vouchers.reverseDialog.date}
          required
          error={errors.entryDate}
          hint={s.vouchers.reverseDialog.dateHint}
          htmlFor="voucher-reverse-date"
        >
          <Input
            id="voucher-reverse-date"
            type="date"
            value={entryDate}
            max={today}
            min={voucher.voucherDate}
            onChange={(e) => {
              setEntryDate(e.target.value)
              setErrors((prev) => {
                if (prev.entryDate === undefined) return prev
                const copy = { ...prev }
                delete copy.entryDate
                return copy
              })
            }}
            invalid={!!errors.entryDate}
            disabled={saving}
            dir="ltr"
            className="num text-start"
            data-autofocus
          />
        </Field>
        <Field
          label={s.vouchers.reverseDialog.note}
          error={errors.note}
          htmlFor="voucher-reverse-note"
        >
          <Textarea
            id="voucher-reverse-note"
            value={note}
            onChange={(e) => {
              setNote(e.target.value)
              setErrors((prev) => {
                if (prev.note === undefined) return prev
                const copy = { ...prev }
                delete copy.note
                return copy
              })
            }}
            placeholder={s.vouchers.reverseDialog.notePlaceholder}
            invalid={!!errors.note}
            disabled={saving}
            rows={3}
            maxLength={1020}
          />
        </Field>
      </form>
    </Modal>
  )
}

export default VouchersTab

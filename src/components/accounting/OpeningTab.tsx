/**
 * Opening entry tab (Barhomnz 4.1): active entry card with lines, print and
 * reverse actions, plus history of previous/voided opening entries.
 */
import { useState, type FormEvent } from 'react'
import {
  BookOpenCheck,
  Info,
  Printer,
  RefreshCw,
  RotateCcw,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type OpeningEntryDto,
  type OpeningEntryLineDto,
} from '../../lib/api'
import { formatBusinessDate, formatDateTime } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { useAppStore } from '../../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Skeleton,
  Textarea,
} from '../kit'
import { buildOpeningEntryPrintHtml } from './print'
import { OpeningEntryModal } from './OpeningEntryModal'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isIsoDate,
  linePartyText,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  useAsyncData,
  type AccountingStrings,
} from './shared'

function openingStatus(entry: OpeningEntryDto, s: AccountingStrings) {
  if (entry.active && !entry.voided && !entry.reversed) {
    return { label: s.opening.activeBadge, tone: 'success' as const }
  }
  if (entry.reversed) return { label: s.opening.reversedBadge, tone: 'warning' as const }
  if (entry.voided) return { label: s.opening.voidedBadge, tone: 'danger' as const }
  return { label: s.opening.reversedBadge, tone: 'warning' as const }
}

function OpeningLinesTable({
  lines,
  totalDebitUsdCents,
  totalCreditUsdCents,
  lang,
  s,
}: {
  lines: OpeningEntryLineDto[]
  totalDebitUsdCents: number
  totalCreditUsdCents: number
  lang: 'ar' | 'en'
  s: AccountingStrings
}) {
  return (
    <div className="thin-scroll overflow-x-auto border-t border-line">
      <table className="w-full min-w-[820px] text-start text-sm">
        <thead>
          <tr className="bg-surface-2/60 text-[11.5px] text-muted">
            <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
              {s.opening.thAccount}
            </th>
            <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
              {s.opening.thMemo}
            </th>
            <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
              {s.opening.thParty}
            </th>
            <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
              {s.opening.thDebit}
            </th>
            <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
              {s.opening.thCredit}
            </th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => {
            const name = localizedPair(
              { nameAr: line.accountNameAr, nameEn: line.accountNameEn },
              lang,
            )
            const party = linePartyText(
              { partyType: line.partyType, partyName: line.partyName },
              s,
            )
            return (
              <tr key={`${line.accountId}-${index}`} className="border-t border-line/70 align-top">
                <td className="px-4 py-2.5">
                  <span className="num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                    {line.accountCode}
                  </span>
                  <p className="mt-1 text-[12.5px] text-ink">{name}</p>
                </td>
                <td className="px-3 py-2.5 text-[12px] text-muted">{line.memo || '—'}</td>
                <td className="px-3 py-2.5 text-[12px] text-ink">{party || '—'}</td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                  {line.debitUsdCents > 0 ? formatUsd(line.debitUsdCents, lang) : '—'}
                </td>
                <td className="num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] text-ink">
                  {line.creditUsdCents > 0 ? formatUsd(line.creditUsdCents, lang) : '—'}
                </td>
              </tr>
            )
          })}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-line bg-surface-2/60">
            <td colSpan={3} className="px-4 py-2.5 text-[12px] font-semibold text-ink">
              {s.opening.totals}
            </td>
            <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
              {formatUsd(totalDebitUsdCents, lang)}
            </td>
            <td className="num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] font-semibold text-ink">
              {formatUsd(totalCreditUsdCents, lang)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

export function OpeningTab({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const entriesState = useAsyncData<OpeningEntryDto[]>(() => accountingApi.opening.list(), [])
  const accountsState = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: 'all' }),
    [],
  )

  const [modalOpen, setModalOpen] = useState(false)
  const [reverseTarget, setReverseTarget] = useState<OpeningEntryDto | null>(null)

  const entries = entriesState.data ?? []
  const accounts = accountsState.data ?? []
  const activeEntry =
    entries.find((entry) => entry.active && !entry.voided && !entry.reversed) ?? null
  const history = entries.filter((entry) => entry !== activeEntry)

  const showSkeleton = entriesState.loading && entriesState.data === null
  const fatalError = entriesState.error !== null && entriesState.data === null

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function handlePrint(entry: OpeningEntryDto) {
    const html = buildOpeningEntryPrintHtml(entry, { shopName, lang, s })
    printDocumentHtml(html, { title: `${s.opening.title} ${entry.entryNo} — ${shopName}` })
  }

  return (
    <div className="space-y-4">
      {entriesState.error !== null && entriesState.data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(entriesState.error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void entriesState.reload()}
        />
      ) : null}

      <div
        role="note"
        className="flex items-start gap-3 rounded-2xl border border-brand/30 bg-brand-soft px-4 py-3"
      >
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface/80 text-brand">
          <Info className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-ink">{s.opening.hintTitle}</p>
          <p className="mt-0.5 text-[12.5px] leading-6 text-ink/75">{s.opening.hintBody}</p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={s.opening.refreshAria}
          title={s.common.refresh}
          onClick={() => void entriesState.reload()}
          className="shrink-0 text-brand"
        >
          <RefreshCw
            className={'size-4' + (entriesState.loading ? ' animate-spin' : '')}
          />
        </Button>
      </div>

      {showSkeleton ? (
        <Card className="space-y-4 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-10 w-40 rounded-xl" />
          </div>
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-56 rounded-2xl" />
        </Card>
      ) : fatalError ? (
        <LoadErrorCard
          title={s.opening.loadErrorTitle}
          description={accountingErrorText(
            entriesState.error,
            s,
            s.opening.loadErrorDescription,
          )}
          retryLabel={s.common.retry}
          onRetry={() => void entriesState.reload()}
        />
      ) : (
        <>
          {activeEntry ? (
            <Card className="overflow-hidden">
              <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                      <BookOpenCheck className="size-5" />
                    </div>
                    <div className="min-w-0">
                      <h2 className="font-display text-[16px] font-semibold text-ink">
                        {s.opening.activeTitle}
                      </h2>
                      <p className="num mt-0.5 text-[12px] text-muted">
                        {entryNoDate(activeEntry, lang, s)}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<Printer className="size-4" />}
                      onClick={() => handlePrint(activeEntry)}
                      aria-label={s.opening.printAria}
                      title={s.opening.printAria}
                    >
                      {s.opening.print}
                    </Button>
                    {canManage ? (
                      <Button
                        variant="danger"
                        size="sm"
                        icon={<RotateCcw className="size-4" />}
                        onClick={() => setReverseTarget(activeEntry)}
                        aria-label={fill(s.opening.reverseAria, {
                          entryNo: activeEntry.entryNo,
                        })}
                      >
                        {s.opening.reverseAction}
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone="success" dot>
                    {s.opening.activeBadge}
                  </Badge>
                  {activeEntry.sourceRef ? (
                    <Badge tone="neutral" className="num">
                      {fill(s.journal.sourceRefLabel, { ref: activeEntry.sourceRef })}
                    </Badge>
                  ) : null}
                  {activeEntry.totalDebitUsdCents === activeEntry.totalCreditUsdCents &&
                  activeEntry.totalDebitUsdCents > 0 ? (
                    <Badge tone="info">{s.journalDetail.balanced}</Badge>
                  ) : (
                    <Badge tone="danger">{s.journalDetail.unbalanced}</Badge>
                  )}
                </div>

                <dl className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2 sm:col-span-2">
                    <dt className="text-[11px] text-muted">{s.common.description}</dt>
                    <dd className="mt-0.5 text-[13px] font-medium text-ink">
                      {activeEntry.description}
                    </dd>
                  </div>
                  {activeEntry.note ? (
                    <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2 sm:col-span-2">
                      <dt className="text-[11px] text-muted">{s.common.note}</dt>
                      <dd className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-6 text-ink">
                        {activeEntry.note}
                      </dd>
                    </div>
                  ) : null}
                  <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
                    <dt className="text-[11px] text-muted">{s.opening.createdBy}</dt>
                    <dd className="mt-0.5 text-[12.5px] text-ink">
                      {activeEntry.createdBy || s.common.unknown}
                    </dd>
                  </div>
                  <div className="rounded-xl border border-line bg-surface-2/40 px-3 py-2">
                    <dt className="text-[11px] text-muted">{s.opening.createdAt}</dt>
                    <dd className="num mt-0.5 text-[12.5px] text-ink">
                      {formatDateTime(activeEntry.createdAt, lang) || '—'}
                    </dd>
                  </div>
                </dl>

                {canManage ? (
                  <InlineAlert tone="info">
                    {s.opening.activeExistsNote}
                  </InlineAlert>
                ) : null}
              </div>

              <OpeningLinesTable
                lines={activeEntry.lines}
                totalDebitUsdCents={activeEntry.totalDebitUsdCents}
                totalCreditUsdCents={activeEntry.totalCreditUsdCents}
                lang={lang}
                s={s}
              />
            </Card>
          ) : (
            <Card>
              <EmptyState
                icon={<BookOpenCheck className="size-6" />}
                title={s.opening.noActiveTitle}
                description={
                  canManage ? s.opening.noActiveDescription : s.opening.readOnlyNoActive
                }
                action={
                  canManage ? (
                    <Button
                      icon={<BookOpenCheck className="size-4" />}
                      onClick={() => setModalOpen(true)}
                    >
                      {s.opening.newEntry}
                    </Button>
                  ) : undefined
                }
              />
            </Card>
          )}

          <Card className="overflow-hidden">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {s.opening.historyTitle}
              </h2>
            </div>
            {history.length === 0 ? (
              <EmptyState compact title={s.opening.historyEmpty} />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[900px] text-start text-sm">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                        {s.opening.thEntryNo}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.opening.thDate}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.opening.thDescription}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.opening.thDebit}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.opening.thCredit}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.opening.thStatus}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                        {s.opening.thActions}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((entry) => {
                      const status = openingStatus(entry, s)
                      return (
                        <tr
                          key={entry.id}
                          className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                        >
                          <td className="num whitespace-nowrap px-4 py-3 text-[12.5px] font-medium text-ink">
                            {entry.entryNo}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-[12px] text-muted">
                            {formatBusinessDate(entry.entryDate, lang)}
                          </td>
                          <td className="px-3 py-3">
                            <p className="text-[12.5px] text-ink">{entry.description}</p>
                            {entry.sourceRef ? (
                              <p className="mt-0.5 text-[11px] text-muted">
                                {fill(s.journal.sourceRefLabel, { ref: entry.sourceRef })}
                              </p>
                            ) : null}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                            {formatUsd(entry.totalDebitUsdCents, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                            {formatUsd(entry.totalCreditUsdCents, lang)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-3">
                            <Badge tone={status.tone} dot>
                              {status.label}
                            </Badge>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-end">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={s.opening.printAria}
                              title={s.opening.printAria}
                              onClick={() => handlePrint(entry)}
                            >
                              <Printer className="size-4" />
                            </Button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      {modalOpen ? (
        <OpeningEntryModal
          accounts={accounts}
          onClose={() => setModalOpen(false)}
          onSaved={() => {
            setModalOpen(false)
            void entriesState.reload()
          }}
        />
      ) : null}

      {reverseTarget ? (
        <OpeningReverseModal
          entry={reverseTarget}
          onClose={() => setReverseTarget(null)}
          onReversed={() => {
            setReverseTarget(null)
            void entriesState.reload()
          }}
        />
      ) : null}
    </div>
  )
}

function entryNoDate(entry: OpeningEntryDto, lang: 'ar' | 'en', s: AccountingStrings): string {
  return `${s.opening.thEntryNo}: ${entry.entryNo} · ${formatBusinessDate(entry.entryDate, lang)}`
}

/* -------------------------------------------------------------------------- */
/*  Reverse confirmation dialog                                                */
/* -------------------------------------------------------------------------- */

function OpeningReverseModal({
  entry,
  onClose,
  onReversed,
}: {
  entry: OpeningEntryDto
  onClose: () => void
  onReversed: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = new Date()
  const todayText = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
    today.getDate(),
  ).padStart(2, '0')}`

  const [entryDate, setEntryDate] = useState(todayText)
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
    if (!trimmedDate) next.entryDate = s.opening.reverseDialog.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) {
      next.entryDate = s.opening.reverseDialog.errors.dateInvalid
    } else if (trimmedDate > todayText) {
      next.entryDate = s.opening.reverseDialog.errors.dateFuture
    } else if (trimmedDate < entry.entryDate) {
      next.entryDate = s.opening.reverseDialog.errors.dateBeforeEntry
    }
    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) {
      next.note = s.opening.reverseDialog.errors.noteTooLong
    }
    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }
    setErrors({})
    setSaving(true)
    try {
      await accountingApi.opening.reverse(entry.id, {
        entryDate: trimmedDate,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      })
      toast.success(fill(s.opening.toasts.reversed, { entryNo: entry.entryNo }))
      onReversed()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'opening-reverse-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="md"
      dismissible={!saving}
      title={s.opening.reverseDialog.title}
      description={fill(s.opening.reverseDialog.description, { entryNo: entry.entryNo })}
      icon={<RotateCcw className="size-5" />}
      closeLabel={s.opening.reverseDialog.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.opening.reverseDialog.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="danger"
            loading={saving}
            icon={<RotateCcw className="size-4" />}
          >
            {s.opening.reverseDialog.confirm}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <Field
          label={s.opening.reverseDialog.date}
          required
          error={errors.entryDate}
          hint={s.opening.reverseDialog.dateHint}
          htmlFor="opening-reverse-date"
        >
          <Input
            id="opening-reverse-date"
            type="date"
            value={entryDate}
            max={todayText}
            min={entry.entryDate}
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
          label={s.opening.reverseDialog.note}
          error={errors.note}
          htmlFor="opening-reverse-note"
        >
          <Textarea
            id="opening-reverse-note"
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
            placeholder={s.opening.reverseDialog.notePlaceholder}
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

export default OpeningTab

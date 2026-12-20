/**
 * Accounting · Bank reconciliation tab (v5.0 advanced accounting suite).
 *
 * Picks a cash/bank system account and a statement date, shows the active
 * journal lines with running balances, lets the user tick the cleared lines
 * against an editable statement balance (live cleared balance + difference),
 * saves a snapshot reconciliation, lists history (restore/delete) and prints
 * a FOREST MIST reconciliation report via `printDocumentHtml`.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  Check,
  History,
  Info,
  Landmark,
  ListTree,
  Printer,
  RefreshCw,
  Trash2,
  Undo2,
} from 'lucide-react'
import { toast } from 'sonner'
import { ApiRequestError, accountingApi, newClientRequestId, type AccountDto } from '../../lib/api'
import {
  bankReconciliationApi,
  type BankReconciliationDraftDto,
  type BankReconciliationDto,
  type BankReconciliationLineDto,
} from '../../lib/bankReconciliationApi'
import {
  formatBusinessDate,
  formatDateTime,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { useAppStore } from '../../store/useAppStore'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import bankReconciliationStrings, {
  type BankReconciliationStrings,
} from '../../i18n/v2/bankReconciliation'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
  Textarea,
} from '../kit'
import {
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  TableSkeleton,
  todayIso,
  useAsyncData,
} from './shared'

const CASH_KEYS = new Set(['cash', 'shamcash', 'bank', 'wallet', 'safe'])

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function reconciliationErrorText(err: unknown, s: BankReconciliationStrings): string {
  if (err instanceof ApiRequestError) {
    const map = s.errors.codes as Record<string, string | undefined>
    if (Object.prototype.hasOwnProperty.call(map, err.code)) {
      const mapped = map[err.code]
      if (mapped) return mapped
    }
    return err.message || s.errors.generic
  }
  if (err instanceof Error && err.message) return err.message
  return s.errors.generic
}

/** Major-unit USD text → signed integer cents (blank/invalid = null). */
function parseStatementCents(text: string): number | null {
  const raw = text.trim()
  if (raw === '') return null
  const negative = raw.startsWith('-')
  const body = (negative ? raw.slice(1) : raw).trim()
  if (body === '') return null
  const cents = parseMoneyInput(body, 'USD')
  if (!Number.isFinite(cents) || !Number.isSafeInteger(cents)) return null
  return negative ? -cents : cents
}

/* -------------------------------------------------------------------------- */
/*  Printable reconciliation (FOREST MIST palette, inline styles)              */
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

function buildReconciliationPrintHtml(opts: {
  shopName: string
  lang: Lang
  s: BankReconciliationStrings
  draft: BankReconciliationDraftDto
  clearedIds: ReadonlySet<number>
  statementCents: number | null
  clearedBalanceCents: number
  differenceCents: number | null
}): string {
  const { shopName, lang, s, draft, clearedIds } = opts
  const C = PRINT_COLORS
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const font = "'Segoe UI', Tahoma, Arial, sans-serif"
  const money = (cents: number): string => escapeHtml(formatUsd(cents, lang))
  const dateLabel = (iso: string): string => escapeHtml(formatBusinessDate(iso, lang))
  const accountName = escapeHtml(localizedPair(draft.account, lang, draft.account.code))
  const printedAt = (() => {
    try {
      return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date())
    } catch {
      return new Date().toLocaleString()
    }
  })()

  const th = (label: string, align: 'start' | 'end' | 'center' = 'start'): string =>
    `<th style="padding:6px 7px;border:1px solid ${C.mid};background:${C.deep};color:${C.white};font-size:10.5px;font-weight:600;text-align:${align};white-space:nowrap">${escapeHtml(label)}</th>`
  const td = (
    html: string,
    align: 'start' | 'end' | 'center' = 'start',
    extra = '',
    colSpan?: number,
  ): string =>
    `<td${colSpan ? ` colspan="${colSpan}"` : ''} style="padding:5px 7px;border:1px solid ${C.light};font-size:10.5px;color:${C.navy};text-align:${align};vertical-align:top;${extra}">${html}</td>`

  const summaryCell = (label: string, value: string, color: string = C.navy): string =>
    `<div style="flex:1 1 130px;min-width:120px;border:1px solid ${C.light};background:${C.tint};padding:8px 10px">` +
    `<div style="font-size:10px;color:${C.mid}">${escapeHtml(label)}</div>` +
    `<div style="font-size:12.5px;font-weight:700;color:${color};margin-top:2px">${value}</div>` +
    `</div>`

  const matched = opts.statementCents !== null && opts.differenceCents === 0
  const statementValue =
    opts.statementCents === null ? '—' : money(opts.statementCents)
  const differenceValue =
    opts.differenceCents === null
      ? '—'
      : matched
        ? escapeHtml(s.cards.matched)
        : money(opts.differenceCents)
  const differenceColor =
    opts.statementCents === null ? C.navy : matched ? C.success : C.danger

  const clearedLines: BankReconciliationLineDto[] = draft.lines.filter((line) =>
    clearedIds.has(line.journalLineId),
  )
  let debitTotal = 0
  let creditTotal = 0
  for (const line of clearedLines) {
    debitTotal += line.debitUsdCents
    creditTotal += line.creditUsdCents
  }

  const rows =
    clearedLines.length === 0
      ? `<tr>${td(escapeHtml(s.print.noClearedLines), 'center', 'color:#537692', 7)}</tr>`
      : clearedLines
          .map((line) => {
            const description = line.memo?.trim()
              ? `${line.description} — ${line.memo.trim()}`
              : line.description
            const refSuffix = line.sourceRef?.trim() ? ` (${line.sourceRef.trim()})` : ''
            return (
              `<tr>` +
              td(dateLabel(line.entryDate), 'center', 'white-space:nowrap') +
              td(escapeHtml(line.entryNo), 'center', 'white-space:nowrap;font-family:monospace') +
              td(escapeHtml(`${description}${refSuffix}`)) +
              td(line.partyName?.trim() ? escapeHtml(line.partyName.trim()) : '—') +
              td(line.debitUsdCents > 0 ? money(line.debitUsdCents) : '—', 'end', 'white-space:nowrap') +
              td(line.creditUsdCents > 0 ? money(line.creditUsdCents) : '—', 'end', 'white-space:nowrap') +
              td(money(line.runningBalanceUsdCents), 'end', 'white-space:nowrap;font-weight:600') +
              `</tr>`
            )
          })
          .join('')

  const totalsRow =
    clearedLines.length === 0
      ? ''
      : `<tr>` +
        td(escapeHtml(s.print.totals), 'end', `background:${C.tint};font-weight:700`, 4) +
        td(money(debitTotal), 'end', `background:${C.tint};font-weight:700;white-space:nowrap`) +
        td(money(creditTotal), 'end', `background:${C.tint};font-weight:700;white-space:nowrap`) +
        td(money(opts.clearedBalanceCents), 'end', `background:${C.tint};font-weight:700;white-space:nowrap`) +
        `</tr>`

  const signatureCell = (label: string): string =>
    `<div style="flex:1 1 0;min-width:110px;padding-top:26px;border-bottom:1px solid ${C.mid};text-align:center;font-size:10.5px;color:${C.mid}">${escapeHtml(label)}</div>`

  return (
    `<div dir="${dir}" lang="${lang}" style="font-family:${font};color:${C.navy};background:${C.white};padding:2px;line-height:1.5">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:3px solid ${C.navy};padding-bottom:10px">` +
    `<div style="min-width:0">` +
    `<div style="font-size:19px;font-weight:800;color:${C.navy}">${escapeHtml(shopName.trim() || 'Barhomnz')}</div>` +
    `<div style="font-size:10.5px;color:${C.mid};margin-top:3px">${escapeHtml(s.print.appName)} · ${escapeHtml(s.print.statementOf)}</div>` +
    `</div>` +
    `<div style="text-align:end;min-width:0">` +
    `<div style="font-size:16px;font-weight:700;color:${C.deep}">${escapeHtml(s.print.title)}</div>` +
    `<div style="font-size:11px;color:${C.mid};margin-top:3px">${escapeHtml(s.print.asOf)}: ${dateLabel(draft.asOf)}</div>` +
    `</div>` +
    `</div>` +
    `<div style="display:flex;justify-content:space-between;gap:12px;margin-top:10px;font-size:11px">` +
    `<div><span style="color:${C.mid}">${escapeHtml(s.print.account)}:</span> <span style="font-weight:700">${escapeHtml(draft.account.code)} — ${accountName}</span></div>` +
    `<div style="white-space:nowrap"><span style="color:${C.mid}">${escapeHtml(s.print.asOf)}:</span> <span style="font-weight:700">${dateLabel(draft.asOf)}</span></div>` +
    `</div>` +
    `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px">` +
    summaryCell(s.print.bookBalance, money(draft.bookBalanceUsdCents)) +
    summaryCell(s.print.clearedBalance, money(opts.clearedBalanceCents)) +
    summaryCell(s.print.statementBalance, statementValue) +
    summaryCell(s.print.difference, differenceValue, differenceColor) +
    `</div>` +
    `<div style="margin-top:10px;font-size:11px;font-weight:600;color:${matched ? C.success : C.danger}">` +
    escapeHtml(matched ? s.print.matched : s.print.unmatched) +
    `</div>` +
    `<div style="margin-top:14px;padding:6px 10px;background:${C.tint};border:1px solid ${C.light};border-top:2px solid ${C.deep};font-size:12.5px;font-weight:700;color:${C.deep}">${escapeHtml(s.print.clearedLinesTitle)}</div>` +
    `<table style="width:100%;border-collapse:collapse;margin-top:6px">` +
    `<thead><tr>${th(s.print.thDate, 'center')}${th(s.print.thEntryNo, 'center')}${th(s.print.thDescription)}${th(s.print.thParty)}${th(s.print.thDebit, 'end')}${th(s.print.thCredit, 'end')}${th(s.print.thRunning, 'end')}</tr></thead>` +
    `<tbody>${rows}</tbody>` +
    (totalsRow ? `<tfoot>${totalsRow}</tfoot>` : '') +
    `</table>` +
    `<div style="display:flex;gap:18px;margin-top:26px">${signatureCell(s.print.preparedBy)}${signatureCell(s.print.reviewedBy)}${signatureCell(s.print.approvedBy)}</div>` +
    `<div style="margin-top:16px;border-top:1px solid ${C.light};padding-top:6px;display:flex;justify-content:space-between;gap:12px;font-size:10px;color:${C.mid}">` +
    `<span>${escapeHtml(s.print.generatedAt)} ${escapeHtml(printedAt)}</span>` +
    `<span>${escapeHtml(shopName.trim() || 'Barhomnz')} · Barhomnz</span>` +
    `</div>` +
    `</div>`
  )
}

/* -------------------------------------------------------------------------- */
/*  Metric tile                                                                */
/* -------------------------------------------------------------------------- */

function MetricTile({
  label,
  value,
  tone = 'ink',
  hint,
}: {
  label: string
  value: string
  tone?: 'ink' | 'success' | 'danger' | 'brand'
  hint?: string
}) {
  const toneClass: Record<'ink' | 'success' | 'danger' | 'brand', string> = {
    ink: 'text-ink',
    success: 'text-success',
    danger: 'text-danger',
    brand: 'text-brand',
  }
  return (
    <div className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
      <p className="text-[11.5px] font-medium text-muted">{label}</p>
      <p className={`num mt-1 font-display text-[18px] font-semibold leading-7 ${toneClass[tone]}`}>
        {value}
      </p>
      {hint ? <p className="mt-0.5 text-[11px] leading-4 text-muted">{hint}</p> : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Tab                                                                        */
/* -------------------------------------------------------------------------- */

export function BankReconciliationTab({ canManage = true }: { canManage?: boolean }) {
  const { lang } = useI18n()
  const s = tr(bankReconciliationStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const today = todayIso()

  const accountsState = useAsyncData<AccountDto[]>(async () => {
    const rows = await accountingApi.accounts.list({ active: '1' })
    return rows.filter(
      (account) =>
        !account.isGroup && account.systemKey !== null && CASH_KEYS.has(account.systemKey),
    )
  }, [])
  const accounts = accountsState.data ?? []

  const [accountId, setAccountId] = useState<number | null>(null)
  const [asOf, setAsOf] = useState(() => todayIso())

  // Default account: prefer bank, then cash, then the first eligible account.
  useEffect(() => {
    if (accounts.length === 0) return
    setAccountId((current) => {
      if (current !== null && accounts.some((account) => account.id === current)) return current
      const preferred =
        accounts.find((account) => account.systemKey === 'bank') ??
        accounts.find((account) => account.systemKey === 'cash') ??
        accounts[0]
      return preferred ? preferred.id : null
    })
  }, [accounts])

  const asOfValid = isIsoDate(asOf) && asOf <= today

  const draftState = useAsyncData<BankReconciliationDraftDto | null>(async () => {
    if (accountId === null || !asOfValid) return null
    return bankReconciliationApi.listDraft({ accountId, asOf })
  }, [accountId, asOf, asOfValid])
  const draft = draftState.data
  const draftMatches =
    draft !== null && draft.account.id === accountId && draft.asOf === asOf
  const currentDraft = draftMatches ? draft : null

  const [clearedIds, setClearedIds] = useState<Set<number>>(() => new Set())
  const [statementText, setStatementText] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<BankReconciliationDto | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Changing the account or as-of date resets local draft edits.
  useEffect(() => {
    setClearedIds(new Set())
    setStatementText('')
    setNote('')
  }, [accountId, asOf])

  // Each fresh draft seeds the cleared snapshot (and the matching statement
  // balance when the latest saved reconciliation is for the same date).
  useEffect(() => {
    if (draft === null) return
    setClearedIds(
      new Set(draft.lines.filter((line) => line.cleared).map((line) => line.journalLineId)),
    )
    const last = draft.lastReconciliation
    if (last !== null && last.statementDate === draft.asOf) {
      setStatementText(toMajorInput(last.statementBalanceUsdCents, 'USD'))
    } else {
      setStatementText('')
    }
  }, [draft])

  const lines = currentDraft?.lines ?? []
  const clearedBalanceCents = useMemo(
    () =>
      lines.reduce(
        (sum, line) =>
          clearedIds.has(line.journalLineId)
            ? sum + line.debitUsdCents - line.creditUsdCents
            : sum,
        0,
      ),
    [lines, clearedIds],
  )
  const statementCents = parseStatementCents(statementText)
  const differenceCents =
    statementCents === null ? null : statementCents - clearedBalanceCents
  const matched = statementCents !== null && differenceCents === 0

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function toggleLine(journalLineId: number) {
    setClearedIds((prev) => {
      const next = new Set(prev)
      if (next.has(journalLineId)) next.delete(journalLineId)
      else next.add(journalLineId)
      return next
    })
  }

  function selectAllLines() {
    setClearedIds(new Set(lines.map((line) => line.journalLineId)))
  }

  function clearAllLines() {
    setClearedIds(new Set())
  }

  async function handleSave() {
    if (!canManage || saving || accountId === null || currentDraft === null) return
    if (statementCents === null || !asOfValid) return
    setSaving(true)
    try {
      await bankReconciliationApi.create({
        accountId,
        statementDate: asOf,
        statementBalanceUsdCents: statementCents,
        clearedLineIds: Array.from(clearedIds).sort((a, b) => a - b),
        note: note.trim() || undefined,
        clientRequestId: newClientRequestId(),
      })
      toast.success(s.draft.savedToast)
      setNote('')
      await draftState.reload()
    } catch (err) {
      toast.error(reconciliationErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await bankReconciliationApi.remove(deleteTarget.id)
      toast.success(s.history.deletedToast)
      setDeleteTarget(null)
      await draftState.reload()
    } catch (err) {
      toast.error(reconciliationErrorText(err, s))
      setDeleteTarget(null)
      void draftState.reload()
    } finally {
      setDeleting(false)
    }
  }

  function handleRestore(rec: BankReconciliationDto) {
    if (rec.statementDate === asOf) {
      setClearedIds(new Set(rec.clearedLineIds))
      setStatementText(toMajorInput(rec.statementBalanceUsdCents, 'USD'))
      setNote(rec.note ?? '')
    } else {
      setAsOf(rec.statementDate)
    }
  }

  function handlePrint() {
    if (!currentDraft) return
    const html = buildReconciliationPrintHtml({
      shopName,
      lang,
      s,
      draft: currentDraft,
      clearedIds,
      statementCents,
      clearedBalanceCents,
      differenceCents,
    })
    const accountName = localizedPair(currentDraft.account, lang, currentDraft.account.code)
    printDocumentHtml(html, {
      title: `${s.print.title} — ${accountName} — ${shopName}`,
    })
  }

  /* ---- Accounts gate ------------------------------------------------ */

  if (accountsState.data === null && accountsState.loading) {
    return (
      <Card className="space-y-4 p-4 sm:p-5">
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-10 w-28 rounded-xl" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Skeleton className="h-10 rounded-xl" />
          <Skeleton className="h-10 rounded-xl" />
        </div>
        <Skeleton className="h-56 rounded-2xl" />
      </Card>
    )
  }

  if (accountsState.data === null && accountsState.error !== null) {
    return (
      <LoadErrorCard
        title={s.common.loadErrorTitle}
        description={reconciliationErrorText(accountsState.error, s)}
        retryLabel={s.common.retry}
        onRetry={() => void accountsState.reload()}
      />
    )
  }

  if (accounts.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<Landmark className="size-6" />}
          title={s.emptyAccounts.title}
          description={s.emptyAccounts.description}
          action={
            accountsState.error !== null ? (
              <Button variant="secondary" onClick={() => void accountsState.reload()}>
                {s.common.retry}
              </Button>
            ) : undefined
          }
        />
      </Card>
    )
  }

  const showDraftSkeleton =
    draftState.loading && currentDraft === null && asOfValid && accountId !== null
  const showDraftError =
    draftState.error !== null && currentDraft === null && asOfValid && accountId !== null
  const canSave =
    canManage &&
    !saving &&
    currentDraft !== null &&
    accountId !== null &&
    asOfValid &&
    statementCents !== null
  const invalidStatement = statementText.trim() !== '' && statementCents === null

  return (
    <div className="space-y-4">
      {draftState.error !== null && currentDraft !== null ? (
        <RefreshErrorBanner
          message={reconciliationErrorText(draftState.error, s)}
          retryLabel={s.common.retry}
          onRetry={() => void draftState.reload()}
        />
      ) : null}

      <Card className="p-3 sm:p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
          <Field label={s.accountLabel} htmlFor="bank-rec-account" className="lg:col-span-5">
            <Select
              id="bank-rec-account"
              value={accountId === null ? '' : String(accountId)}
              onChange={(e) => setAccountId(e.target.value ? Number(e.target.value) : null)}
              disabled={saving}
            >
              {accountId === null ? (
                <option value="" disabled>
                  {s.accountPlaceholder}
                </option>
              ) : null}
              {accounts.map((account) => (
                <option key={account.id} value={String(account.id)}>
                  {account.code} — {localizedPair(account, lang)}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label={s.asOfLabel}
            hint={s.asOfHint}
            htmlFor="bank-rec-asof"
            className="lg:col-span-3"
            error={!asOfValid ? s.invalidAsOf : undefined}
          >
            <Input
              id="bank-rec-asof"
              type="date"
              value={asOf}
              max={today}
              onChange={(e) => setAsOf(e.target.value)}
              invalid={!asOfValid}
              disabled={saving}
              dir="ltr"
              className="num text-start"
            />
          </Field>
          <div className="flex items-end justify-end gap-2 lg:col-span-4">
            <Button
              variant="secondary"
              size="icon"
              aria-label={s.common.refresh}
              title={s.common.refresh}
              onClick={() => void draftState.reload()}
              disabled={draftState.loading || !asOfValid}
            >
              <RefreshCw
                className={'size-4' + (draftState.loading ? ' animate-spin' : '')}
              />
            </Button>
            <Button
              variant="secondary"
              icon={<Printer className="size-4" />}
              onClick={handlePrint}
              disabled={currentDraft === null}
            >
              {s.buttons.print}
            </Button>
          </div>
        </div>
      </Card>

      {!asOfValid ? (
        <InlineAlert tone="danger">{s.invalidAsOf}</InlineAlert>
      ) : showDraftSkeleton ? (
        <Card className="space-y-4 p-4 sm:p-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className="h-20 rounded-2xl" />
            ))}
          </div>
          <Skeleton className="h-64 rounded-2xl" />
        </Card>
      ) : showDraftError ? (
        <LoadErrorCard
          title={s.common.loadErrorTitle}
          description={reconciliationErrorText(draftState.error, s)}
          retryLabel={s.common.retry}
          onRetry={() => void draftState.reload()}
        />
      ) : currentDraft === null ? null : (
        <>
          {/* Balances + statement input */}
          <Card className="overflow-hidden">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <CardHeader
                title={s.title}
                subtitle={s.subtitle}
                icon={<Landmark className="size-5" />}
                action={
                  <Badge tone={matched ? 'success' : 'warning'} dot>
                    {matched ? s.cards.matched : s.cards.unmatched}
                  </Badge>
                }
              />
            </div>
            <div className="space-y-3 px-4 py-4 sm:px-5">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <MetricTile
                  label={s.cards.bookBalance}
                  value={formatUsd(currentDraft.bookBalanceUsdCents, lang)}
                  hint={s.cards.bookHint}
                />
                <MetricTile
                  label={s.cards.clearedBalance}
                  value={formatUsd(clearedBalanceCents, lang)}
                  hint={s.cards.clearedHint}
                />
                <div className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
                  <Field
                    label={s.cards.statementBalance}
                    hint={s.cards.statementHint}
                    htmlFor="bank-rec-statement"
                    error={invalidStatement ? s.draft.invalidStatement : undefined}
                  >
                    <Input
                      id="bank-rec-statement"
                      value={statementText}
                      onChange={(e) => setStatementText(e.target.value)}
                      placeholder={s.cards.statementPlaceholder}
                      inputMode="decimal"
                      autoComplete="off"
                      dir="ltr"
                      className="num text-start"
                      invalid={invalidStatement}
                      disabled={saving || !canManage}
                    />
                  </Field>
                </div>
                <MetricTile
                  label={s.cards.difference}
                  value={
                    statementCents === null
                      ? '—'
                      : matched
                        ? s.cards.matched
                        : formatUsd(differenceCents ?? 0, lang)
                  }
                  tone={
                    statementCents === null ? 'ink' : matched ? 'success' : 'danger'
                  }
                  hint={s.cards.differenceHint}
                />
              </div>
              <InlineAlert tone="info" icon={<Info className="size-4" />}>
                {s.draft.info}
              </InlineAlert>
              {currentDraft.lastReconciliation !== null ? (
                <p className="text-[11.5px] text-muted">
                  {fill(s.cards.lastStatementHint, {
                    date: formatBusinessDate(
                      currentDraft.lastReconciliation.statementDate,
                      lang,
                    ),
                  })}
                </p>
              ) : null}
            </div>
          </Card>

          {/* Lines */}
          <Card className="overflow-hidden">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <CardHeader
                title={s.lines.title}
                subtitle={s.lines.subtitle}
                icon={<ListTree className="size-5" />}
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={selectAllLines}
                      disabled={!canManage || saving || lines.length === 0}
                    >
                      {s.lines.selectAll}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={clearAllLines}
                      disabled={!canManage || saving || clearedIds.size === 0}
                    >
                      {s.lines.clearAll}
                    </Button>
                  </div>
                }
              />
            </div>
            {draftState.loading && lines.length === 0 ? (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[980px] text-start text-sm">
                  <tbody>
                    <TableSkeleton rows={5} cols={8} />
                  </tbody>
                </table>
              </div>
            ) : lines.length === 0 ? (
              <EmptyState
                compact
                icon={<ListTree className="size-5" />}
                title={s.lines.emptyTitle}
                description={s.lines.emptyDescription}
              />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[980px] text-start text-sm">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                        {s.lines.thDate}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.lines.thEntryNo}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.lines.thDescription}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.lines.thParty}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.lines.thDebit}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.lines.thCredit}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.lines.thRunning}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-center font-medium">
                        {s.lines.thCleared}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line) => {
                      const cleared = clearedIds.has(line.journalLineId)
                      return (
                        <tr
                          key={line.journalLineId}
                          className={
                            'border-t border-line/70 transition-colors hover:bg-surface-2/50' +
                            (cleared ? ' bg-success-soft/20' : '')
                          }
                        >
                          <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                            {formatBusinessDate(line.entryDate, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-[12px] text-ink">
                            {line.entryNo}
                          </td>
                          <td className="px-3 py-2.5">
                            <p
                              className="max-w-[260px] truncate text-[12.5px] text-ink"
                              title={line.description}
                            >
                              {line.description}
                            </p>
                            {line.memo?.trim() || line.sourceRef?.trim() ? (
                              <p className="mt-0.5 max-w-[260px] truncate text-[11px] text-muted">
                                {[line.memo?.trim(), line.sourceRef?.trim()]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-3 py-2.5 text-[12.5px] text-ink">
                            {line.partyName?.trim() || '—'}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                            {line.debitUsdCents > 0 ? formatUsd(line.debitUsdCents, lang) : '—'}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                            {line.creditUsdCents > 0 ? formatUsd(line.creditUsdCents, lang) : '—'}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                            {formatUsd(line.runningBalanceUsdCents, lang)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-center">
                            <input
                              type="checkbox"
                              checked={cleared}
                              onChange={() => toggleLine(line.journalLineId)}
                              aria-label={fill(s.lines.toggleAria, { no: line.entryNo })}
                              disabled={!canManage || saving}
                              className="size-4 cursor-pointer accent-[var(--brand)] disabled:cursor-not-allowed"
                            />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="space-y-3 border-t border-line px-4 py-4 sm:px-5">
              <Field label={s.draft.note} htmlFor="bank-rec-note">
                <Textarea
                  id="bank-rec-note"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={s.draft.notePlaceholder}
                  rows={2}
                  maxLength={1000}
                  disabled={saving || !canManage}
                />
              </Field>
              {canManage ? (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {invalidStatement ? (
                    <span className="text-[11.5px] text-danger">{s.draft.invalidStatement}</span>
                  ) : null}
                  <Button
                    icon={<Check className="size-4" />}
                    loading={saving}
                    disabled={!canSave}
                    onClick={() => void handleSave()}
                  >
                    {saving ? s.draft.saving : s.draft.save}
                  </Button>
                </div>
              ) : null}
            </div>
          </Card>

          {/* History */}
          <Card className="overflow-hidden">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <CardHeader
                title={s.history.title}
                subtitle={s.history.subtitle}
                icon={<History className="size-5" />}
              />
            </div>
            {currentDraft.history.length === 0 ? (
              <EmptyState
                compact
                icon={<History className="size-5" />}
                title={s.history.emptyTitle}
                description={s.history.emptyDescription}
              />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[1080px] text-start text-sm">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                        {s.history.thStatementDate}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.history.thBook}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.history.thCleared}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.history.thStatement}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-center font-medium">
                        {s.history.thDifference}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.history.thNote}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.history.thCreatedBy}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.history.thCreatedAt}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                        {s.history.thActions}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {currentDraft.history.map((rec) => {
                      const recMatched = rec.differenceUsdCents === 0
                      return (
                        <tr
                          key={rec.id}
                          className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                        >
                          <td className="num whitespace-nowrap px-4 py-3 text-[12.5px] font-medium text-ink">
                            {formatBusinessDate(rec.statementDate, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                            {formatUsd(rec.bookBalanceUsdCents, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                            {formatUsd(rec.clearedBalanceUsdCents, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                            {formatUsd(rec.statementBalanceUsdCents, lang)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-3 text-center">
                            <Badge tone={recMatched ? 'success' : 'danger'} dot>
                              {recMatched ? s.cards.matched : formatUsd(rec.differenceUsdCents, lang)}
                            </Badge>
                          </td>
                          <td className="px-3 py-3 text-[12px] text-muted">
                            <p className="max-w-[200px] truncate" title={rec.note ?? undefined}>
                              {rec.note?.trim() || '—'}
                            </p>
                          </td>
                          <td className="px-3 py-3 text-[12px] text-muted">
                            {rec.createdBy?.trim() || '—'}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-[12px] text-muted">
                            {formatDateTime(rec.createdAt, lang)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-end">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(s.history.restoreAria, {
                                  date: formatBusinessDate(rec.statementDate, lang),
                                })}
                                title={fill(s.history.restoreAria, {
                                  date: formatBusinessDate(rec.statementDate, lang),
                                })}
                                onClick={() => handleRestore(rec)}
                                disabled={saving || deleting}
                              >
                                <Undo2 className="size-4" />
                              </Button>
                              {canManage ? (
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={fill(s.history.deleteAria, {
                                    date: formatBusinessDate(rec.statementDate, lang),
                                  })}
                                  title={fill(s.history.deleteAria, {
                                    date: formatBusinessDate(rec.statementDate, lang),
                                  })}
                                  onClick={() => setDeleteTarget(rec)}
                                  disabled={saving || deleting}
                                  className="text-danger hover:bg-danger-soft"
                                >
                                  <Trash2 className="size-4" />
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
          </Card>
        </>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.history.deleteTitle}
        description={
          deleteTarget
            ? fill(s.history.deleteDescription, {
                date: formatBusinessDate(deleteTarget.statementDate, lang),
              })
            : undefined
        }
        confirmLabel={s.history.deleteConfirm}
        cancelLabel={s.history.deleteCancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      />
    </div>
  )
}

export default BankReconciliationTab

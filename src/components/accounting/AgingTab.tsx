/**
 * Accounting · AR/AP aging tab (v5.0 advanced accounting suite).
 *
 * Filters by party type (customers receivables / suppliers payables) and an
 * as-of date, shows bucket StatCards, a per-party table with expandable
 * document drill-down (original, outstanding, due date, days overdue),
 * totals, a ledger-difference note for advances, and a FOREST MIST print
 * document built with `printDocumentHtml`.
 */
import { Fragment, useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Printer,
  ReceiptText,
  RefreshCw,
  TriangleAlert,
  Truck,
  Users,
  Wallet,
} from 'lucide-react'
import { ApiRequestError } from '../../lib/api'
import {
  agingApi,
  type AgingBucketKey,
  type AgingDocumentDto,
  type AgingPartyDto,
  type AgingPartyType,
  type AgingReportDto,
} from '../../lib/agingApi'
import { formatBusinessDate, formatMoney, formatNumber } from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { useAppStore } from '../../store/useAppStore'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import agingStrings, { type AgingStrings } from '../../i18n/v2/aging'
import type { BadgeTone } from '../kit'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Segmented,
  Skeleton,
  StatCard,
} from '../kit'
import {
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  RefreshErrorBanner,
  TableSkeleton,
  todayIso,
  useAsyncData,
} from './shared'

const BUCKET_TONE: Record<AgingBucketKey, BadgeTone> = {
  current: 'info',
  d1_30: 'brand',
  d31_60: 'warning',
  d61_90: 'accent',
  d90plus: 'danger',
}

function agingErrorText(err: unknown, s: AgingStrings): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'VALIDATION_ERROR') return s.errors.validation
    if (err.code === 'NETWORK_ERROR') return s.errors.network
    return err.message || s.errors.generic
  }
  if (err instanceof Error && err.message) return err.message
  return s.errors.generic
}

function partyNameOf(party: AgingPartyDto, s: AgingStrings): string {
  const name = party.partyName?.trim()
  return name ? name : s.table.unnamed
}

function partyRowKey(party: AgingPartyDto, index: number): string {
  return party.partyId !== null
    ? `id:${party.partyId}`
    : `row:${index}:${party.partyName ?? ''}`
}

/* -------------------------------------------------------------------------- */
/*  Printable aging report (FOREST MIST palette, inline styles)               */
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

function buildAgingPrintHtml(
  data: AgingReportDto,
  opts: { shopName: string; lang: Lang; s: AgingStrings },
): string {
  const { shopName, lang, s } = opts
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const font = "'Segoe UI', Tahoma, Arial, sans-serif"
  const title = data.partyType === 'customer' ? s.print.customerTitle : s.print.supplierTitle
  const money = (cents: number): string => escapeHtml(formatMoney(cents, 'USD', lang))
  const date = (value: string): string => escapeHtml(formatBusinessDate(value, lang))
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
    `<th style="padding:6px 7px;border:1px solid ${PRINT_COLORS.mid};background:${PRINT_COLORS.deep};color:${PRINT_COLORS.white};font-size:10.5px;font-weight:600;text-align:${align};white-space:nowrap">${escapeHtml(label)}</th>`
  const td = (
    html: string,
    align: 'start' | 'end' | 'center' = 'start',
    extra = '',
  ): string =>
    `<td style="padding:5px 7px;border:1px solid ${PRINT_COLORS.light};font-size:10.5px;color:${PRINT_COLORS.navy};text-align:${align};vertical-align:top;${extra}">${html}</td>`

  const partyRows = data.parties
    .map((party) => {
      const name = escapeHtml(partyNameOf(party, s))
      const phone = party.phone?.trim() ? ` · <span dir="ltr">${escapeHtml(party.phone)}</span>` : ''
      return `<tr>
        ${td(`<strong>${name}</strong>${phone}`)}
        ${td(escapeHtml(party.paymentTermDays > 0 ? fill(s.print.termValue, { days: party.paymentTermDays }) : s.print.termNone), 'center')}
        ${td(escapeHtml(party.creditLimitUsdCents !== null && party.creditLimitUsdCents > 0 ? money(party.creditLimitUsdCents) : s.print.noLimit), 'end')}
        ${td(money(party.totalUsdCents), 'end', 'font-weight:600')}
        ${td(money(party.buckets.current), 'end')}
        ${td(money(party.buckets.d1_30), 'end')}
        ${td(money(party.buckets.d31_60), 'end')}
        ${td(money(party.buckets.d61_90), 'end')}
        ${td(money(party.buckets.d90plus), 'end')}
      </tr>`
    })
    .join('')
  const partyHeader = `<tr>
    ${th(s.print.party)}
    ${th(s.print.term, 'center')}
    ${th(s.print.limit, 'end')}
    ${th(s.print.total, 'end')}
    ${th(s.print.current, 'end')}
    ${th(s.print.d1_30, 'end')}
    ${th(s.print.d31_60, 'end')}
    ${th(s.print.d61_90, 'end')}
    ${th(s.print.d90plus, 'end')}
  </tr>`
  const totalsRow = `<tr style="background:${PRINT_COLORS.tint}">
    ${td(escapeHtml(s.print.totals), 'start', 'font-weight:700')}
    ${td(s.print.none, 'center')}
    ${td(s.print.none, 'end')}
    ${td(money(data.totals.totalUsdCents), 'end', 'font-weight:700')}
    ${td(money(data.totals.current), 'end', 'font-weight:700')}
    ${td(money(data.totals.d1_30), 'end', 'font-weight:700')}
    ${td(money(data.totals.d31_60), 'end', 'font-weight:700')}
    ${td(money(data.totals.d61_90), 'end', 'font-weight:700')}
    ${td(money(data.totals.d90plus), 'end', 'font-weight:700')}
  </tr>`

  const documentSections = data.parties
    .map((party) => {
      const rows = party.documents
        .map((doc) => {
          const row: AgingDocumentDto = doc
          const overdue =
            row.daysOverdue > 0
              ? fill(s.documents.daysValue, { days: row.daysOverdue })
              : s.documents.notOverdue
          return `<tr>
            ${td(date(row.date), 'center')}
            ${td(date(row.dueDate), 'center')}
            ${td(escapeHtml(row.ref ?? s.print.none))}
            ${td(escapeHtml(row.description ?? s.print.none))}
            ${td(escapeHtml(overdue), 'center', row.daysOverdue > 0 ? `color:${PRINT_COLORS.danger};font-weight:600` : '')}
            ${td(money(row.originalUsdCents), 'end')}
            ${td(money(row.outstandingUsdCents), 'end', 'font-weight:600')}
            ${td(escapeHtml(s.buckets[row.bucket]), 'center')}
          </tr>`
        })
        .join('')
      return `<div style="margin-top:14px;page-break-inside:avoid">
        <h3 style="margin:0 0 4px;font-size:11.5px;color:${PRINT_COLORS.deep}">${escapeHtml(fill(s.print.documentsTitle, { name: partyNameOf(party, s) }))}</h3>
        <table style="width:100%;border-collapse:collapse">
          <thead><tr>
            ${th(s.print.thDate, 'center')}
            ${th(s.print.thDueDate, 'center')}
            ${th(s.print.thRef)}
            ${th(s.print.thDescription)}
            ${th(s.print.thDays, 'center')}
            ${th(s.print.thOriginal, 'end')}
            ${th(s.print.thOutstanding, 'end')}
            ${th('', 'center')}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`
    })
    .join('')

  const note =
    data.differenceUsdCents !== 0
      ? `<p style="margin:10px 0 0;padding:8px 10px;border:1px solid ${PRINT_COLORS.light};background:${PRINT_COLORS.tint};font-size:10.5px;color:${PRINT_COLORS.navy}">
           ${escapeHtml(fill(s.notes.ledgerTotal, { amount: formatMoney(data.ledgerTotalUsdCents, 'USD', lang) }))} ·
           ${escapeHtml(fill(s.print.difference, { amount: formatMoney(data.differenceUsdCents, 'USD', lang) }))}
         </p>`
      : `<p style="margin:10px 0 0;font-size:10.5px;color:${PRINT_COLORS.mid}">${escapeHtml(fill(s.notes.ledgerTotal, { amount: formatMoney(data.ledgerTotalUsdCents, 'USD', lang) }))}</p>`

  return `<div dir="${dir}" style="font-family:${font};color:${PRINT_COLORS.navy};background:${PRINT_COLORS.white};padding:4px 2px">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:2px solid ${PRINT_COLORS.deep};padding-bottom:8px">
      <div>
        <div style="font-size:11px;color:${PRINT_COLORS.mid}">${escapeHtml(shopName)}</div>
        <h1 style="margin:2px 0 0;font-size:17px;color:${PRINT_COLORS.navy}">${escapeHtml(title)}</h1>
      </div>
      <div style="text-align:${dir === 'rtl' ? 'left' : 'right'};font-size:10.5px;color:${PRINT_COLORS.mid}">
        <div>${escapeHtml(s.print.asOf)}: <strong style="color:${PRINT_COLORS.navy}">${date(data.asOf)}</strong></div>
        <div>${escapeHtml(s.print.printedAt)}: ${escapeHtml(printedAt)}</div>
      </div>
    </div>
    <table style="width:100%;border-collapse:collapse;margin-top:10px">
      <thead>${partyHeader}</thead>
      <tbody>${partyRows}</tbody>
      <tfoot>${totalsRow}</tfoot>
    </table>
    ${note}
    ${documentSections}
  </div>`
}

/* -------------------------------------------------------------------------- */
/*  Component                                                                 */
/* -------------------------------------------------------------------------- */

export interface AgingTabProps {
  canManage?: boolean
}

export function AgingTab(_props: AgingTabProps) {
  const { lang } = useI18n()
  const s = tr(agingStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  const [partyType, setPartyType] = useState<AgingPartyType>('customer')
  const [asOfInput, setAsOfInput] = useState(() => todayIso())
  const [appliedAsOf, setAppliedAsOf] = useState(() => todayIso())
  const [dateError, setDateError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  const state = useAsyncData<AgingReportDto>(
    () => agingApi.get({ partyType, asOf: appliedAsOf }),
    [partyType, appliedAsOf, refreshTick],
  )

  const data = state.data
  const loadingInitial = state.loading && data === null
  const fatalError = state.error !== null && data === null
  const parties = useMemo(() => data?.parties ?? [], [data])

  const applyDate = () => {
    const value = asOfInput.trim()
    if (!isIsoDate(value)) {
      setDateError(s.filters.invalidDate)
      return
    }
    setDateError(null)
    setExpanded(new Set())
    if (value === appliedAsOf) setRefreshTick((tick) => tick + 1)
    else setAppliedAsOf(value)
  }

  const changePartyType = (next: AgingPartyType) => {
    if (next === partyType) return
    setExpanded(new Set())
    setPartyType(next)
  }

  const toggleParty = (key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handlePrint = () => {
    if (!data) return
    const html = buildAgingPrintHtml(data, { shopName, lang, s })
    printDocumentHtml(html, { title: `${s.actions.printTitle} — ${shopName}` })
  }

  const emptyTitle =
    data?.partyType === 'supplier' ? s.states.emptySupplier : s.states.emptyCustomer

  return (
    <div className="space-y-4">
      {state.error !== null && data !== null ? (
        <RefreshErrorBanner
          message={agingErrorText(state.error, s)}
          retryLabel={s.states.retry}
          onRetry={() => void state.reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="font-display text-[16px] font-semibold text-ink">{s.title}</h2>
              <Badge tone="neutral">{s.filters.partyType}</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                icon={<Printer className="size-4" />}
                onClick={handlePrint}
                disabled={!data || state.loading}
              >
                {s.actions.print}
              </Button>
              <Button
                variant="secondary"
                size="icon"
                aria-label={s.filters.refreshAria}
                title={s.filters.refresh}
                onClick={() => void state.reload()}
                disabled={state.loading}
              >
                <RefreshCw className={'size-4' + (state.loading ? ' animate-spin' : '')} />
              </Button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={s.filters.partyType}>
              <Segmented<AgingPartyType>
                value={partyType}
                onChange={changePartyType}
                options={[
                  {
                    value: 'customer',
                    label: s.filters.customer,
                    icon: <Users className="size-4" />,
                  },
                  {
                    value: 'supplier',
                    label: s.filters.supplier,
                    icon: <Truck className="size-4" />,
                  },
                ]}
              />
            </Field>
            <Field label={s.filters.asOf} error={dateError}>
              <div className="flex items-center gap-2">
                <Input
                  type="date"
                  value={asOfInput}
                  onChange={(event) => {
                    setAsOfInput(event.target.value)
                    if (dateError) setDateError(null)
                  }}
                  aria-label={s.filters.asOf}
                  className="num h-9 w-[150px]"
                  invalid={Boolean(dateError)}
                />
                <Button size="sm" onClick={applyDate} disabled={state.loading}>
                  {s.filters.apply}
                </Button>
              </div>
            </Field>
          </div>
        </div>

        {loadingInitial ? (
          <div className="space-y-4 p-4 sm:p-5">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              {[0, 1, 2, 3, 4, 5].map((index) => (
                <Skeleton key={index} className="h-[92px] rounded-[20px]" />
              ))}
            </div>
            <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[960px] text-start text-sm">
                <tbody>
                  <TableSkeleton rows={5} cols={8} />
                </tbody>
              </table>
            </div>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={s.states.loadError}
              description={agingErrorText(state.error, s)}
              retryLabel={s.states.retry}
              onRetry={() => void state.reload()}
            />
          </div>
        ) : data === null ? null : (
          <div className="space-y-4 p-4 sm:p-5">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <StatCard
                label={s.stats.total}
                value={formatUsd(data.totals.totalUsdCents, lang)}
                hint={s.stats.totalHint}
                icon={<Wallet className="size-5" />}
                tone="brand"
              />
              <StatCard
                label={s.stats.current}
                value={formatUsd(data.totals.current, lang)}
                hint={s.stats.currentHint}
                icon={<Clock className="size-5" />}
                tone="success"
              />
              <StatCard
                label={s.stats.d1_30}
                value={formatUsd(data.totals.d1_30, lang)}
                hint={s.stats.d1_30Hint}
                icon={<ReceiptText className="size-5" />}
                tone="info"
              />
              <StatCard
                label={s.stats.d31_60}
                value={formatUsd(data.totals.d31_60, lang)}
                hint={s.stats.d31_60Hint}
                icon={<Clock className="size-5" />}
                tone="warning"
              />
              <StatCard
                label={s.stats.d61_90}
                value={formatUsd(data.totals.d61_90, lang)}
                hint={s.stats.d61_90Hint}
                icon={<Clock className="size-5" />}
                tone="accent"
              />
              <StatCard
                label={s.stats.d90plus}
                value={formatUsd(data.totals.d90plus, lang)}
                hint={s.stats.d90plusHint}
                icon={<TriangleAlert className="size-5" />}
                tone="danger"
              />
            </div>

            {data.differenceUsdCents !== 0 ? (
              <InlineAlert tone="info" icon={<TriangleAlert className="size-4" />}>
                <span className="block font-semibold">
                  {data.differenceUsdCents < 0 ? s.notes.advancesTitle : s.notes.differenceTitle}
                </span>
                <span>
                  {data.differenceUsdCents < 0
                    ? fill(s.notes.advances, {
                        amount: formatUsd(Math.abs(data.differenceUsdCents), lang),
                      })
                    : fill(s.notes.difference, {
                        amount: formatUsd(data.differenceUsdCents, lang),
                      })}{' '}
                  · {fill(s.notes.ledgerTotal, { amount: formatUsd(data.ledgerTotalUsdCents, lang) })}
                </span>
              </InlineAlert>
            ) : (
              <p className="text-[11.5px] text-muted">
                {fill(s.notes.ledgerTotal, { amount: formatUsd(data.ledgerTotalUsdCents, lang) })}
              </p>
            )}

            <Card className="overflow-hidden">
              <CardHeader
                title={
                  data.partyType === 'supplier'
                    ? s.filters.supplierTitle
                    : s.filters.customerTitle
                }
                subtitle={formatBusinessDate(data.asOf, lang)}
                icon={<Wallet className="size-5" />}
                className="border-b border-line px-4 py-3.5 sm:px-5"
              />
              {parties.length === 0 ? (
                <EmptyState
                  icon={<Wallet className="size-6" />}
                  title={emptyTitle}
                  description={s.states.emptyDesc}
                />
              ) : (
                <div className="thin-scroll overflow-x-auto">
                  <table className="w-full min-w-[1040px] border-collapse text-[12.5px]">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th className="px-4 py-2.5 text-start font-medium">{s.table.party}</th>
                        <th className="px-3 py-2.5 text-end font-medium">{s.table.total}</th>
                        <th className="px-3 py-2.5 text-end font-medium">{s.table.current}</th>
                        <th className="px-3 py-2.5 text-end font-medium">{s.table.d1_30}</th>
                        <th className="px-3 py-2.5 text-end font-medium">{s.table.d31_60}</th>
                        <th className="px-3 py-2.5 text-end font-medium">{s.table.d61_90}</th>
                        <th className="px-3 py-2.5 text-end font-medium">{s.table.d90plus}</th>
                        <th className="w-10 px-2 py-2.5" aria-hidden="true" />
                      </tr>
                    </thead>
                    <tbody>
                      {parties.map((party, index) => {
                        const key = partyRowKey(party, index)
                        const isExpanded = expanded.has(key)
                        const name = partyNameOf(party, s)
                        const toggleLabel = fill(
                          isExpanded ? s.table.collapseAria : s.table.expandAria,
                          { name },
                        )
                        const hasLimit =
                          party.creditLimitUsdCents !== null &&
                          party.creditLimitUsdCents > 0
                        const limitValue = hasLimit ? (party.creditLimitUsdCents as number) : null
                        const overLimit = limitValue !== null && party.totalUsdCents > limitValue
                        return (
                          <Fragment key={key}>
                            <tr
                              className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/40"
                            >
                              <td className="px-4 py-3 align-top">
                                <div className="font-semibold text-ink">{name}</div>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                  <Badge tone="neutral" className="px-1.5 py-0 text-[10.5px] leading-4">
                                    {party.paymentTermDays > 0
                                      ? fill(s.table.term, { days: party.paymentTermDays })
                                      : s.table.noTerm}
                                  </Badge>
                                  <Badge
                                    tone={overLimit ? 'danger' : 'neutral'}
                                    className="num px-1.5 py-0 text-[10.5px] leading-4"
                                  >
                                    {limitValue !== null
                                      ? fill(s.table.creditLimit, {
                                          limit: formatUsd(limitValue, lang),
                                        })
                                      : s.table.noLimit}
                                  </Badge>
                                  {overLimit ? (
                                    <Badge tone="danger" dot className="px-1.5 py-0 text-[10.5px] leading-4">
                                      {s.table.overLimit}
                                    </Badge>
                                  ) : null}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                                  {party.phone ? (
                                    <span dir="ltr" className="num">
                                      {party.phone}
                                    </span>
                                  ) : null}
                                  <span>
                                    {fill(s.table.openCount, { count: party.documents.length })}
                                  </span>
                                </div>
                              </td>
                              <td className="num whitespace-nowrap px-3 py-3 text-end align-top font-semibold text-ink">
                                {formatUsd(party.totalUsdCents, lang)}
                              </td>
                              <td className="num whitespace-nowrap px-3 py-3 text-end align-top text-ink">
                                {formatUsd(party.buckets.current, lang)}
                              </td>
                              <td className="num whitespace-nowrap px-3 py-3 text-end align-top text-ink">
                                {formatUsd(party.buckets.d1_30, lang)}
                              </td>
                              <td className="num whitespace-nowrap px-3 py-3 text-end align-top text-ink">
                                {formatUsd(party.buckets.d31_60, lang)}
                              </td>
                              <td className="num whitespace-nowrap px-3 py-3 text-end align-top text-ink">
                                {formatUsd(party.buckets.d61_90, lang)}
                              </td>
                              <td
                                className={
                                  'num whitespace-nowrap px-3 py-3 text-end align-top ' +
                                  (party.buckets.d90plus > 0
                                    ? 'font-semibold text-danger'
                                    : 'text-ink')
                                }
                              >
                                {formatUsd(party.buckets.d90plus, lang)}
                              </td>
                              <td className="px-2 py-3 text-end align-top">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={toggleLabel}
                                  title={toggleLabel}
                                  aria-expanded={isExpanded}
                                  onClick={() => toggleParty(key)}
                                  className="text-muted"
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="size-4" />
                                  ) : (
                                    <ChevronRight className="size-4" />
                                  )}
                                </Button>
                              </td>
                            </tr>
                            {isExpanded ? (
                              <tr className="border-t border-line/70 bg-surface-2/30">
                                <td colSpan={8} className="px-4 py-3.5">
                                  {party.documents.length === 0 ? (
                                    <p className="text-[11.5px] text-muted">{s.documents.empty}</p>
                                  ) : (
                                    <div>
                                      <p className="mb-2 text-[11.5px] font-semibold text-ink">
                                        {fill(s.documents.title, { name })}
                                      </p>
                                      <div className="thin-scroll overflow-x-auto rounded-xl border border-line bg-surface">
                                        <table className="w-full min-w-[880px] border-collapse text-[11.5px]">
                                          <thead>
                                            <tr className="bg-surface-2/70 text-[10.5px] text-muted">
                                              <th className="px-3 py-2 text-center font-medium">
                                                {s.documents.date}
                                              </th>
                                              <th className="px-3 py-2 text-center font-medium">
                                                {s.documents.dueDate}
                                              </th>
                                              <th className="px-3 py-2 text-start font-medium">
                                                {s.documents.ref}
                                              </th>
                                              <th className="px-3 py-2 text-start font-medium">
                                                {s.documents.description}
                                              </th>
                                              <th className="px-3 py-2 text-center font-medium">
                                                {s.documents.daysOverdue}
                                              </th>
                                              <th className="px-3 py-2 text-end font-medium">
                                                {s.documents.original}
                                              </th>
                                              <th className="px-3 py-2 text-end font-medium">
                                                {s.documents.outstanding}
                                              </th>
                                              <th className="px-3 py-2 text-center font-medium">
                                                {s.documents.bucket}
                                              </th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {party.documents.map((doc) => (
                                              <tr
                                                key={`${doc.entryId}-${doc.dueDate}`}
                                                className="border-t border-line/70 align-top"
                                              >
                                                <td className="num whitespace-nowrap px-3 py-2 text-center text-ink">
                                                  {formatBusinessDate(doc.date, lang)}
                                                </td>
                                                <td className="num whitespace-nowrap px-3 py-2 text-center text-ink">
                                                  {formatBusinessDate(doc.dueDate, lang)}
                                                </td>
                                                <td className="px-3 py-2 text-start text-ink">
                                                  <div className="num font-medium">
                                                    {doc.ref ?? doc.entryNo}
                                                  </div>
                                                  <div className="num text-[10px] text-muted">
                                                    {doc.entryNo}
                                                  </div>
                                                </td>
                                                <td className="max-w-[260px] break-words px-3 py-2 text-start text-muted">
                                                  {doc.description ?? '—'}
                                                </td>
                                                <td
                                                  className={
                                                    'num whitespace-nowrap px-3 py-2 text-center ' +
                                                    (doc.daysOverdue > 0
                                                      ? 'font-semibold text-danger'
                                                      : 'text-muted')
                                                  }
                                                >
                                                  {doc.daysOverdue > 0
                                                    ? fill(s.documents.daysValue, {
                                                        days: doc.daysOverdue,
                                                      })
                                                    : s.documents.notOverdue}
                                                </td>
                                                <td className="num whitespace-nowrap px-3 py-2 text-end text-muted">
                                                  {formatUsd(doc.originalUsdCents, lang)}
                                                </td>
                                                <td className="num whitespace-nowrap px-3 py-2 text-end font-semibold text-ink">
                                                  {formatUsd(doc.outstandingUsdCents, lang)}
                                                </td>
                                                <td className="whitespace-nowrap px-3 py-2 text-center">
                                                  <Badge
                                                    tone={BUCKET_TONE[doc.bucket]}
                                                    className="px-1.5 py-0 text-[10px] leading-4"
                                                  >
                                                    {s.buckets[doc.bucket]}
                                                  </Badge>
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            ) : null}
                          </Fragment>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-line bg-surface-2/70 font-semibold text-ink">
                        <td className="px-4 py-2.5 text-start">{s.table.totals}</td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end">
                          {formatUsd(data.totals.totalUsdCents, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end">
                          {formatUsd(data.totals.current, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end">
                          {formatUsd(data.totals.d1_30, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end">
                          {formatUsd(data.totals.d31_60, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end">
                          {formatUsd(data.totals.d61_90, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end">
                          {formatUsd(data.totals.d90plus, lang)}
                        </td>
                        <td />
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </Card>

            {!state.loading && parties.length > 0 ? (
              <p className="text-[11px] text-muted">
                {formatNumber(parties.length, 0, 0, lang)} · {formatBusinessDate(data.asOf, lang)}
              </p>
            ) : null}
          </div>
        )}
      </Card>
    </div>
  )
}

export default AgingTab

/**
 * Accounting · Cash-flow forecast tab (v5.0 advanced accounting suite).
 *
 * Shows a 30/60/90-day projection: opening cash across cash/bank/wallet
 * accounts, expected inflows (customer aging documents + incoming cheques),
 * expected outflows (supplier aging documents + outgoing cheques), 30-day
 * buckets with cumulative closing cash, detailed item tables and a FOREST
 * MIST print document.
 */
import { useState } from 'react'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  CircleDollarSign,
  Clock,
  Printer,
  RefreshCw,
  TrendingUp,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import { ApiRequestError } from '../../lib/api'
import {
  cashForecastApi,
  type CashForecastBucketDto,
  type CashForecastDays,
  type CashForecastItemDto,
  type CashForecastReportDto,
} from '../../lib/cashForecastApi'
import { formatBusinessDate, formatMoney } from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { useAppStore } from '../../store/useAppStore'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import cashForecastStrings, { type CashForecastStrings } from '../../i18n/v2/cashForecast'
import { Badge, Button, Card, CardHeader, Field, Segmented, Skeleton, StatCard } from '../kit'
import {
  formatUsd,
  InlineAlert,
  LoadErrorCard,
  RefreshErrorBanner,
  TableSkeleton,
  useAsyncData,
} from './shared'

function forecastErrorText(err: unknown, s: CashForecastStrings): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'VALIDATION_ERROR') return s.errors.validation
    if (err.code === 'NETWORK_ERROR') return s.errors.network
    return err.message || s.errors.generic
  }
  if (err instanceof Error && err.message) return err.message
  return s.errors.generic
}

/* -------------------------------------------------------------------------- */
/*  Printable forecast (FOREST MIST palette, inline styles)                   */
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

function buildCashForecastPrintHtml(
  data: CashForecastReportDto,
  opts: { shopName: string; lang: Lang; s: CashForecastStrings },
): string {
  const { shopName, lang, s } = opts
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const font = "'Segoe UI', Tahoma, Arial, sans-serif"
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

  const summaryCell = (label: string, value: string, strong = false): string =>
    `<div style="border:1px solid ${PRINT_COLORS.light};background:${PRINT_COLORS.tint};padding:7px 9px;min-width:120px">
      <div style="font-size:9.5px;color:${PRINT_COLORS.mid}">${escapeHtml(label)}</div>
      <div style="margin-top:2px;font-size:12px;font-weight:${strong ? '700' : '600'};color:${PRINT_COLORS.navy}">${escapeHtml(value)}</div>
    </div>`

  const bucketRows = data.buckets
    .map(
      (bucket: CashForecastBucketDto) => `<tr>
        ${td(`${date(bucket.from)} — ${date(bucket.to)}`, 'center')}
        ${td(money(bucket.inflowsUsdCents), 'end')}
        ${td(money(bucket.outflowsUsdCents), 'end')}
        ${td(money(bucket.netUsdCents), 'end')}
        ${td(money(bucket.closingUsdCents), 'end', 'font-weight:600')}
      </tr>`,
    )
    .join('')

  const itemRow = (item: CashForecastItemDto, index: number): string => {
    const kindLabel = item.kind === 'cheque' ? s.print.cheque : s.print.invoice
    const party = item.partyName?.trim() ? item.partyName : s.print.unnamed
    const ref = [item.ref?.trim(), item.description?.trim()].filter(Boolean).join(' — ')
    return `<tr>
      ${td(date(item.date), 'center', index % 2 === 1 ? `background:${PRINT_COLORS.tint}` : '')}
      ${td(escapeHtml(kindLabel), 'center', index % 2 === 1 ? `background:${PRINT_COLORS.tint}` : '')}
      ${td(escapeHtml(party), 'start', index % 2 === 1 ? `background:${PRINT_COLORS.tint}` : '')}
      ${td(escapeHtml(ref || s.print.none), 'start', index % 2 === 1 ? `background:${PRINT_COLORS.tint}` : '')}
      ${td(money(item.amountUsdCents), 'end', `font-weight:600;${index % 2 === 1 ? `background:${PRINT_COLORS.tint}` : ''}`)}
    </tr>`
  }

  const itemTable = (
    title: string,
    items: CashForecastItemDto[],
    totalLabel: string,
    total: number,
  ): string => {
    const header = `<tr>
      ${th(s.print.date, 'center')}
      ${th(s.print.kind, 'center')}
      ${th(s.print.party)}
      ${th(s.print.reference)}
      ${th(s.print.amount, 'end')}
    </tr>`
    const body =
      items.length === 0
        ? `<tr><td colspan="5" style="padding:8px;border:1px solid ${PRINT_COLORS.light};font-size:10.5px;color:${PRINT_COLORS.mid};text-align:center">${escapeHtml(s.print.none)}</td></tr>`
        : items.map(itemRow).join('')
    const footer = `<tr style="background:${PRINT_COLORS.tint}">
      ${td(escapeHtml(totalLabel), 'start', 'font-weight:700')}
      ${td('', 'center')}
      ${td('', 'start')}
      ${td('', 'start')}
      ${td(money(total), 'end', 'font-weight:700')}
    </tr>`
    return `<div style="margin-top:14px;page-break-inside:auto">
      <h3 style="margin:0 0 4px;font-size:11.5px;color:${PRINT_COLORS.deep}">${escapeHtml(title)}</h3>
      <table style="width:100%;border-collapse:collapse"><thead>${header}</thead><tbody>${body}</tbody><tfoot>${footer}</tfoot></table>
    </div>`
  }

  return `<div dir="${dir}" style="font-family:${font};color:${PRINT_COLORS.navy};background:${PRINT_COLORS.white};padding:4px 2px">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:2px solid ${PRINT_COLORS.deep};padding-bottom:8px">
      <div>
        <div style="font-size:11px;color:${PRINT_COLORS.mid}">${escapeHtml(shopName)}</div>
        <h1 style="margin:2px 0 0;font-size:17px;color:${PRINT_COLORS.navy}">${escapeHtml(s.print.reportTitle)}</h1>
      </div>
      <div style="text-align:${dir === 'rtl' ? 'left' : 'right'};font-size:10.5px;color:${PRINT_COLORS.mid}">
        <div>${escapeHtml(s.print.asOf)}: <strong style="color:${PRINT_COLORS.navy}">${date(data.asOf)}</strong></div>
        <div>${escapeHtml(s.print.horizon)}: <strong style="color:${PRINT_COLORS.navy}">${escapeHtml(fill(s.print.daysValue, { days: data.days }))}</strong></div>
        <div>${escapeHtml(s.print.printedAt)}: ${escapeHtml(printedAt)}</div>
      </div>
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">
      ${summaryCell(s.print.opening, formatMoney(data.openingCashUsdCents, 'USD', lang))}
      ${summaryCell(s.print.inflows, formatMoney(data.expectedInflowsUsdCents, 'USD', lang))}
      ${summaryCell(s.print.outflows, formatMoney(data.expectedOutflowsUsdCents, 'USD', lang))}
      ${summaryCell(s.print.net, formatMoney(data.netUsdCents, 'USD', lang))}
      ${summaryCell(s.print.closing, formatMoney(data.projectedClosingUsdCents, 'USD', lang), true)}
    </div>

    <div style="margin-top:14px">
      <h3 style="margin:0 0 4px;font-size:11.5px;color:${PRINT_COLORS.deep}">${escapeHtml(s.print.bucketsTitle)}</h3>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr>
          ${th(s.print.period, 'center')}
          ${th(s.print.bucketInflows, 'end')}
          ${th(s.print.bucketOutflows, 'end')}
          ${th(s.print.bucketNet, 'end')}
          ${th(s.print.bucketClosing, 'end')}
        </tr></thead>
        <tbody>${bucketRows}</tbody>
      </table>
    </div>

    ${itemTable(
      s.print.inflowsTitle,
      data.inflows,
      s.print.total,
      data.expectedInflowsUsdCents,
    )}
    ${itemTable(
      s.print.outflowsTitle,
      data.outflows,
      s.print.total,
      data.expectedOutflowsUsdCents,
    )}
    <p style="margin:10px 0 0;font-size:10px;color:${PRINT_COLORS.mid}">${escapeHtml(s.print.overdueNote)}</p>
  </div>`
}

/* -------------------------------------------------------------------------- */
/*  Component                                                                 */
/* -------------------------------------------------------------------------- */

export function CashForecastTab({ canManage: _canManage }: { canManage?: boolean }) {
  const { lang } = useI18n()
  const s = tr(cashForecastStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  const [days, setDays] = useState<CashForecastDays>(30)

  const state = useAsyncData<CashForecastReportDto>(
    () => cashForecastApi.get({ days }),
    [days],
  )

  const data = state.data
  const loadingInitial = state.loading && data === null
  const fatalError = state.error !== null && data === null

  const handlePrint = () => {
    if (!data) return
    const html = buildCashForecastPrintHtml(data, { shopName, lang, s })
    printDocumentHtml(html, { title: `${s.actions.printTitle} — ${shopName}` })
  }

  const kindLabel = (kind: CashForecastItemDto['kind']): string =>
    kind === 'cheque' ? s.kind.cheque : s.kind.invoice

  const renderItemsTable = (
    items: CashForecastItemDto[],
    totalLabel: string,
    total: number,
    emptyLabel: string,
  ) => (
    <div className="thin-scroll overflow-x-auto">
      <table className="w-full min-w-[680px] border-collapse text-[12px]">
        <thead>
          <tr className="bg-surface-2/60 text-[11px] text-muted">
            <th className="px-3 py-2.5 text-start font-medium">{s.table.date}</th>
            <th className="px-3 py-2.5 text-start font-medium">{s.table.kind}</th>
            <th className="px-3 py-2.5 text-start font-medium">{s.table.party}</th>
            <th className="px-3 py-2.5 text-start font-medium">{s.table.reference}</th>
            <th className="px-3 py-2.5 text-end font-medium">{s.table.amount}</th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 ? (
            <tr className="border-t border-line/70">
              <td colSpan={5} className="px-3 py-6 text-center text-[12px] text-muted">
                {emptyLabel}
              </td>
            </tr>
          ) : (
            items.map((item, index) => (
              <tr
                key={`${item.kind}-${item.ref ?? ''}-${item.date}-${index}`}
                className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/40"
              >
                <td className="num whitespace-nowrap px-3 py-2.5 text-ink">
                  {formatBusinessDate(item.date, lang)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5">
                  <Badge
                    tone={item.kind === 'cheque' ? 'brand' : 'info'}
                    className="px-1.5 py-0 text-[10.5px] leading-4"
                  >
                    {kindLabel(item.kind)}
                  </Badge>
                </td>
                <td className="max-w-[180px] truncate px-3 py-2.5 text-ink">
                  {item.partyName?.trim() ? item.partyName : s.table.unnamed}
                </td>
                <td className="max-w-[280px] break-words px-3 py-2.5 text-muted">
                  {item.ref ? <span className="num font-medium text-ink">{item.ref}</span> : null}
                  {item.ref && item.description ? ' — ' : ''}
                  {item.description ?? (!item.ref ? '—' : '')}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end font-semibold text-ink">
                  {formatUsd(item.amountUsdCents, lang)}
                </td>
              </tr>
            ))
          )}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-line bg-surface-2/70 font-semibold text-ink">
            <td colSpan={4} className="px-3 py-2.5 text-start">
              {totalLabel}
            </td>
            <td className="num whitespace-nowrap px-3 py-2.5 text-end">
              {formatUsd(total, lang)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  )

  return (
    <div className="space-y-4">
      {state.error !== null && data !== null ? (
        <RefreshErrorBanner
          message={forecastErrorText(state.error, s)}
          retryLabel={s.states.retry}
          onRetry={() => void state.reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-display text-[16px] font-semibold text-ink">{s.title}</h2>
              <p className="mt-0.5 text-[12px] text-muted">{s.subtitle}</p>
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
                aria-label={s.actions.refreshAria}
                title={s.actions.refresh}
                onClick={() => void state.reload()}
                disabled={state.loading}
              >
                <RefreshCw className={'size-4' + (state.loading ? ' animate-spin' : '')} />
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <Field label={s.days.label}>
              <Segmented<CashForecastDays>
                value={days}
                onChange={(value) => setDays(value)}
                options={[
                  { value: 30, label: s.days.d30 },
                  { value: 60, label: s.days.d60 },
                  { value: 90, label: s.days.d90 },
                ]}
              />
            </Field>
            {data ? (
              <div className="flex flex-wrap gap-x-3 gap-y-1 pb-1 text-[11.5px] text-muted">
                <span>
                  {s.notes.asOf}:{' '}
                  <span className="num font-medium text-ink">
                    {formatBusinessDate(data.asOf, lang)}
                  </span>
                </span>
                <span>{fill(s.notes.days, { days: data.days })}</span>
              </div>
            ) : null}
          </div>
        </div>

        {loadingInitial ? (
          <div className="space-y-4 p-4 sm:p-5">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              {[0, 1, 2, 3, 4].map((index) => (
                <Skeleton key={index} className="h-[92px] rounded-[20px]" />
              ))}
            </div>
            <Skeleton className="h-[180px] w-full rounded-2xl" />
            <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[680px] text-start text-sm">
                <tbody>
                  <TableSkeleton rows={4} cols={5} />
                </tbody>
              </table>
            </div>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={s.states.loadError}
              description={forecastErrorText(state.error, s)}
              retryLabel={s.states.retry}
              onRetry={() => void state.reload()}
            />
          </div>
        ) : data === null ? null : (
          <div className="space-y-4 p-4 sm:p-5">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              <StatCard
                label={s.stats.opening}
                value={formatUsd(data.openingCashUsdCents, lang)}
                hint={s.stats.openingHint}
                icon={<Wallet className="size-5" />}
                tone="brand"
              />
              <StatCard
                label={s.stats.inflows}
                value={formatUsd(data.expectedInflowsUsdCents, lang)}
                hint={s.stats.inflowsHint}
                icon={<ArrowDownLeft className="size-5" />}
                tone="success"
              />
              <StatCard
                label={s.stats.outflows}
                value={formatUsd(data.expectedOutflowsUsdCents, lang)}
                hint={s.stats.outflowsHint}
                icon={<ArrowUpRight className="size-5" />}
                tone="danger"
              />
              <StatCard
                label={s.stats.net}
                value={formatUsd(data.netUsdCents, lang)}
                hint={s.stats.netHint}
                icon={<TrendingUp className="size-5" />}
                tone={data.netUsdCents < 0 ? 'warning' : 'info'}
              />
              <StatCard
                label={s.stats.closing}
                value={formatUsd(data.projectedClosingUsdCents, lang)}
                hint={s.stats.closingHint}
                icon={<CircleDollarSign className="size-5" />}
                tone={data.projectedClosingUsdCents < 0 ? 'danger' : 'accent'}
              />
            </div>

            {data.inflows.length === 0 && data.outflows.length === 0 ? (
              <InlineAlert tone="info" icon={<Clock className="size-4" />}>
                {s.states.emptyAll}
              </InlineAlert>
            ) : null}

            <Card className="overflow-hidden">
              <CardHeader
                title={s.buckets.title}
                subtitle={s.buckets.subtitle}
                icon={<Banknote className="size-5" />}
                className="border-b border-line px-4 py-3.5 sm:px-5"
              />
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[760px] border-collapse text-[12.5px]">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th className="px-4 py-2.5 text-start font-medium">{s.buckets.period}</th>
                      <th className="px-3 py-2.5 text-end font-medium">{s.buckets.inflows}</th>
                      <th className="px-3 py-2.5 text-end font-medium">{s.buckets.outflows}</th>
                      <th className="px-3 py-2.5 text-end font-medium">{s.buckets.net}</th>
                      <th className="px-4 py-2.5 text-end font-medium">{s.buckets.closing}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.buckets.map((bucket) => (
                      <tr key={bucket.index} className="border-t border-line/70">
                        <td className="num whitespace-nowrap px-4 py-2.5 text-ink">
                          {formatBusinessDate(bucket.from, lang)} —{' '}
                          {formatBusinessDate(bucket.to, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end text-success">
                          {formatUsd(bucket.inflowsUsdCents, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-end text-danger">
                          {formatUsd(bucket.outflowsUsdCents, lang)}
                        </td>
                        <td
                          className={
                            'num whitespace-nowrap px-3 py-2.5 text-end font-medium ' +
                            (bucket.netUsdCents < 0 ? 'text-danger' : 'text-ink')
                          }
                        >
                          {formatUsd(bucket.netUsdCents, lang)}
                        </td>
                        <td
                          className={
                            'num whitespace-nowrap px-4 py-2.5 text-end font-semibold ' +
                            (bucket.closingUsdCents < 0 ? 'text-danger' : 'text-ink')
                          }
                        >
                          {formatUsd(bucket.closingUsdCents, lang)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>

            <div className="grid gap-4 xl:grid-cols-2">
              <Card className="overflow-hidden">
                <CardHeader
                  title={s.inflows.title}
                  subtitle={s.inflows.subtitle}
                  icon={<ArrowDownLeft className="size-5" />}
                  className="border-b border-line px-4 py-3.5 sm:px-5"
                />
                {renderItemsTable(
                  data.inflows,
                  s.inflows.total,
                  data.expectedInflowsUsdCents,
                  s.inflows.empty,
                )}
              </Card>
              <Card className="overflow-hidden">
                <CardHeader
                  title={s.outflows.title}
                  subtitle={s.outflows.subtitle}
                  icon={<ArrowUpRight className="size-5" />}
                  className="border-b border-line px-4 py-3.5 sm:px-5"
                />
                {renderItemsTable(
                  data.outflows,
                  s.outflows.total,
                  data.expectedOutflowsUsdCents,
                  s.outflows.empty,
                )}
              </Card>
            </div>

            <p className="flex items-start gap-1.5 text-[11px] text-muted">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              {s.notes.overdueMapped}
            </p>
          </div>
        )}
      </Card>
    </div>
  )
}

export default CashForecastTab

/**
 * Accounting — Tax report tab (v5.0).
 *
 * Aggregates output sales VAT (sales minus refunds) and input purchase VAT
 * for a period via `GET /api/accounting/tax-report?from=&to=`, showing KPI
 * cards, a monthly breakdown with totals, an explanatory note and a
 * printable A4 report. Self-contained strings live in `src/i18n/v2/tax.ts`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  CircleAlert,
  Landmark,
  Printer,
  ReceiptText,
  RefreshCw,
  Scale,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import { taxApi, type TaxReportDto } from '../../lib/taxApi'
import { formatBusinessDate, formatMoney, formatNumber } from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { cn } from '../../lib/cn'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import taxStrings from '../../i18n/v2/tax'
import { useAppStore } from '../../store/useAppStore'
import {
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Skeleton,
  StatCard,
} from '../kit'

export type TaxStrings = (typeof taxStrings)['ar']

/* -------------------------------------------------------------------------- */
/*  Date helpers (local calendar dates, YYYY-MM-DD)                            */
/* -------------------------------------------------------------------------- */

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function localTodayIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

function localFirstOfMonthIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`
}

function isIsoDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim())
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day)
  return (
    date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
  )
}

function formatMonthLabel(month: string, lang: Lang): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month)
  if (!match) return month
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
      month: 'long',
      year: 'numeric',
    }).format(new Date(year, monthIndex, 1))
  } catch {
    return month
  }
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

interface TaxPrintContext {
  report: TaxReportDto
  lang: Lang
  s: TaxStrings
  shopName: string
  shopAddress: string
  shopPhone: string
}

/** Build the self-contained printable HTML for the tax report. */
export function buildTaxReportPrintHtml({
  report,
  lang,
  s,
  shopName,
  shopAddress,
  shopPhone,
}: TaxPrintContext): string {
  const C = PRINT_COLORS
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const p = s.print
  const money = (cents: number) => escapeHtml(formatMoney(cents, 'USD', lang))
  const moneyOrDash = (cents: number) => (cents === 0 ? '—' : money(cents))
  const cell = 'padding:6px 8px;border:1px solid ' + C.light + ';font-size:11px;vertical-align:top'
  const head = (label: string, align: 'start' | 'end' | 'center') =>
    `<th style="padding:7px 8px;border:1px solid ${C.mid};background:${C.deep};color:${C.white};font-weight:600;font-size:11px;text-align:${align}">${escapeHtml(label)}</th>`

  const title = s.title
  const periodLabel = `${p.period}: ${formatBusinessDate(report.from, lang)} — ${formatBusinessDate(report.to, lang)}`
  const netColor = report.netTaxUsdCents > 0 ? C.danger : report.netTaxUsdCents < 0 ? C.success : C.mid

  const summaryCells: Array<{ label: string; value: string; color?: string }> = [
    { label: p.salesTax, value: money(report.salesTaxUsdCents) },
    { label: p.purchaseTax, value: money(report.purchaseTaxUsdCents) },
    {
      label: report.netTaxUsdCents >= 0 ? p.netPayable : p.netRefundable,
      value: money(report.netTaxUsdCents),
      color: netColor,
    },
    { label: p.taxableSales, value: money(report.salesTaxableUsdCents) },
    { label: p.taxablePurchases, value: money(report.purchaseTaxableUsdCents) },
    { label: p.invoiceCount, value: escapeHtml(formatNumber(report.invoiceCount, 0, 0, lang)) },
  ]
  const summary = `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;">${summaryCells
    .map(
      (item) =>
        `<div style="flex:1 1 130px;min-width:120px;border:1px solid ${C.light};background:${C.tint};padding:8px 10px;">` +
        `<div style="font-size:10px;color:${C.mid};">${escapeHtml(item.label)}</div>` +
        `<div dir="ltr" style="font-size:12.5px;font-weight:700;color:${item.color ?? C.navy};margin-top:2px;text-align:start;">${item.value}</div>` +
        `</div>`,
    )
    .join('')}</div>`

  const monthRows = report.monthly
    .map((row) => {
      const netCol =
        row.netUsdCents > 0 ? C.danger : row.netUsdCents < 0 ? C.success : C.mid
      return (
        `<tr>` +
        `<td style="${cell};white-space:nowrap;">${escapeHtml(formatMonthLabel(row.month, lang))}</td>` +
        `<td dir="ltr" style="${cell};text-align:end;white-space:nowrap;">${moneyOrDash(row.salesTaxUsdCents)}</td>` +
        `<td dir="ltr" style="${cell};text-align:end;white-space:nowrap;">${moneyOrDash(row.purchaseTaxUsdCents)}</td>` +
        `<td dir="ltr" style="${cell};text-align:end;white-space:nowrap;font-weight:700;color:${netCol};">${moneyOrDash(row.netUsdCents)}</td>` +
        `</tr>`
      )
    })
    .join('')
  const monthsTable = `<table style="width:100%;border-collapse:collapse;margin-top:6px;">` +
    `<thead><tr>${head(s.table.month, 'start')}${head(s.table.salesTax, 'end')}${head(s.table.purchaseTax, 'end')}${head(s.table.net, 'end')}</tr></thead>` +
    `<tbody>${
      monthRows ||
      `<tr><td colspan="4" style="${cell};text-align:center;color:${C.mid};">${escapeHtml(s.table.empty)}</td></tr>`
    }` +
    `<tr>` +
    `<td style="${cell};background:${C.tint};font-weight:700;">${escapeHtml(s.table.total)}</td>` +
    `<td dir="ltr" style="${cell};background:${C.tint};font-weight:700;text-align:end;">${money(report.salesTaxUsdCents)}</td>` +
    `<td dir="ltr" style="${cell};background:${C.tint};font-weight:700;text-align:end;">${money(report.purchaseTaxUsdCents)}</td>` +
    `<td dir="ltr" style="${cell};background:${C.tint};font-weight:700;text-align:end;color:${netColor};">${money(report.netTaxUsdCents)}</td>` +
    `</tr></tbody></table>`

  const signatures = `<table style="width:100%;border-collapse:collapse;margin-top:24px;">` +
    `<tr>` +
    `<td style="width:50%;padding:0 10px 0 0;vertical-align:top;">` +
    `<div style="font-size:11px;font-weight:700;color:${C.deep};">${escapeHtml(p.signaturePrepared)}</div>` +
    `<div style="margin-top:28px;border-top:1px solid ${C.mid};padding-top:4px;font-size:10px;color:${C.mid};">${escapeHtml(p.signatureName)}</div>` +
    `</td>` +
    `<td style="width:50%;padding:0 0 0 10px;vertical-align:top;">` +
    `<div style="font-size:11px;font-weight:700;color:${C.deep};">${escapeHtml(p.signatureApproved)}</div>` +
    `<div style="margin-top:28px;border-top:1px solid ${C.mid};padding-top:4px;font-size:10px;color:${C.mid};">${escapeHtml(p.signatureName)}</div>` +
    `</td>` +
    `</tr></table>`

  const shop = shopName.trim() || 'Barhomnz'
  const shopSub = [shopAddress, shopPhone].filter((part) => part.trim().length > 0).join(' · ')

  return (
    `<div dir="${dir}" lang="${lang}" style="font-family:${PRINT_FONT};color:${C.navy};background:${C.white};padding:2px;line-height:1.5;">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:3px solid ${C.navy};padding-bottom:10px;">` +
    `<div style="min-width:0;">` +
    `<div style="font-size:19px;font-weight:800;color:${C.navy};">${escapeHtml(shop)}</div>` +
    (shopSub ? `<div style="font-size:10.5px;color:${C.mid};margin-top:3px;">${escapeHtml(shopSub)}</div>` : '') +
    `</div>` +
    `<div style="text-align:end;min-width:0;">` +
    `<div style="font-size:16px;font-weight:700;color:${C.deep};">${escapeHtml(title)}</div>` +
    `<div style="font-size:11px;color:${C.mid};margin-top:3px;">${escapeHtml(periodLabel)}</div>` +
    `</div>` +
    `</div>` +
    `<div style="margin-top:14px;font-size:12.5px;font-weight:700;color:${C.deep};">${escapeHtml(p.summary)}</div>` +
    summary +
    `<div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;gap:12px;background:${C.tint};border:1px solid ${C.light};border-top:2px solid ${C.deep};padding:6px 10px;">` +
    `<span style="font-size:12.5px;font-weight:700;color:${C.deep};">${escapeHtml(p.monthly)}</span>` +
    `<span style="font-size:11px;font-weight:600;color:${C.mid};">${escapeHtml(`${formatBusinessDate(report.from, lang)} — ${formatBusinessDate(report.to, lang)}`)}</span>` +
    `</div>` +
    monthsTable +
    `<div style="margin-top:14px;border:1px solid ${C.light};background:${C.tint};padding:8px 10px;">` +
    `<div style="font-size:11px;font-weight:700;color:${C.deep};">${escapeHtml(p.note)}</div>` +
    `<div style="font-size:10.5px;color:${C.mid};margin-top:3px;line-height:1.7;">${escapeHtml(s.note.body)}</div>` +
    `</div>` +
    signatures +
    `<div style="margin-top:16px;border-top:1px solid ${C.light};padding-top:6px;display:flex;justify-content:space-between;gap:12px;font-size:10px;color:${C.mid};">` +
    `<span>${escapeHtml(p.generatedAt)} ${escapeHtml(printedAtText(lang))}</span>` +
    `<span>${escapeHtml(shop)} · Barhomnz</span>` +
    `</div>` +
    `</div>`
  )
}

/* -------------------------------------------------------------------------- */
/*  Component                                                                  */
/* -------------------------------------------------------------------------- */

function isReportEmpty(report: TaxReportDto): boolean {
  return (
    report.invoiceCount === 0 &&
    report.salesTaxUsdCents === 0 &&
    report.purchaseTaxUsdCents === 0 &&
    report.salesTaxableUsdCents === 0 &&
    report.purchaseTaxableUsdCents === 0 &&
    report.monthly.every(
      (row) =>
        row.salesTaxUsdCents === 0 &&
        row.purchaseTaxUsdCents === 0 &&
        row.netUsdCents === 0,
    )
  )
}

export function TaxReportTab() {
  const { lang } = useI18n()
  const s = tr(taxStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const defaults = useMemo(
    () => ({ from: localFirstOfMonthIso(), to: localTodayIso() }),
    [],
  )
  const [fromDraft, setFromDraft] = useState(defaults.from)
  const [toDraft, setToDraft] = useState(defaults.to)
  const [applied, setApplied] = useState(defaults)
  const [filterError, setFilterError] = useState<string | null>(null)

  const [report, setReport] = useState<TaxReportDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(0)

  const load = useCallback(async (from: string, to: string) => {
    const req = ++requestRef.current
    setLoading(true)
    setError(null)
    try {
      const data = await taxApi.get({ from, to })
      if (req !== requestRef.current) return
      setReport(data)
    } catch (err) {
      if (req !== requestRef.current) return
      setError(err instanceof Error && err.message ? err.message : s.states.loadErrorDescription)
    } finally {
      if (req === requestRef.current) setLoading(false)
    }
  }, [s.states.loadErrorDescription])

  useEffect(() => {
    void load(applied.from, applied.to)
    return () => {
      requestRef.current++
    }
  }, [load, applied.from, applied.to])

  function handleApply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const from = fromDraft.trim()
    const to = toDraft.trim()
    if (!isIsoDate(from) || !isIsoDate(to)) {
      setFilterError(s.validation.dateInvalid)
      return
    }
    if (from > to) {
      setFilterError(s.validation.rangeInvalid)
      return
    }
    setFilterError(null)
    if (from === applied.from && to === applied.to) {
      void load(from, to)
      return
    }
    setApplied({ from, to })
  }

  function handleRefresh() {
    void load(applied.from, applied.to)
  }

  function handlePrint() {
    if (!report) return
    const shopName =
      lang === 'ar'
        ? settings?.shopNameAr || settings?.shopNameEn || ''
        : settings?.shopNameEn || settings?.shopNameAr || ''
    const shopAddress =
      lang === 'ar'
        ? settings?.shopAddressAr || settings?.shopAddressEn || ''
        : settings?.shopAddressEn || settings?.shopAddressAr || ''
    const html = buildTaxReportPrintHtml({
      report,
      lang,
      s,
      shopName,
      shopAddress,
      shopPhone: settings?.shopPhone ?? '',
    })
    printDocumentHtml(html, { title: s.print.title })
  }

  const empty = report !== null && isReportEmpty(report)
  const netCents = report?.netTaxUsdCents ?? 0
  const netTone = netCents > 0 ? 'danger' : netCents < 0 ? 'success' : 'brand'
  const netLabel =
    netCents > 0 ? s.stats.netPayable : netCents < 0 ? s.stats.netRefundable : s.stats.netZero
  const periodText = report
    ? fill(s.filters.periodLabel, {
        from: formatBusinessDate(report.from, lang),
        to: formatBusinessDate(report.to, lang),
      })
    : ''

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <form
          onSubmit={handleApply}
          className="flex flex-wrap items-end gap-3"
          noValidate
        >
          <Field
            label={s.filters.from}
            htmlFor="tax-report-from"
            className="w-full sm:w-[170px]"
            error={filterError}
          >
            <Input
              id="tax-report-from"
              type="date"
              className="num"
              value={fromDraft}
              onChange={(event) => {
                setFromDraft(event.target.value)
                setFilterError(null)
              }}
              invalid={!!filterError}
            />
          </Field>
          <Field
            label={s.filters.to}
            htmlFor="tax-report-to"
            className="w-full sm:w-[170px]"
          >
            <Input
              id="tax-report-to"
              type="date"
              className="num"
              value={toDraft}
              onChange={(event) => {
                setToDraft(event.target.value)
                setFilterError(null)
              }}
              invalid={!!filterError}
            />
          </Field>
          <Button type="submit" icon={<Scale className="size-4" />} loading={loading}>
            {s.filters.apply}
          </Button>
          <Button
            type="button"
            variant="secondary"
            icon={<RefreshCw className="size-4" />}
            onClick={handleRefresh}
            disabled={loading}
          >
            {s.filters.refresh}
          </Button>
          <Button
            type="button"
            variant="secondary"
            icon={<Printer className="size-4" />}
            onClick={handlePrint}
            disabled={!report || loading || empty}
            className="sm:ms-auto"
          >
            {s.actions.print}
          </Button>
        </form>
      </Card>

      {error !== null && report === null ? (
        <Card>
          <EmptyState
            icon={<TriangleAlert className="size-6" />}
            title={s.states.loadErrorTitle}
            description={error || s.states.loadErrorDescription}
            action={
              <Button
                variant="secondary"
                icon={<RefreshCw className="size-4" />}
                onClick={handleRefresh}
              >
                {s.states.retry}
              </Button>
            }
          />
        </Card>
      ) : loading && report === null ? (
        <>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <Card key={index} className="p-4">
                <Skeleton className="h-3.5 w-24" />
                <Skeleton className="mt-3 h-7 w-28" />
                <Skeleton className="mt-3 h-3 w-32" />
              </Card>
            ))}
          </div>
          <Card className="p-5">
            <Skeleton className="h-4 w-36" />
            <div className="mt-4 space-y-2">
              {Array.from({ length: 4 }).map((_, index) => (
                <Skeleton key={index} className="h-9 w-full" />
              ))}
            </div>
          </Card>
        </>
      ) : report === null ? null : (
        <>
          {error !== null ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
            >
              <span className="inline-flex items-center gap-1.5">
                <CircleAlert className="size-4 shrink-0" />
                {error}
              </span>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw className="size-3.5" />}
                onClick={handleRefresh}
                className="h-8 text-danger hover:bg-danger-soft"
              >
                {s.states.retry}
              </Button>
            </div>
          ) : null}

          {empty ? (
            <Card>
              <EmptyState
                icon={<ReceiptText className="size-6" />}
                title={s.states.emptyTitle}
                description={s.states.emptyDescription}
              />
            </Card>
          ) : (
            <>
              <div className="stagger-children grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
                <StatCard
                  label={s.stats.salesTax}
                  value={<span className="num">{formatMoney(report.salesTaxUsdCents, 'USD', lang)}</span>}
                  icon={<ReceiptText className="size-5" />}
                  tone="info"
                  loading={loading}
                  hint={s.stats.salesTaxHint}
                />
                <StatCard
                  label={s.stats.purchaseTax}
                  value={
                    <span className="num">{formatMoney(report.purchaseTaxUsdCents, 'USD', lang)}</span>
                  }
                  icon={<Wallet className="size-5" />}
                  tone="warning"
                  loading={loading}
                  hint={s.stats.purchaseTaxHint}
                />
                <StatCard
                  label={s.stats.netTax}
                  value={
                    <span
                      className={cn(
                        'num',
                        netCents > 0
                          ? 'text-danger'
                          : netCents < 0
                            ? 'text-success'
                            : 'text-ink',
                      )}
                    >
                      {formatMoney(netCents, 'USD', lang)}
                    </span>
                  }
                  icon={<Scale className="size-5" />}
                  tone={netTone}
                  loading={loading}
                  hint={
                    <span
                      className={cn(
                        'font-medium',
                        netCents > 0
                          ? 'text-danger'
                          : netCents < 0
                            ? 'text-success'
                            : 'text-muted',
                      )}
                    >
                      {netLabel}
                    </span>
                  }
                />
                <StatCard
                  label={s.stats.invoiceCount}
                  value={
                    <span className="num">
                      {formatNumber(report.invoiceCount, 0, 0, lang)}
                    </span>
                  }
                  icon={<Landmark className="size-5" />}
                  tone="brand"
                  loading={loading}
                  hint={s.stats.invoiceCountHint}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <Card className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[11.5px] font-medium text-muted">
                      {s.stats.taxableSales}
                    </p>
                    <p className="text-[10.5px] leading-4 text-muted">
                      {s.stats.taxableHint}
                    </p>
                  </div>
                  <span className="num text-[14px] font-semibold text-ink">
                    {formatMoney(report.salesTaxableUsdCents, 'USD', lang)}
                  </span>
                </Card>
                <Card className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[11.5px] font-medium text-muted">
                      {s.stats.taxablePurchases}
                    </p>
                    <p className="text-[10.5px] leading-4 text-muted">
                      {s.stats.taxableHint}
                    </p>
                  </div>
                  <span className="num text-[14px] font-semibold text-ink">
                    {formatMoney(report.purchaseTaxableUsdCents, 'USD', lang)}
                  </span>
                </Card>
              </div>

              <Card className="overflow-hidden">
                <div className="border-b border-line px-4 py-4 sm:px-5">
                  <CardHeader
                    title={s.table.title}
                    subtitle={`${periodText} · ${s.table.subtitle}`}
                    icon={<Scale className="size-5" />}
                  />
                </div>
                <div className="thin-scroll overflow-x-auto px-2 pb-2">
                  <table className="w-full min-w-[560px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {s.table.month}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {s.table.salesTax}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {s.table.purchaseTax}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {s.table.net}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.monthly.map((row) => {
                        const rowNet = row.netUsdCents
                        return (
                          <tr
                            key={row.month}
                            className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/40"
                          >
                            <td className="whitespace-nowrap px-3 py-3">
                              <span className="text-[12.5px] font-medium text-ink">
                                {formatMonthLabel(row.month, lang)}
                              </span>
                              <span dir="ltr" className="num ms-2 text-[10.5px] text-muted">
                                {row.month}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-end">
                              <span className="num text-[12px] text-ink">
                                {row.salesTaxUsdCents === 0
                                  ? '—'
                                  : formatMoney(row.salesTaxUsdCents, 'USD', lang)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-end">
                              <span className="num text-[12px] text-ink">
                                {row.purchaseTaxUsdCents === 0
                                  ? '—'
                                  : formatMoney(row.purchaseTaxUsdCents, 'USD', lang)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-end">
                              <span
                                className={cn(
                                  'num text-[12px] font-semibold',
                                  rowNet > 0
                                    ? 'text-danger'
                                    : rowNet < 0
                                      ? 'text-success'
                                      : 'text-muted',
                                )}
                              >
                                {rowNet === 0 ? '—' : formatMoney(rowNet, 'USD', lang)}
                              </span>
                              {rowNet !== 0 ? (
                                <span className="block text-[10px] leading-4 text-muted">
                                  {rowNet > 0 ? s.table.netPayable : s.table.netRefundable}
                                </span>
                              ) : null}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-line bg-surface-2/60">
                        <td className="px-3 py-3 text-[12px] font-semibold text-ink">
                          {s.table.total}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                          {formatMoney(report.salesTaxUsdCents, 'USD', lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                          {formatMoney(report.purchaseTaxUsdCents, 'USD', lang)}
                        </td>
                        <td
                          className={cn(
                            'num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold',
                            netCents > 0
                              ? 'text-danger'
                              : netCents < 0
                                ? 'text-success'
                                : 'text-ink',
                          )}
                        >
                          {formatMoney(netCents, 'USD', lang)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </Card>

              <Card className="border-line bg-surface-2/40 px-4 py-3">
                <p className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
                  <CircleAlert className="size-4 shrink-0 text-muted" aria-hidden="true" />
                  {s.note.title}
                </p>
                <p className="mt-1 text-[11.5px] leading-6 text-muted">{s.note.body}</p>
              </Card>
            </>
          )}
        </>
      )}
    </div>
  )
}

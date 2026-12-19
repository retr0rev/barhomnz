/**
 * Printable financial statements (FOREST MIST palette).
 *
 * Every builder returns a self-contained HTML fragment that is handed to
 * `printDocumentHtml` from `src/lib/printHtml.ts`. Styling is fully inline so
 * it survives the print stylesheet; all dynamic text is escaped with
 * `escapeHtml`.
 */
import type {
  BalanceSheetReportDto,
  CashFlowReportDto,
  ClosingDto,
  ClosingPreviewDto,
  IncomeStatementReportDto,
  LedgerReportDto,
  OpeningEntryDto,
  PartyStatementDetailDto,
  PartyStatementDto,
  PartyStatementRowDto,
  TrialBalanceReportDto,
  VoucherDto,
} from '../../lib/api'
import { formatBusinessDate, formatMoney, formatNumber } from '../../lib/format'
import { escapeHtml } from '../../lib/printHtml'
import { formatRateDisplay } from '../../lib/rates'
import type { CurrencyCode } from '../../../shared/types'
import type { Lang } from '../../i18n/en'
import { fill } from '../../i18n/v2/tr'
import {
  linePartyText,
  localizedPair,
  sourceTypeLabel,
  type AccountingStrings,
} from './shared'

/* FOREST MIST print palette (fixed, independent of the active theme). */
const C = {
  navy: '#001b2e',
  deep: '#1d3f58',
  mid: '#537692',
  light: '#b3cde4',
  tint: '#eef3f9',
  white: '#ffffff',
  success: '#0f6b4a',
  danger: '#b42318',
} as const

const FONT = "'Segoe UI', Tahoma, Arial, sans-serif"

/** Minimal context shared by every printable accounting document. */
export interface PrintPageContext {
  shopName: string
  lang: Lang
  s: AccountingStrings
}

export interface PrintReportContext extends PrintPageContext {
  /** Period start (also used by balance-sheet headers when present). */
  from: string
  /** Period end. */
  to: string
  /** Balance-sheet date (defaults to `to`). */
  asOf?: string
  /** Ledger party filter label (optional). */
  partyName?: string
}

function dirOf(lang: Lang): 'rtl' | 'ltr' {
  return lang === 'ar' ? 'rtl' : 'ltr'
}

function money(cents: number, lang: Lang): string {
  return escapeHtml(formatMoney(cents, 'USD', lang))
}

function moneyOrDash(cents: number, lang: Lang): string {
  return cents === 0 ? '—' : money(cents, lang)
}

function dateLabel(iso: string, lang: Lang): string {
  const trimmed = (iso ?? '').trim()
  if (!trimmed) return '—'
  return formatBusinessDate(trimmed, lang)
}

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

function th(
  label: string,
  align: 'start' | 'end' | 'center' = 'start',
  extraStyle = '',
): string {
  return `<th style="padding:7px 8px;border:1px solid ${C.mid};background:${C.deep};color:${C.white};font-weight:600;font-size:11px;text-align:${align};${extraStyle}">${escapeHtml(label)}</th>`
}

interface CellOpts {
  align?: 'start' | 'end' | 'center'
  bold?: boolean
  bg?: string
  color?: string
  colSpan?: number
  muted?: boolean
  nowrap?: boolean
  style?: string
}

function td(html: string, opts: CellOpts = {}): string {
  const align = opts.align ?? 'start'
  const styles = [
    'padding:6px 8px',
    `border:1px solid ${C.light}`,
    'font-size:11px',
    'vertical-align:top',
    `text-align:${align}`,
    opts.bold ? 'font-weight:700' : '',
    opts.bg ? `background:${opts.bg}` : '',
    opts.color ? `color:${opts.color}` : '',
    opts.muted ? `color:${C.mid}` : '',
    opts.nowrap ? 'white-space:nowrap' : '',
    opts.style ?? '',
  ]
    .filter(Boolean)
    .join(';')
  return `<td${opts.colSpan ? ` colspan="${opts.colSpan}"` : ''} style="${styles};">${html}</td>`
}

function table(
  headers: Array<{ label: string; align?: 'start' | 'end' | 'center' }>,
  rows: string[],
): string {
  return `<table style="width:100%;border-collapse:collapse;margin-top:6px;table-layout:auto;">` +
    `<thead><tr>${headers
      .map((h) => th(h.label, h.align ?? 'start'))
      .join('')}</tr></thead>` +
    `<tbody>${rows.join('')}</tbody></table>`
}

function sectionBar(label: string, right?: string): string {
  return `<div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;gap:12px;background:${C.tint};border:1px solid ${C.light};border-top:2px solid ${C.deep};padding:6px 10px;">` +
    `<span style="font-size:12.5px;font-weight:700;color:${C.deep};">${escapeHtml(label)}</span>` +
    (right ? `<span style="font-size:11px;font-weight:600;color:${C.mid};">${escapeHtml(right)}</span>` : '') +
    `</div>`
}

function summaryGrid(
  items: Array<{ label: string; html: string; color?: string }>,
): string {
  const cells = items
    .map(
      (item) =>
        `<div style="flex:1 1 130px;min-width:120px;border:1px solid ${C.light};background:${C.tint};padding:8px 10px;">` +
        `<div style="font-size:10px;color:${C.mid};">${escapeHtml(item.label)}</div>` +
        `<div style="font-size:12.5px;font-weight:700;color:${item.color ?? C.navy};margin-top:2px;">${item.html}</div>` +
        `</div>`,
    )
    .join('')
  return `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;">${cells}</div>`
}

function pageShell(
  ctx: PrintPageContext,
  title: string,
  periodLabel: string,
  body: string,
): string {
  const dir = dirOf(ctx.lang)
  const lang = ctx.lang
  const s = ctx.s
  const shop = ctx.shopName.trim() || 'Barhomnz'
  return (
    `<div dir="${dir}" lang="${lang}" style="font-family:${FONT};color:${C.navy};background:${C.white};padding:2px;line-height:1.5;">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:3px solid ${C.navy};padding-bottom:10px;">` +
    `<div style="min-width:0;">` +
    `<div style="font-size:19px;font-weight:800;color:${C.navy};">${escapeHtml(shop)}</div>` +
    `<div style="font-size:10.5px;color:${C.mid};margin-top:3px;">${escapeHtml(s.print.appName)} · ${escapeHtml(s.print.statementOf)}</div>` +
    `</div>` +
    `<div style="text-align:end;min-width:0;">` +
    `<div style="font-size:16px;font-weight:700;color:${C.deep};">${escapeHtml(title)}</div>` +
    `<div style="font-size:11px;color:${C.mid};margin-top:3px;">${escapeHtml(periodLabel)}</div>` +
    `</div>` +
    `</div>` +
    body +
    `<div style="margin-top:16px;border-top:1px solid ${C.light};padding-top:6px;display:flex;justify-content:space-between;gap:12px;font-size:10px;color:${C.mid};">` +
    `<span>${escapeHtml(s.print.generatedAt)} ${escapeHtml(printedAtText(lang))}</span>` +
    `<span>${escapeHtml(shop)} · Barhomnz</span>` +
    `</div>` +
    `</div>`
  )
}

function periodText(from: string, to: string, lang: Lang, s: AccountingStrings): string {
  return `${s.print.period}: ${dateLabel(from, lang)} — ${dateLabel(to, lang)}`
}

function asOfText(asOf: string, lang: Lang, s: AccountingStrings): string {
  return `${s.print.asOf}: ${dateLabel(asOf, lang)}`
}

function emptyRow(colSpan: number, text: string): string {
  return `<tr>${td(escapeHtml(text), { colSpan, align: 'center', muted: true })}</tr>`
}

/* -------------------------------------------------------------------------- */
/*  Trial balance                                                              */
/* -------------------------------------------------------------------------- */

export function buildTrialBalancePrintHtml(
  report: TrialBalanceReportDto,
  ctx: PrintReportContext,
): string {
  const s = ctx.s
  const lang = ctx.lang
  const from = report.from || ctx.from
  const to = report.to || ctx.to
  const totals = report.totals
  const diff = totals.closingDebitUsdCents - totals.closingCreditUsdCents

  const summary = summaryGrid([
    {
      label: s.print.closingDebit,
      html: money(totals.closingDebitUsdCents, lang),
    },
    {
      label: s.print.closingCredit,
      html: money(totals.closingCreditUsdCents, lang),
    },
    {
      label: s.print.difference,
      html: money(diff, lang),
      color: diff === 0 ? C.success : C.danger,
    },
    {
      label: s.common.status,
      html: escapeHtml(report.balanced ? s.print.balanced : s.print.unbalanced),
      color: report.balanced ? C.success : C.danger,
    },
  ])

  const bodyRows = report.rows.map((row) => {
    const name = localizedPair(row, lang)
    return (
      `<tr>` +
      td(escapeHtml(row.code), { nowrap: true }) +
      td(escapeHtml(name)) +
      td(moneyOrDash(row.openingDebitUsdCents, lang), { align: 'end' }) +
      td(moneyOrDash(row.openingCreditUsdCents, lang), { align: 'end' }) +
      td(moneyOrDash(row.periodDebitUsdCents, lang), { align: 'end' }) +
      td(moneyOrDash(row.periodCreditUsdCents, lang), { align: 'end' }) +
      td(moneyOrDash(row.closingDebitUsdCents, lang), { align: 'end' }) +
      td(moneyOrDash(row.closingCreditUsdCents, lang), { align: 'end' }) +
      `</tr>`
    )
  })
  if (bodyRows.length === 0) {
    bodyRows.push(emptyRow(8, s.reports.shared.emptyTitle))
  }

  const totalsRow =
    `<tr>` +
    td(escapeHtml(s.reports.trial.totalsNote), { bg: C.tint, bold: true, colSpan: 2, nowrap: true }) +
    td(money(totals.openingDebitUsdCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
    td(money(totals.openingCreditUsdCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
    td(money(totals.periodDebitUsdCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
    td(money(totals.periodCreditUsdCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
    td(money(totals.closingDebitUsdCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
    td(money(totals.closingCreditUsdCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
    `</tr>`
  bodyRows.push(totalsRow)

  const tbl = table(
    [
      { label: s.print.code },
      { label: s.print.account },
      { label: s.print.openingDebit, align: 'end' },
      { label: s.print.openingCredit, align: 'end' },
      { label: s.print.periodDebit, align: 'end' },
      { label: s.print.periodCredit, align: 'end' },
      { label: s.print.closingDebit, align: 'end' },
      { label: s.print.closingCredit, align: 'end' },
    ],
    bodyRows,
  )

  const openingBalanced =
    report.openingBalanced ?? totals.openingDebitUsdCents === totals.openingCreditUsdCents
  const periodBalanced =
    report.periodBalanced ?? totals.periodDebitUsdCents === totals.periodCreditUsdCents
  const closingBalanced =
    report.closingBalanced ?? totals.closingDebitUsdCents === totals.closingCreditUsdCents
  const flagItems = [
    {
      ok: openingBalanced,
      text: openingBalanced
        ? s.reports.trial.openingBalanced
        : s.reports.trial.openingUnbalanced,
    },
    {
      ok: periodBalanced,
      text: periodBalanced ? s.reports.trial.periodBalanced : s.reports.trial.periodUnbalanced,
    },
    {
      ok: closingBalanced,
      text: closingBalanced
        ? s.reports.trial.closingBalanced
        : s.reports.trial.closingUnbalanced,
    },
  ]
  const flagNotes = flagItems
    .map(
      (item) =>
        `<div style="font-size:10.5px;color:${item.ok ? C.success : C.danger};font-weight:600;">${escapeHtml(item.text)}</div>`,
    )
    .join('')
  const noteColor = report.balanced ? C.success : C.danger
  const note =
    `<div style="margin-top:8px;font-size:10.5px;color:${noteColor};font-weight:600;">` +
    `${escapeHtml(report.balanced ? s.reports.trial.balancedNote : s.reports.trial.unbalancedNote)}` +
    `</div>` +
    `<div style="margin-top:4px;">${flagNotes}</div>`

  return pageShell(
    ctx,
    s.print.trialTitle,
    periodText(from, to, lang, s),
    summary + sectionBar(s.reports.trial.title) + tbl + note,
  )
}

/* -------------------------------------------------------------------------- */
/*  Income statement                                                           */
/* -------------------------------------------------------------------------- */

export function buildIncomeStatementPrintHtml(
  report: IncomeStatementReportDto,
  ctx: PrintReportContext,
): string {
  const s = ctx.s
  const lang = ctx.lang
  const from = report.from || ctx.from
  const to = report.to || ctx.to

  const summary = summaryGrid([
    { label: s.print.totalRevenue, html: money(report.totalRevenueUsdCents, lang) },
    { label: s.print.costOfGoods, html: money(report.costOfGoodsUsdCents, lang) },
    {
      label: s.print.grossProfit,
      html: money(report.grossProfitUsdCents, lang),
      color: report.grossProfitUsdCents < 0 ? C.danger : C.success,
    },
    { label: s.print.totalExpenses, html: money(report.totalExpensesUsdCents, lang) },
    {
      label: s.print.netIncome,
      html: money(report.netIncomeUsdCents, lang),
      color: report.netIncomeUsdCents < 0 ? C.danger : C.success,
    },
  ])

  const section = (
    title: string,
    rows: Array<{ code: string; nameAr: string; nameEn: string; amountUsdCents: number }>,
    totalLabel: string,
    totalCents: number,
    emptyText: string,
  ): string => {
    const bodyRows = rows.map(
      (row) =>
        `<tr>` +
        td(escapeHtml(row.code), { nowrap: true }) +
        td(escapeHtml(localizedPair(row, lang))) +
        td(money(row.amountUsdCents, lang), {
          align: 'end',
          nowrap: true,
          color: row.amountUsdCents < 0 ? C.danger : undefined,
        }) +
        `</tr>`,
    )
    if (bodyRows.length === 0) bodyRows.push(emptyRow(3, emptyText))
    bodyRows.push(
      `<tr>` +
        td(escapeHtml(totalLabel), { bold: true, bg: C.tint, colSpan: 2 }) +
        td(money(totalCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
        `</tr>`,
    )
    return (
      sectionBar(title) +
      table(
        [
          { label: s.print.code },
          { label: s.print.account },
          { label: s.print.amount, align: 'end' },
        ],
        bodyRows,
      )
    )
  }

  const body =
    summary +
    section(
      s.reports.income.revenueSection,
      report.revenue,
      s.print.totalRevenue,
      report.totalRevenueUsdCents,
      s.reports.income.noRevenue,
    ) +
    section(
      s.reports.income.expensesSection,
      report.expenses,
      s.print.totalExpenses,
      report.totalExpensesUsdCents,
      s.reports.income.noExpenses,
    )

  return pageShell(ctx, s.print.incomeTitle, periodText(from, to, lang, s), body)
}

/* -------------------------------------------------------------------------- */
/*  Balance sheet                                                              */
/* -------------------------------------------------------------------------- */

export function buildBalanceSheetPrintHtml(
  report: BalanceSheetReportDto,
  ctx: PrintReportContext,
): string {
  const s = ctx.s
  const lang = ctx.lang
  const asOf = report.asOf || ctx.asOf || ctx.to

  const summary = summaryGrid([
    { label: s.print.totalAssets, html: money(report.totalAssetsUsdCents, lang) },
    { label: s.print.totalLiabilities, html: money(report.totalLiabilitiesUsdCents, lang) },
    { label: s.print.totalEquity, html: money(report.totalEquityUsdCents, lang) },
    {
      label: s.print.difference,
      html: money(report.differenceUsdCents, lang),
      color: report.balanced ? C.success : C.danger,
    },
    {
      label: s.common.status,
      html: escapeHtml(report.balanced ? s.print.balanced : s.print.unbalanced),
      color: report.balanced ? C.success : C.danger,
    },
  ])

  const section = (
    title: string,
    rows: Array<{ code: string; nameAr: string; nameEn: string; amountUsdCents: number }>,
    totalLabel: string,
    totalCents: number,
    emptyText: string,
    extraRows: string[] = [],
  ): string => {
    const bodyRows = rows.map(
      (row) =>
        `<tr>` +
        td(escapeHtml(row.code), { nowrap: true }) +
        td(escapeHtml(localizedPair(row, lang))) +
        td(money(row.amountUsdCents, lang), {
          align: 'end',
          nowrap: true,
          color: row.amountUsdCents < 0 ? C.danger : undefined,
        }) +
        `</tr>`,
    )
    if (bodyRows.length === 0 && extraRows.length === 0) {
      bodyRows.push(emptyRow(3, emptyText))
    }
    bodyRows.push(...extraRows)
    bodyRows.push(
      `<tr>` +
        td(escapeHtml(totalLabel), { bold: true, bg: C.tint, colSpan: 2 }) +
        td(money(totalCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
        `</tr>`,
    )
    return (
      sectionBar(title) +
      table(
        [
          { label: s.print.code },
          { label: s.print.account },
          { label: s.print.amount, align: 'end' },
        ],
        bodyRows,
      )
    )
  }

  const earningsRow =
    `<tr>` +
    td('', { nowrap: true }) +
    td(escapeHtml(s.print.currentEarnings)) +
    td(money(report.currentEarningsUsdCents, lang), {
      align: 'end',
      nowrap: true,
      color: report.currentEarningsUsdCents < 0 ? C.danger : undefined,
    }) +
    `</tr>`

  const equityAccountsRow =
    `<tr>` +
    td(escapeHtml(s.print.equityAccounts), { bold: true, bg: C.tint, colSpan: 2 }) +
    td(money(report.equityAccountsTotalUsdCents, lang), {
      align: 'end',
      bold: true,
      bg: C.tint,
      nowrap: true,
    }) +
    `</tr>`

  const assetsBlock = section(
    s.reports.balance.assetsSection,
    report.assets,
    s.print.totalAssets,
    report.totalAssetsUsdCents,
    s.reports.balance.noAssets,
  )
  const liabilitiesBlock = section(
    s.reports.balance.liabilitiesSection,
    report.liabilities,
    s.print.totalLiabilities,
    report.totalLiabilitiesUsdCents,
    s.reports.balance.noLiabilities,
  )
  const equityBlock = section(
    s.reports.balance.equitySection,
    report.equity,
    s.print.totalEquity,
    report.totalEquityUsdCents,
    s.reports.balance.noEquity,
    [equityAccountsRow, earningsRow],
  )
  const combinedBlock =
    `<div style="margin-top:8px;display:flex;justify-content:space-between;gap:12px;border:1px solid ${C.deep};background:${C.tint};padding:7px 10px;font-size:12px;font-weight:700;color:${C.deep};">` +
    `<span>${escapeHtml(s.print.totalLiabilitiesEquity)}</span>` +
    `<span>${money(report.totalLiabilitiesUsdCents + report.totalEquityUsdCents, lang)}</span>` +
    `</div>`

  const noteColor = report.balanced ? C.success : C.danger
  const note =
    `<div style="margin-top:8px;font-size:10.5px;color:${noteColor};font-weight:600;">` +
    escapeHtml(
      report.balanced
        ? s.reports.balance.balancedNote
        : fill(s.reports.balance.unbalancedNote, {
            amount: formatMoney(report.differenceUsdCents, 'USD', lang),
          }),
    ) +
    `</div>`

  const body =
    summary + assetsBlock + liabilitiesBlock + equityBlock + combinedBlock + note
  return pageShell(ctx, s.print.balanceTitle, asOfText(asOf, lang, s), body)
}

/* -------------------------------------------------------------------------- */
/*  Cash flow                                                                  */
/* -------------------------------------------------------------------------- */

export function buildCashFlowPrintHtml(
  report: CashFlowReportDto,
  ctx: PrintReportContext,
): string {
  const s = ctx.s
  const lang = ctx.lang
  const from = report.from || ctx.from
  const to = report.to || ctx.to

  const summary = summaryGrid([
    { label: s.print.openingCash, html: money(report.openingCashUsdCents, lang) },
    { label: s.print.operating, html: money(report.operatingUsdCents, lang) },
    { label: s.print.investing, html: money(report.investingUsdCents, lang) },
    { label: s.print.financing, html: money(report.financingUsdCents, lang) },
    {
      label: s.print.netChange,
      html: money(report.netChangeUsdCents, lang),
      color: report.netChangeUsdCents < 0 ? C.danger : C.success,
    },
    {
      label: s.print.closingCash,
      html: money(report.closingCashUsdCents, lang),
      color: C.deep,
    },
  ])

  const rows = report.cashAccounts.map(
    (acc) =>
      `<tr>` +
      td(escapeHtml(acc.code), { nowrap: true }) +
      td(escapeHtml(localizedPair(acc, lang))) +
      td(money(acc.balanceUsdCents, lang), {
        align: 'end',
        nowrap: true,
        color: acc.balanceUsdCents < 0 ? C.danger : undefined,
      }) +
      `</tr>`,
  )
  if (rows.length === 0) rows.push(emptyRow(3, s.reports.cash.noAccounts))

  const body =
    summary +
    sectionBar(fill(s.reports.cash.accountsTitle, { date: dateLabel(to, lang) })) +
    table(
      [
        { label: s.print.code },
        { label: s.print.account },
        { label: s.print.balance, align: 'end' },
      ],
      rows,
    )

  return pageShell(ctx, s.print.cashTitle, periodText(from, to, lang, s), body)
}

/* -------------------------------------------------------------------------- */
/*  General ledger                                                             */
/* -------------------------------------------------------------------------- */

export function buildLedgerPrintHtml(
  report: LedgerReportDto,
  ctx: PrintReportContext,
): string {
  const s = ctx.s
  const lang = ctx.lang
  const from = report.from || ctx.from
  const to = report.to || ctx.to
  const accountName = localizedPair(
    {
      nameAr: report.account.nameAr,
      nameEn: report.account.nameEn,
    },
    lang,
  )

  const summary = summaryGrid([
    { label: s.print.openingBalance, html: money(report.openingBalanceUsdCents, lang) },
    { label: s.print.debit, html: money(report.totals.debitUsdCents, lang) },
    { label: s.print.credit, html: money(report.totals.creditUsdCents, lang) },
    {
      label: s.print.closingBalance,
      html: money(report.totals.closingBalanceUsdCents, lang),
      color: report.totals.closingBalanceUsdCents < 0 ? C.danger : C.deep,
    },
  ])

  const rows = report.rows.map((row) => {
    const subParts: string[] = []
    if (row.memo) subParts.push(fill(s.reports.ledger.memoPrefix, { memo: row.memo }))
    if (row.partyName) subParts.push(fill(s.reports.ledger.partyPrefix, { name: row.partyName }))
    if (row.sourceRef) {
      subParts.push(fill(s.reports.ledger.sourceRefPrefix, { ref: row.sourceRef }))
    }
    const sub = subParts.length
      ? `<div style="margin-top:2px;font-size:9.5px;color:${C.mid};">${escapeHtml(subParts.join(' · '))}</div>`
      : ''
    return (
      `<tr>` +
      td(escapeHtml(dateLabel(row.entryDate, lang)), { nowrap: true }) +
      td(escapeHtml(row.entryNo), { nowrap: true }) +
      td(`<div>${escapeHtml(row.description)}</div>${sub}`) +
      td(moneyOrDash(row.debitUsdCents, lang), { align: 'end', nowrap: true }) +
      td(moneyOrDash(row.creditUsdCents, lang), { align: 'end', nowrap: true }) +
      td(money(row.runningBalanceUsdCents, lang), {
        align: 'end',
        nowrap: true,
        bold: true,
        color: row.runningBalanceUsdCents < 0 ? C.danger : undefined,
      }) +
      `</tr>`
    )
  })
  if (rows.length === 0) rows.push(emptyRow(6, s.reports.ledger.emptyTitle))

  rows.push(
    `<tr>` +
      td(escapeHtml(s.print.totals), { bold: true, bg: C.tint, colSpan: 3 }) +
      td(money(report.totals.debitUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      td(money(report.totals.creditUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      td(money(report.totals.closingBalanceUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      `</tr>`,
  )

  const title = fill(s.reports.ledger.accountTitle, {
    code: report.account.code,
    name: accountName,
  })
  const partyRight = ctx.partyName?.trim()
    ? fill(s.reports.ledger.partyFilter, { name: ctx.partyName.trim() })
    : undefined

  const body =
    summary +
    sectionBar(title, partyRight) +
    table(
      [
        { label: s.print.date },
        { label: s.print.entryNo },
        { label: s.print.description },
        { label: s.print.debit, align: 'end' },
        { label: s.print.credit, align: 'end' },
        { label: s.print.runningBalance, align: 'end' },
      ],
      rows,
    )

  return pageShell(ctx, s.print.ledgerTitle, periodText(from, to, lang, s), body)
}

/* -------------------------------------------------------------------------- */
/*  Shared document helpers (v4.1: statements, vouchers, opening, closing)     */
/* -------------------------------------------------------------------------- */

function formatCurrencySafe(
  minor: number,
  currency: string | null | undefined,
  lang: Lang,
): string {
  const code: CurrencyCode = currency === 'SYP' || currency === 'TL' ? currency : 'USD'
  return formatMoney(minor, code, lang)
}

/** Two-column label/value table used by payable/receivable documents. */
function infoTable(rows: Array<{ label: string; html: string }>): string {
  const body = rows
    .map(
      (row) =>
        `<tr>` +
        td(escapeHtml(row.label), { bg: C.tint, bold: true, style: 'width:22%;' }) +
        td(row.html, { style: 'width:78%;' }) +
        `</tr>`,
    )
    .join('')
  return `<table style="width:100%;border-collapse:collapse;margin-top:8px;table-layout:fixed;"><tbody>${body}</tbody></table>`
}

function signaturesBlock(labels: string[]): string {
  const cells = labels
    .map(
      (label) =>
        `<div style="flex:1 1 140px;min-width:120px;">` +
        `<div style="height:34px;"></div>` +
        `<div style="border-top:1px solid ${C.deep};padding-top:4px;font-size:10.5px;color:${C.deep};text-align:center;font-weight:600;">${escapeHtml(label)}</div>` +
        `</div>`,
    )
    .join('')
  return (
    `<div style="margin-top:28px;display:flex;flex-wrap:wrap;gap:24px;page-break-inside:avoid;">` +
    cells +
    `</div>`
  )
}

function partyTypePrint(type: string | null | undefined, s: AccountingStrings): string {
  if (!type) return ''
  const map = s.partyTypes as Record<string, string>
  return Object.prototype.hasOwnProperty.call(map, type) ? map[type] : type
}

function paymentMethodPrint(method: string, s: AccountingStrings): string {
  const map = s.statement.paymentMethods as Record<string, string>
  return Object.prototype.hasOwnProperty.call(map, method) ? map[method] : method
}

function openingStatusText(entry: OpeningEntryDto, s: AccountingStrings): string {
  if (entry.active && !entry.voided && !entry.reversed) return s.opening.activeBadge
  if (entry.reversed) return s.opening.reversedBadge
  if (entry.voided) return s.opening.voidedBadge
  return s.opening.reversedBadge
}

/* -------------------------------------------------------------------------- */
/*  Detailed party statement                                                   */
/* -------------------------------------------------------------------------- */

function statementDocText(
  row: PartyStatementRowDto,
  detail: PartyStatementDetailDto | null | undefined,
  s: AccountingStrings,
): string {
  if (detail && typeof detail === 'object') {
    if ('voucherNo' in detail) {
      return fill(
        detail.kind === 'receipt' ? s.statement.voucherReceipt : s.statement.voucherPayment,
        { no: detail.voucherNo },
      )
    }
    if ('receiptNo' in detail) {
      return fill(s.statement.saleReceipt, { no: detail.receiptNo })
    }
    if ('purchaseId' in detail) {
      return detail.invoiceRef
        ? fill(s.statement.purchaseInvoice, { ref: detail.invoiceRef })
        : fill(s.statement.purchaseFallback, { id: String(detail.purchaseId) })
    }
  }
  const label = sourceTypeLabel(row.sourceType, s)
  return row.sourceRef?.trim() ? `${label} ${row.sourceRef.trim()}` : label
}

function statementDetailHtml(
  detail: PartyStatementDetailDto,
  lang: Lang,
  s: AccountingStrings,
): string {
  if (detail === null || typeof detail !== 'object') return ''

  if ('receiptNo' in detail) {
    const parts: string[] = []
    if (detail.customerName?.trim()) {
      parts.push(
        `<div style="margin-bottom:4px;font-size:10.5px;color:${C.mid};">${escapeHtml(
          fill(s.statement.saleCustomer, { name: detail.customerName.trim() }),
        )}</div>`,
      )
    }
    const items = Array.isArray(detail.items) ? detail.items : []
    if (items.length > 0) {
      parts.push(
        `<div style="margin:3px 0;font-size:10.5px;font-weight:700;color:${C.deep};">${escapeHtml(
          s.statement.itemsTitle,
        )}</div>`,
      )
      const itemRows = items.map((item) => {
        const name = localizedPair(
          { nameAr: item.nameAr, nameEn: item.nameEn },
          lang,
          item.sku ?? '—',
        )
        return (
          `<tr>` +
          td(escapeHtml(item.sku || '—'), { nowrap: true }) +
          td(escapeHtml(name)) +
          td(escapeHtml(formatNumber(item.qty, 3, 0, lang)), { align: 'end', nowrap: true }) +
          td(escapeHtml(item.unit || '—'), { nowrap: true }) +
          td(
            item.unitPriceUsdCents === null || item.unitPriceUsdCents === undefined
              ? '—'
              : money(item.unitPriceUsdCents, lang),
            { align: 'end', nowrap: true },
          ) +
          td(money(item.lineTotalUsdCents, lang), { align: 'end', nowrap: true }) +
          `</tr>`
        )
      })
      parts.push(
        table(
          [
            { label: s.statement.itemThSku },
            { label: s.statement.itemThName },
            { label: s.statement.itemThQty, align: 'end' },
            { label: s.statement.itemThUnit },
            { label: s.statement.itemThUnitPrice, align: 'end' },
            { label: s.statement.itemThLineTotal, align: 'end' },
          ],
          itemRows,
        ),
      )
    }
    const payments = Array.isArray(detail.payments) ? detail.payments : []
    if (payments.length > 0) {
      parts.push(
        `<div style="margin:6px 0 3px;font-size:10.5px;font-weight:700;color:${C.deep};">${escapeHtml(
          s.statement.paymentsTitle,
        )}</div>`,
      )
      const paymentRows = payments.map(
        (payment) =>
          `<tr>` +
          td(escapeHtml(paymentMethodPrint(payment.method, s))) +
          td(escapeHtml(payment.currency || 'USD'), { nowrap: true }) +
          td(escapeHtml(formatCurrencySafe(payment.amountMinor, payment.currency, lang)), {
            align: 'end',
            nowrap: true,
          }) +
          td(money(payment.usdCents, lang), { align: 'end', nowrap: true }) +
          `</tr>`,
      )
      parts.push(
        table(
          [
            { label: s.statement.paymentThMethod },
            { label: s.statement.paymentThCurrency },
            { label: s.statement.paymentThAmount, align: 'end' },
            { label: s.statement.paymentThUsd, align: 'end' },
          ],
          paymentRows,
        ),
      )
    }
    return parts.join('')
  }

  if ('purchaseId' in detail) {
    const parts: string[] = []
    if (detail.supplierName?.trim()) {
      parts.push(
        `<div style="margin-bottom:4px;font-size:10.5px;color:${C.mid};">${escapeHtml(
          fill(s.statement.purchaseSupplier, { name: detail.supplierName.trim() }),
        )}</div>`,
      )
    }
    const items = Array.isArray(detail.items) ? detail.items : []
    if (items.length > 0) {
      parts.push(
        `<div style="margin:3px 0;font-size:10.5px;font-weight:700;color:${C.deep};">${escapeHtml(
          s.statement.itemsTitle,
        )}</div>`,
      )
      const itemRows = items.map((item) => {
        const name = localizedPair(
          { nameAr: item.nameAr, nameEn: item.nameEn },
          lang,
          item.sku ?? '—',
        )
        return (
          `<tr>` +
          td(escapeHtml(item.sku || '—'), { nowrap: true }) +
          td(escapeHtml(name)) +
          td(escapeHtml(formatNumber(item.qty, 3, 0, lang)), { align: 'end', nowrap: true }) +
          td(escapeHtml(item.unit || '—'), { nowrap: true }) +
          td(
            item.unitCostUsdCents === null || item.unitCostUsdCents === undefined
              ? '—'
              : money(item.unitCostUsdCents, lang),
            { align: 'end', nowrap: true },
          ) +
          td(money(item.lineTotalUsdCents, lang), { align: 'end', nowrap: true }) +
          `</tr>`
        )
      })
      parts.push(
        table(
          [
            { label: s.statement.itemThSku },
            { label: s.statement.itemThName },
            { label: s.statement.itemThQty, align: 'end' },
            { label: s.statement.itemThUnit },
            { label: s.statement.itemThUnitCost, align: 'end' },
            { label: s.statement.itemThLineTotal, align: 'end' },
          ],
          itemRows,
        ),
      )
    }
    return parts.join('')
  }

  if ('voucherNo' in detail) {
    const rows: Array<{ label: string; html: string }> = [
      { label: s.statement.voucherNo, html: escapeHtml(detail.voucherNo) },
      {
        label: s.statement.voucherKind,
        html: escapeHtml(
          detail.kind === 'receipt' ? s.vouchers.kind.receipt : s.vouchers.kind.payment,
        ),
      },
      { label: s.statement.voucherDate, html: escapeHtml(dateLabel(detail.voucherDate, lang)) },
      { label: s.statement.voucherMethod, html: escapeHtml(paymentMethodPrint(detail.method, s)) },
      {
        label: s.statement.voucherAmount,
        html: `${escapeHtml(formatCurrencySafe(detail.amountMinor, detail.currency, lang))} · ${money(detail.amountUsdCents, lang)}`,
      },
      { label: s.statement.voucherDescription, html: escapeHtml(detail.description) },
    ]
    if (detail.partyName?.trim()) {
      const typeText = partyTypePrint(detail.partyType, s)
      rows.push({
        label: s.parties.thParty,
        html: escapeHtml(typeText ? `${detail.partyName.trim()} (${typeText})` : detail.partyName.trim()),
      })
    }
    if (detail.reference?.trim()) {
      rows.push({ label: s.statement.voucherReference, html: escapeHtml(detail.reference.trim()) })
    }
    if (detail.note?.trim()) {
      rows.push({ label: s.statement.voucherNote, html: escapeHtml(detail.note.trim()) })
    }
    if (detail.shiftId !== null && detail.shiftId !== undefined) {
      rows.push({
        label: s.statement.voucherShift.replace('{id}', String(detail.shiftId)),
        html: `#${escapeHtml(detail.shiftId)}`,
      })
    }
    return infoTable(rows)
  }

  return ''
}

export function buildPartyStatementPrintHtml(
  statement: PartyStatementDto,
  ctx: PrintPageContext,
): string {
  const { lang, s } = ctx
  const partyTypeLabel =
    statement.partyType === 'customer' ? s.statement.customerLabel : s.statement.supplierLabel

  const summary = summaryGrid([
    { label: s.statement.openingBalance, html: money(statement.openingBalanceUsdCents, lang) },
    { label: s.statement.totalDebit, html: money(statement.totalDebitUsdCents, lang) },
    { label: s.statement.totalCredit, html: money(statement.totalCreditUsdCents, lang) },
    {
      label: s.statement.closingBalance,
      html: money(statement.closingBalanceUsdCents, lang),
      color: statement.closingBalanceUsdCents < 0 ? C.danger : C.deep,
    },
  ])

  const contactParts = [
    statement.party.phone?.trim(),
    statement.party.email?.trim(),
    statement.party.address?.trim(),
  ].filter((part): part is string => Boolean(part && part.length > 0))

  const partyBox =
    `<div style="margin-top:12px;border:1px solid ${C.light};background:${C.tint};padding:8px 10px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;">` +
    `<div style="min-width:0;">` +
    `<div style="font-size:12.5px;font-weight:700;color:${C.navy};">${escapeHtml(statement.party.name)}</div>` +
    `<div style="font-size:10.5px;color:${C.mid};margin-top:2px;">${escapeHtml(partyTypeLabel)}</div>` +
    `</div>` +
    `<div style="min-width:0;font-size:10.5px;color:${C.deep};text-align:end;">${
      contactParts.length > 0
        ? contactParts.map((p) => escapeHtml(p)).join(' · ')
        : escapeHtml(s.statement.contactNone)
    }</div>` +
    `</div>`

  const rows: string[] = []
  for (const row of statement.rows) {
    const detail = row.detail ?? null
    const docText = statementDocText(row, detail, s)
    const subParts: string[] = [fill(s.statement.entryLabel, { entryNo: row.entryNo })]
    if (row.memo?.trim()) subParts.push(fill(s.statement.memoPrefix, { memo: row.memo.trim() }))
    if (row.sourceRef?.trim()) {
      subParts.push(fill(s.statement.sourceRefPrefix, { ref: row.sourceRef.trim() }))
    }
    rows.push(
      `<tr>` +
        td(escapeHtml(dateLabel(row.entryDate, lang)), { nowrap: true }) +
        td(`<div style="font-weight:600;">${escapeHtml(docText)}</div>`) +
        td(
          `<div>${escapeHtml(row.description)}</div>` +
            `<div style="margin-top:2px;font-size:9.5px;color:${C.mid};">${escapeHtml(subParts.join(' · '))}</div>`,
        ) +
        td(moneyOrDash(row.debitUsdCents, lang), { align: 'end', nowrap: true }) +
        td(moneyOrDash(row.creditUsdCents, lang), { align: 'end', nowrap: true }) +
        td(money(row.runningBalanceUsdCents, lang), {
          align: 'end',
          nowrap: true,
          bold: true,
          color: row.runningBalanceUsdCents < 0 ? C.danger : undefined,
        }) +
        `</tr>`,
    )
    if (detail) {
      const sub = statementDetailHtml(detail, lang, s)
      if (sub) {
        rows.push(
          `<tr>` +
            td(sub, {
              colSpan: 6,
              bg: '#f8fafd',
              style: 'padding:6px 10px;',
            }) +
            `</tr>`,
        )
      }
    }
  }
  if (rows.length === 0) {
    rows.push(emptyRow(6, s.statement.noRowsTitle))
  }
  rows.push(
    `<tr>` +
      td(escapeHtml(s.statement.totals), { bold: true, bg: C.tint, colSpan: 3 }) +
      td(money(statement.totalDebitUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      td(money(statement.totalCreditUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      td(money(statement.closingBalanceUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      `</tr>`,
  )

  const tbl = table(
    [
      { label: s.statement.thDate },
      { label: s.statement.thDocument },
      { label: s.statement.thDescription },
      { label: s.statement.thDebit, align: 'end' },
      { label: s.statement.thCredit, align: 'end' },
      { label: s.statement.thRunning, align: 'end' },
    ],
    rows,
  )

  const hasLegacy =
    statement.storedLegacyBalanceUsdCents !== null &&
    typeof statement.storedLegacyBalanceUsdCents === 'number'
  const legacyDiff = hasLegacy
    ? statement.ledgerDifferenceUsdCents ??
      statement.closingBalanceUsdCents - (statement.storedLegacyBalanceUsdCents as number)
    : null
  const reconciliationWarning =
    hasLegacy &&
    (statement.reconciled === false ||
      legacyDiff !== null && legacyDiff !== 0 ||
      statement.storedLegacyBalanceUsdCents !== statement.closingBalanceUsdCents)

  let reconciliation = ''
  if (reconciliationWarning && legacyDiff !== null) {
    const template =
      statement.partyType === 'customer'
        ? s.statement.reconciliationBody
        : s.statement.reconciliationBodyGeneric
    const text = fill(template, {
      stored: formatMoney(statement.storedLegacyBalanceUsdCents as number, 'USD', lang),
      closing: formatMoney(statement.closingBalanceUsdCents, 'USD', lang),
      difference: formatMoney(legacyDiff, 'USD', lang),
    })
    reconciliation =
      `<div style="margin-top:10px;border:1px solid ${C.danger};background:#fdf2f0;padding:8px 10px;page-break-inside:avoid;">` +
      `<div style="font-size:11px;font-weight:700;color:${C.danger};">${escapeHtml(s.statement.reconciliationTitle)}</div>` +
      `<div style="font-size:10.5px;color:${C.danger};margin-top:2px;">${escapeHtml(text)}</div>` +
      `</div>`
  }

  const body =
    summary +
    partyBox +
    sectionBar(
      s.statement.title,
      statement.partyType === 'customer'
        ? s.statement.balanceConventionCustomer
        : s.statement.balanceConventionSupplier,
    ) +
    tbl +
    reconciliation +
    signaturesBlock([
      s.print.signatures.party,
      s.print.signatures.accountant,
      s.print.signatures.manager,
    ])

  const periodLabel = fill(s.statement.periodLabel, {
    from: dateLabel(statement.from, lang),
    to: dateLabel(statement.to, lang),
  })

  return pageShell(ctx, s.statement.title, periodLabel, body)
}

/* -------------------------------------------------------------------------- */
/*  Receipt / payment voucher                                                  */
/* -------------------------------------------------------------------------- */

export function buildVoucherPrintHtml(voucher: VoucherDto, ctx: PrintPageContext): string {
  const { lang, s } = ctx
  const isReceipt = voucher.kind === 'receipt'
  const title = isReceipt ? s.vouchers.receiptTitle : s.vouchers.paymentTitle
  const contraName = localizedPair(
    { nameAr: voucher.contraAccountNameAr, nameEn: voucher.contraAccountNameEn },
    lang,
  )
  const partyTypeLabel = partyTypePrint(voucher.partyType, s)
  const partyName = voucher.partyName?.trim() || s.common.unnamed

  const summary = summaryGrid([
    {
      label: s.vouchers.thAmount,
      html: escapeHtml(formatCurrencySafe(voucher.amountMinor, voucher.currency, lang)),
    },
    { label: s.vouchers.amountUsd, html: money(voucher.amountUsdCents, lang) },
    { label: s.vouchers.method, html: escapeHtml(s.vouchers.methods[voucher.method]) },
    {
      label: s.vouchers.statusLabel,
      html: escapeHtml(s.vouchers.status[voucher.status]),
      color: voucher.status === 'active' ? C.success : C.danger,
    },
  ])

  const rows: Array<{ label: string; html: string }> = [
    { label: s.vouchers.thVoucherNo, html: escapeHtml(voucher.voucherNo) },
    { label: s.vouchers.voucherDate, html: escapeHtml(dateLabel(voucher.voucherDate, lang)) },
    {
      label: isReceipt ? s.vouchers.receivedFrom : s.vouchers.paidTo,
      html: escapeHtml(partyTypeLabel ? `${partyName} (${partyTypeLabel})` : partyName),
    },
    { label: s.vouchers.method, html: escapeHtml(s.vouchers.methods[voucher.method]) },
    {
      label: s.vouchers.contraAccount,
      html: `<span style="font-weight:600;">${escapeHtml(voucher.contraAccountCode)}</span> — ${escapeHtml(contraName)}`,
    },
    {
      label: s.vouchers.paymentAccount,
      html: escapeHtml(s.vouchers.methodAccount[voucher.method]),
    },
    {
      label: s.vouchers.amount,
      html: `${escapeHtml(formatCurrencySafe(voucher.amountMinor, voucher.currency, lang))} · ${money(voucher.amountUsdCents, lang)}`,
    },
    { label: s.vouchers.description, html: escapeHtml(voucher.description) },
  ]
  if (voucher.currency !== 'USD') {
    const rateText = voucher.rateUnitsPerUsd
      ? fill(s.vouchers.rateLine, {
          rate: formatRateDisplay(voucher.rateUnitsPerUsd, lang),
          currency: voucher.currency,
        })
      : '—'
    rows.push({ label: s.vouchers.currency, html: escapeHtml(rateText) })
  }
  if (voucher.reference?.trim()) {
    rows.push({ label: s.vouchers.reference, html: escapeHtml(voucher.reference.trim()) })
  }
  if (voucher.note?.trim()) {
    rows.push({ label: s.vouchers.note, html: escapeHtml(voucher.note.trim()) })
  }
  rows.push({ label: s.vouchers.entryNo, html: escapeHtml(voucher.entryNo) })
  if (voucher.status === 'reversed') {
    const revText = [
      voucher.reversalEntryId !== null
        ? fill(s.vouchers.reversalEntry, { id: String(voucher.reversalEntryId) })
        : '',
      voucher.reversedBy ? `${s.vouchers.reversedBy}: ${voucher.reversedBy}` : '',
      voucher.reversedAt ? `${s.vouchers.reversedAt}: ${formatBusinessDate(voucher.reversedAt.slice(0, 10), lang)}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    if (revText) rows.push({ label: s.vouchers.reversalTitle, html: escapeHtml(revText) })
  }

  const body =
    summary +
    infoTable(rows) +
    signaturesBlock([
      s.print.signatures.received,
      s.print.signatures.accountant,
      s.print.signatures.manager,
    ])

  const periodLabel = `${s.vouchers.voucherDate}: ${dateLabel(voucher.voucherDate, lang)}`
  return pageShell(ctx, title, periodLabel, body)
}

/* -------------------------------------------------------------------------- */
/*  Opening entry                                                              */
/* -------------------------------------------------------------------------- */

export function buildOpeningEntryPrintHtml(
  entry: OpeningEntryDto,
  ctx: PrintPageContext,
): string {
  const { lang, s } = ctx
  const status = openingStatusText(entry, s)

  const summary = summaryGrid([
    { label: s.opening.thEntryNo, html: escapeHtml(entry.entryNo) },
    { label: s.opening.thDate, html: escapeHtml(dateLabel(entry.entryDate, lang)) },
    { label: s.opening.thDebit, html: money(entry.totalDebitUsdCents, lang) },
    { label: s.opening.thCredit, html: money(entry.totalCreditUsdCents, lang) },
    {
      label: s.opening.thStatus,
      html: escapeHtml(status),
      color: entry.active && !entry.voided && !entry.reversed ? C.success : C.danger,
    },
  ])

  const infoRows: Array<{ label: string; html: string }> = [
    { label: s.common.description, html: escapeHtml(entry.description) },
  ]
  if (entry.note?.trim()) infoRows.push({ label: s.common.note, html: escapeHtml(entry.note.trim()) })
  if (entry.sourceRef?.trim()) {
    infoRows.push({ label: s.opening.sourceRef, html: escapeHtml(entry.sourceRef.trim()) })
  }
  if (entry.createdBy?.trim()) {
    infoRows.push({ label: s.opening.createdBy, html: escapeHtml(entry.createdBy.trim()) })
  }

  const lineRows = entry.lines.map((line) => {
    const accountName = localizedPair(
      { nameAr: line.accountNameAr, nameEn: line.accountNameEn },
      lang,
    )
    const party = linePartyText(
      { partyType: line.partyType, partyName: line.partyName },
      s,
    )
    return (
      `<tr>` +
      td(
        `<span style="font-weight:700;">${escapeHtml(line.accountCode)}</span> — ${escapeHtml(accountName)}`,
      ) +
      td(escapeHtml(line.memo || '—')) +
      td(escapeHtml(party || '—')) +
      td(moneyOrDash(line.debitUsdCents, lang), { align: 'end', nowrap: true }) +
      td(moneyOrDash(line.creditUsdCents, lang), { align: 'end', nowrap: true }) +
      `</tr>`
    )
  })
  if (lineRows.length === 0) lineRows.push(emptyRow(5, s.reports.shared.emptyTitle))
  lineRows.push(
    `<tr>` +
      td(escapeHtml(s.opening.totals), { bold: true, bg: C.tint, colSpan: 3 }) +
      td(money(entry.totalDebitUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      td(money(entry.totalCreditUsdCents, lang), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      `</tr>`,
  )

  const tbl = table(
    [
      { label: s.opening.thAccount },
      { label: s.opening.thMemo },
      { label: s.opening.thParty },
      { label: s.opening.thDebit, align: 'end' },
      { label: s.opening.thCredit, align: 'end' },
    ],
    lineRows,
  )

  const body =
    summary +
    infoTable(infoRows) +
    sectionBar(s.openingForm.linesTitle, entry.entryNo) +
    tbl +
    signaturesBlock([
      s.print.signatures.preparedBy,
      s.print.signatures.accountant,
      s.print.signatures.manager,
    ])

  const periodLabel = `${s.opening.thDate}: ${dateLabel(entry.entryDate, lang)}`
  return pageShell(ctx, s.opening.title, periodLabel, body)
}

/* -------------------------------------------------------------------------- */
/*  Closing accounts statement                                                 */
/* -------------------------------------------------------------------------- */

export function buildClosingPrintHtml(
  data: {
    year: number
    from: string
    to: string
    preview: ClosingPreviewDto
    active: ClosingDto | null
  },
  ctx: PrintPageContext,
): string {
  const { lang, s } = ctx
  const { preview, active } = data
  const net = preview.netIncomeUsdCents
  const netLabel = net >= 0 ? s.closing.netProfit : s.closing.netLoss

  const summary = summaryGrid([
    { label: s.closing.totalRevenue, html: money(preview.totalRevenueUsdCents, lang) },
    { label: s.closing.totalExpenses, html: money(preview.totalExpensesUsdCents, lang) },
    {
      label: s.closing.netIncome,
      html: money(net, lang),
      color: net >= 0 ? C.success : C.danger,
    },
    {
      label: s.closing.entryNo,
      html: active ? escapeHtml(active.entryNo) : '—',
      color: active ? C.deep : C.mid,
    },
  ])

  const closingSection = (
    title: string,
    rows: Array<{ code: string; nameAr: string; nameEn: string; amountUsdCents: number }>,
    totalLabel: string,
    totalCents: number,
    emptyText: string,
  ): string => {
    const bodyRows = rows.map(
      (row) =>
        `<tr>` +
        td(escapeHtml(row.code), { nowrap: true }) +
        td(escapeHtml(localizedPair(row, lang))) +
        td(money(row.amountUsdCents, lang), {
          align: 'end',
          nowrap: true,
          color: row.amountUsdCents < 0 ? C.danger : undefined,
        }) +
        `</tr>`,
    )
    if (bodyRows.length === 0) bodyRows.push(emptyRow(3, emptyText))
    bodyRows.push(
      `<tr>` +
        td(escapeHtml(totalLabel), { bold: true, bg: C.tint, colSpan: 2 }) +
        td(money(totalCents, lang), { align: 'end', bold: true, bg: C.tint, nowrap: true }) +
        `</tr>`,
    )
    return (
      sectionBar(title, money(totalCents, lang)) +
      table(
        [
          { label: s.closing.thCode },
          { label: s.closing.thAccount },
          { label: s.closing.thAmount, align: 'end' },
        ],
        bodyRows,
      )
    )
  }

  const netBar =
    `<div style="margin-top:12px;display:flex;justify-content:space-between;gap:12px;border:1px solid ${
      net >= 0 ? C.success : C.danger
    };background:${net >= 0 ? '#ecf7f1' : '#fdf2f0'};padding:8px 10px;font-size:12.5px;font-weight:700;color:${
      net >= 0 ? C.success : C.danger
    };">` +
    `<span>${escapeHtml(netLabel)} — ${escapeHtml(s.closing.netIncome)}</span>` +
    `<span>${money(net, lang)}</span>` +
    `</div>`

  let closingInfo = ''
  if (active) {
    const infoRows: Array<{ label: string; html: string }> = [
      { label: s.closing.entryNo, html: `<span style="font-weight:700;">${escapeHtml(active.entryNo)}</span>` },
      {
        label: s.closing.statusLabel,
        html: escapeHtml(s.closing.status[active.status]),
      },
      { label: s.closing.fromDate, html: escapeHtml(dateLabel(active.fromDate, lang)) },
      { label: s.closing.toDate, html: escapeHtml(dateLabel(active.toDate, lang)) },
      { label: s.closing.historyThNet, html: money(active.netIncomeUsdCents, lang) },
      { label: s.closing.createdBy, html: escapeHtml(active.createdBy || s.common.unknown) },
      {
        label: s.closing.createdAt,
        html: escapeHtml(formatBusinessDate(active.createdAt.slice(0, 10), lang)),
      },
    ]
    if (active.status === 'reversed') {
      if (active.reversalEntryId !== null) {
        infoRows.push({
          label: s.closing.reversalEntry.replace('{id}', String(active.reversalEntryId)),
          html: `#${escapeHtml(active.reversalEntryId)}`,
        })
      }
      if (active.reversedBy) {
        infoRows.push({ label: s.closing.reversedBy, html: escapeHtml(active.reversedBy) })
      }
      if (active.reversedAt) {
        infoRows.push({
          label: s.closing.reversedAt,
          html: escapeHtml(formatBusinessDate(active.reversedAt.slice(0, 10), lang)),
        })
      }
    }
    closingInfo =
      sectionBar(s.closing.activeTitle) +
      infoTable(infoRows)
  } else {
    closingInfo =
      `<div style="margin-top:12px;border:1px dashed ${C.mid};padding:8px 10px;font-size:11px;color:${C.mid};text-align:center;">` +
      `${escapeHtml(s.closing.noActive)}` +
      `</div>`
  }

  const body =
    summary +
    closingSection(
      s.closing.revenueSection,
      preview.revenue,
      s.closing.totalRevenue,
      preview.totalRevenueUsdCents,
      s.closing.noRevenue,
    ) +
    closingSection(
      s.closing.expensesSection,
      preview.expense,
      s.closing.totalExpenses,
      preview.totalExpensesUsdCents,
      s.closing.noExpenses,
    ) +
    netBar +
    closingInfo +
    signaturesBlock([
      s.print.signatures.preparedBy,
      s.print.signatures.accountant,
      s.print.signatures.manager,
    ])

  const title = fill(s.print.closingTitle, { year: String(data.year) })
  return pageShell(ctx, title, periodText(data.from, data.to, lang, s), body)
}

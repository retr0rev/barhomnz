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
  IncomeStatementReportDto,
  LedgerReportDto,
  TrialBalanceReportDto,
} from '../../lib/api'
import { formatBusinessDate, formatMoney } from '../../lib/format'
import { escapeHtml } from '../../lib/printHtml'
import type { Lang } from '../../i18n/en'
import { fill } from '../../i18n/v2/tr'
import { localizedPair, type AccountingStrings } from './shared'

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

export interface PrintReportContext {
  shopName: string
  lang: Lang
  s: AccountingStrings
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
  ctx: PrintReportContext,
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
    td('', { bg: C.tint, colSpan: 2 }) +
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

  const noteColor = report.balanced ? C.success : C.danger
  const note =
    `<div style="margin-top:8px;font-size:10.5px;color:${noteColor};font-weight:600;">` +
    `${escapeHtml(report.balanced ? s.reports.trial.balancedNote : s.reports.trial.unbalancedNote)}` +
    `</div>`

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

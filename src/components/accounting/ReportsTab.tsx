import { useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Banknote,
  BookOpenText,
  Check,
  FileText,
  Landmark,
  Printer,
  RefreshCw,
  Scale,
  TrendingUp,
  type LucideIcon,
} from 'lucide-react'
import {
  accountingApi,
  customersApi,
  suppliersApi,
  type AccountDto,
  type BalanceSheetReportDto,
  type CashFlowReportDto,
  type IncomeStatementReportDto,
  type LedgerReportDto,
  type TrialBalanceReportDto,
} from '../../lib/api'
import { formatBusinessDate } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { useAppStore } from '../../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
} from '../kit'
import {
  buildBalanceSheetPrintHtml,
  buildCashFlowPrintHtml,
  buildIncomeStatementPrintHtml,
  buildLedgerPrintHtml,
  buildTrialBalancePrintHtml,
  type PrintReportContext,
} from './print'
import {
  accountingErrorText,
  BalancedBadge,
  firstOfMonthIso,
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  todayIso,
  TypeBadge,
  useAsyncData,
  type AccountingStrings,
} from './shared'
import { PartyStatementView } from './PartyStatementView'

type Subtab =
  | 'trial-balance'
  | 'income-statement'
  | 'balance-sheet'
  | 'cash-flow'
  | 'ledger'
  | 'statement'
type Lang = 'ar' | 'en'

const SUBTABS: readonly { key: Subtab; icon: LucideIcon }[] = [
  { key: 'trial-balance', icon: Scale },
  { key: 'income-statement', icon: TrendingUp },
  { key: 'balance-sheet', icon: Landmark },
  { key: 'cash-flow', icon: Banknote },
  { key: 'ledger', icon: BookOpenText },
  { key: 'statement', icon: FileText },
]

interface Filters {
  from: string
  to: string
  asOf: string
  ledgerAccountId: string
  ledgerParty: string
  statementPartyType: 'customer' | 'supplier'
  statementPartyId: string
}

function defaultFilters(): Filters {
  return {
    from: firstOfMonthIso(),
    to: todayIso(),
    asOf: todayIso(),
    ledgerAccountId: '',
    ledgerParty: '',
    statementPartyType: 'customer',
    statementPartyId: '',
  }
}

type ReportResult =
  | { kind: 'trial'; report: TrialBalanceReportDto }
  | { kind: 'income'; report: IncomeStatementReportDto }
  | { kind: 'balance'; report: BalanceSheetReportDto }
  | { kind: 'cash'; report: CashFlowReportDto }
  | { kind: 'ledger'; report: LedgerReportDto }
  | { kind: 'idle' }

const EXPECTED_KIND: Record<Subtab, ReportResult['kind']> = {
  'trial-balance': 'trial',
  'income-statement': 'income',
  'balance-sheet': 'balance',
  'cash-flow': 'cash',
  ledger: 'ledger',
  statement: 'idle',
}

/* -------------------------------------------------------------------------- */
/*  Small rendering helpers                                                    */
/* -------------------------------------------------------------------------- */

type TileTone = 'ink' | 'success' | 'danger' | 'brand' | 'warning' | 'accent'

const TILE_TONE: Record<TileTone, string> = {
  ink: 'text-ink',
  success: 'text-success',
  danger: 'text-danger',
  brand: 'text-brand',
  warning: 'text-warning',
  accent: 'text-accent',
}

function MetricTile({
  label,
  value,
  tone = 'ink',
  hint,
}: {
  label: string
  value: string
  tone?: TileTone
  hint?: string
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
      <p className="text-[11.5px] font-medium text-muted">{label}</p>
      <p className={`num mt-1 font-display text-[18px] font-semibold leading-7 ${TILE_TONE[tone]}`}>
        {value}
      </p>
      {hint ? <p className="mt-0.5 text-[11px] leading-4 text-muted">{hint}</p> : null}
    </div>
  )
}

function MoneyCell({
  cents,
  lang,
  bold,
  colored,
}: {
  cents: number
  lang: Lang
  bold?: boolean
  colored?: boolean
}) {
  const zero = cents === 0
  const negative = cents < 0
  return (
    <span
      className={
        'num whitespace-nowrap ' +
        (zero ? 'text-muted ' : '') +
        (bold ? 'font-semibold ' : '') +
        (colored && negative ? 'text-danger' : 'text-ink')
      }
    >
      {zero ? '—' : formatUsd(cents, lang)}
    </span>
  )
}

function ReportCardHeader({
  title,
  subtitle,
  icon,
  action,
}: {
  title: string
  subtitle?: string
  icon?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="border-b border-line px-4 py-4 sm:px-5">
      <CardHeader title={title} subtitle={subtitle} icon={icon} action={action} />
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Trial balance                                                              */
/* -------------------------------------------------------------------------- */

function TrialBalanceView({
  report,
  lang,
  s,
}: {
  report: TrialBalanceReportDto
  lang: Lang
  s: AccountingStrings
}) {
  const period = fill(s.reports.shared.period, {
    from: formatBusinessDate(report.from, lang),
    to: formatBusinessDate(report.to, lang),
  })
  const totals = report.totals
  const openingBalanced =
    report.openingBalanced ?? totals.openingDebitUsdCents === totals.openingCreditUsdCents
  const periodBalanced =
    report.periodBalanced ?? totals.periodDebitUsdCents === totals.periodCreditUsdCents
  const closingBalanced =
    report.closingBalanced ?? totals.closingDebitUsdCents === totals.closingCreditUsdCents
  const balanceFlags = [
    {
      key: 'opening',
      ok: openingBalanced,
      text: openingBalanced
        ? s.reports.trial.openingBalanced
        : s.reports.trial.openingUnbalanced,
    },
    {
      key: 'period',
      ok: periodBalanced,
      text: periodBalanced
        ? s.reports.trial.periodBalanced
        : s.reports.trial.periodUnbalanced,
    },
    {
      key: 'closing',
      ok: closingBalanced,
      text: closingBalanced
        ? s.reports.trial.closingBalanced
        : s.reports.trial.closingUnbalanced,
    },
  ]
  return (
    <Card className="overflow-hidden">
      <ReportCardHeader
        title={s.reports.trial.title}
        subtitle={period}
        icon={<Scale className="size-5" />}
        action={<BalancedBadge balanced={report.balanced} s={s} />}
      />
      {report.rows.length === 0 ? (
        <EmptyState
          compact
          icon={<Scale className="size-5" />}
          title={s.reports.shared.emptyTitle}
          description={s.reports.shared.emptyDescription}
        />
      ) : (
        <div className="thin-scroll overflow-x-auto">
          <table className="w-full min-w-[1080px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/60 text-[11px] text-muted">
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                  {s.reports.shared.code}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                  {s.reports.shared.account}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.trial.thOpeningDebit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.trial.thOpeningCredit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.trial.thPeriodDebit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.trial.thPeriodCredit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.trial.thClosingDebit}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                  {s.reports.trial.thClosingCredit}
                </th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => (
                <tr
                  key={row.accountId}
                  className="border-t border-line/70 transition-colors hover:bg-surface-2/50"
                >
                  <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                    {row.code}
                  </td>
                  <td className="px-3 py-2.5 text-[12.5px] font-medium text-ink">
                    {localizedPair(row, lang)}
                  </td>
                  <td className="px-3 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.openingDebitUsdCents} lang={lang} />
                  </td>
                  <td className="px-3 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.openingCreditUsdCents} lang={lang} />
                  </td>
                  <td className="px-3 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.periodDebitUsdCents} lang={lang} />
                  </td>
                  <td className="px-3 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.periodCreditUsdCents} lang={lang} />
                  </td>
                  <td className="px-3 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.closingDebitUsdCents} lang={lang} />
                  </td>
                  <td className="px-4 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.closingCreditUsdCents} lang={lang} />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-2/60">
                <td
                  colSpan={2}
                  className="whitespace-nowrap px-4 py-2.5 text-[12px] font-semibold text-ink"
                >
                  {s.reports.trial.totalsNote}
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totals.openingDebitUsdCents} lang={lang} bold />
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totals.openingCreditUsdCents} lang={lang} bold />
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totals.periodDebitUsdCents} lang={lang} bold />
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totals.periodCreditUsdCents} lang={lang} bold />
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totals.closingDebitUsdCents} lang={lang} bold />
                </td>
                <td className="px-4 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totals.closingCreditUsdCents} lang={lang} bold />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <div className="space-y-2 border-t border-line px-4 py-3 text-[11.5px] leading-5 sm:px-5">
        <div className={report.balanced ? 'text-success' : 'text-danger'}>
          {report.balanced ? s.reports.trial.balancedNote : s.reports.trial.unbalancedNote}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {balanceFlags.map((flag) => (
            <Badge key={flag.key} tone={flag.ok ? 'success' : 'danger'} dot>
              {flag.text}
            </Badge>
          ))}
        </div>
      </div>
    </Card>
  )
}

/* -------------------------------------------------------------------------- */
/*  Income statement                                                           */
/* -------------------------------------------------------------------------- */

function StatementRows({
  rows,
  lang,
  s,
}: {
  rows: Array<{ accountId: number; code: string; nameAr: string; nameEn: string; amountUsdCents: number }>
  lang: Lang
  s: AccountingStrings
}) {
  return (
    <div className="thin-scroll overflow-x-auto">
      <table className="w-full min-w-[420px] text-start text-sm">
        <thead>
          <tr className="bg-surface-2/60 text-[11.5px] text-muted">
            <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
              {s.reports.shared.code}
            </th>
            <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
              {s.reports.shared.account}
            </th>
            <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
              {s.reports.shared.amount}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.accountId} className="border-t border-line/70">
              <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                {row.code}
              </td>
              <td className="px-3 py-2.5 text-[12.5px] text-ink">
                {localizedPair(row, lang)}
              </td>
              <td className="px-4 py-2.5 text-end text-[12.5px]">
                <MoneyCell cents={row.amountUsdCents} lang={lang} colored />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function IncomeStatementView({
  report,
  lang,
  s,
}: {
  report: IncomeStatementReportDto
  lang: Lang
  s: AccountingStrings
}) {
  const period = fill(s.reports.shared.period, {
    from: formatBusinessDate(report.from, lang),
    to: formatBusinessDate(report.to, lang),
  })
  const netNegative = report.netIncomeUsdCents < 0
  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <CardHeader
          title={s.reports.income.title}
          subtitle={period}
          icon={<TrendingUp className="size-5" />}
        />
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          <MetricTile
            label={s.reports.income.totalRevenue}
            value={formatUsd(report.totalRevenueUsdCents, lang)}
            tone="brand"
          />
          <MetricTile
            label={s.reports.income.costOfGoods}
            value={formatUsd(report.costOfGoodsUsdCents, lang)}
            tone="warning"
            hint={s.reports.income.cogsHint}
          />
          <MetricTile
            label={s.reports.income.grossProfit}
            value={formatUsd(report.grossProfitUsdCents, lang)}
            tone={report.grossProfitUsdCents < 0 ? 'danger' : 'success'}
          />
          <MetricTile
            label={s.reports.income.totalExpenses}
            value={formatUsd(report.totalExpensesUsdCents, lang)}
            tone="danger"
          />
          <MetricTile
            label={s.reports.income.netIncome}
            value={formatUsd(report.netIncomeUsdCents, lang)}
            tone={netNegative ? 'danger' : 'success'}
            hint={netNegative ? s.reports.income.netNegativeHint : s.reports.income.netPositiveHint}
          />
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="overflow-hidden">
          <ReportCardHeader
            title={s.reports.income.revenueSection}
            icon={<TrendingUp className="size-5" />}
            action={
              <span className="num text-[12.5px] font-semibold text-ink">
                {formatUsd(report.totalRevenueUsdCents, lang)}
              </span>
            }
          />
          {report.revenue.length === 0 ? (
            <EmptyState compact title={s.reports.income.noRevenue} />
          ) : (
            <StatementRows rows={report.revenue} lang={lang} s={s} />
          )}
          <div className="flex items-center justify-between gap-3 border-t-2 border-line bg-surface-2/50 px-4 py-2.5">
            <span className="text-[12px] font-semibold text-ink">
              {s.reports.income.totalRevenue}
            </span>
            <span className="num text-[12.5px] font-semibold text-ink">
              {formatUsd(report.totalRevenueUsdCents, lang)}
            </span>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <ReportCardHeader
            title={s.reports.income.expensesSection}
            icon={<Banknote className="size-5" />}
            action={
              <span className="num text-[12.5px] font-semibold text-ink">
                {formatUsd(report.totalExpensesUsdCents, lang)}
              </span>
            }
          />
          {report.expenses.length === 0 ? (
            <EmptyState compact title={s.reports.income.noExpenses} />
          ) : (
            <StatementRows rows={report.expenses} lang={lang} s={s} />
          )}
          <div className="flex items-center justify-between gap-3 border-t-2 border-line bg-surface-2/50 px-4 py-2.5">
            <span className="text-[12px] font-semibold text-ink">
              {s.reports.income.totalExpenses}
            </span>
            <span className="num text-[12.5px] font-semibold text-ink">
              {formatUsd(report.totalExpensesUsdCents, lang)}
            </span>
          </div>
        </Card>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Balance sheet                                                              */
/* -------------------------------------------------------------------------- */

function BalanceSection({
  title,
  rows,
  lang,
  s,
  totalLabel,
  totalCents,
  emptyText,
  extraRows,
}: {
  title: string
  rows: Array<{ accountId: number; code: string; nameAr: string; nameEn: string; amountUsdCents: number }>
  lang: Lang
  s: AccountingStrings
  totalLabel: string
  totalCents: number
  emptyText: string
  extraRows?: Array<{ key: string; label: string; cents: number; bold?: boolean; muted?: boolean }>
}) {
  const showEmpty = rows.length === 0 && (!extraRows || extraRows.length === 0)
  return (
    <Card className="overflow-hidden">
      <ReportCardHeader title={title} />
      {showEmpty ? (
        <EmptyState compact title={emptyText} />
      ) : (
        <div className="thin-scroll overflow-x-auto">
          <table className="w-full min-w-[380px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                  {s.reports.shared.code}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                  {s.reports.shared.account}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                  {s.reports.shared.amount}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.accountId} className="border-t border-line/70">
                  <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                    {row.code}
                  </td>
                  <td className="px-3 py-2.5 text-[12.5px] text-ink">
                    {localizedPair(row, lang)}
                  </td>
                  <td className="px-4 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.amountUsdCents} lang={lang} colored />
                  </td>
                </tr>
              ))}
              {extraRows?.map((row) => (
                <tr key={row.key} className="border-t border-line/70 bg-surface-2/30">
                  <td className="px-4 py-2.5" />
                  <td
                    className={
                      'px-3 py-2.5 text-[12.5px] ' +
                      (row.bold ? 'font-semibold text-ink' : 'text-ink') +
                      (row.muted ? ' text-muted' : '')
                    }
                  >
                    {row.label}
                  </td>
                  <td className="px-4 py-2.5 text-end text-[12.5px]">
                    <MoneyCell cents={row.cents} lang={lang} bold={row.bold} colored />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-2/60">
                <td colSpan={2} className="px-4 py-2.5 text-[12px] font-semibold text-ink">
                  {totalLabel}
                </td>
                <td className="px-4 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={totalCents} lang={lang} bold />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </Card>
  )
}

function BalanceSheetView({
  report,
  lang,
  s,
}: {
  report: BalanceSheetReportDto
  lang: Lang
  s: AccountingStrings
}) {
  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <CardHeader
          title={s.reports.balance.title}
          subtitle={fill(s.reports.shared.asOfLabel, {
            date: formatBusinessDate(report.asOf, lang),
          })}
          icon={<Landmark className="size-5" />}
          action={<BalancedBadge balanced={report.balanced} s={s} />}
        />
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <MetricTile
            label={s.reports.balance.totalAssets}
            value={formatUsd(report.totalAssetsUsdCents, lang)}
            tone="brand"
          />
          <MetricTile
            label={s.reports.balance.totalLiabilities}
            value={formatUsd(report.totalLiabilitiesUsdCents, lang)}
            tone="warning"
          />
          <MetricTile
            label={s.reports.balance.totalEquity}
            value={formatUsd(report.totalEquityUsdCents, lang)}
            tone="accent"
          />
          <MetricTile
            label={s.reports.shared.difference}
            value={formatUsd(report.differenceUsdCents, lang)}
            tone={report.balanced ? 'success' : 'danger'}
          />
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <BalanceSection
          title={s.reports.balance.assetsSection}
          rows={report.assets}
          lang={lang}
          s={s}
          totalLabel={s.reports.balance.totalAssets}
          totalCents={report.totalAssetsUsdCents}
          emptyText={s.reports.balance.noAssets}
        />
        <div className="space-y-4">
          <BalanceSection
            title={s.reports.balance.liabilitiesSection}
            rows={report.liabilities}
            lang={lang}
            s={s}
            totalLabel={s.reports.balance.totalLiabilities}
            totalCents={report.totalLiabilitiesUsdCents}
            emptyText={s.reports.balance.noLiabilities}
          />
          <BalanceSection
            title={s.reports.balance.equitySection}
            rows={report.equity}
            lang={lang}
            s={s}
            totalLabel={s.reports.balance.totalEquity}
            totalCents={report.totalEquityUsdCents}
            emptyText={s.reports.balance.noEquity}
            extraRows={[
              {
                key: 'equity-accounts-total',
                label: s.reports.balance.equityAccounts,
                cents: report.equityAccountsTotalUsdCents,
                bold: true,
              },
              {
                key: 'current-earnings',
                label: s.reports.balance.currentEarnings,
                cents: report.currentEarningsUsdCents,
              },
            ]}
          />
        </div>
      </div>

      <div
        className={
          'rounded-2xl border px-4 py-3 text-[12px] leading-5 ' +
          (report.balanced
            ? 'border-success/30 bg-success-soft text-success'
            : 'border-danger/30 bg-danger-soft text-danger')
        }
      >
        {report.balanced
          ? s.reports.balance.balancedNote
          : fill(s.reports.balance.unbalancedNote, {
              amount: formatUsd(report.differenceUsdCents, lang),
            })}
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Cash flow                                                                  */
/* -------------------------------------------------------------------------- */

function CashFlowView({
  report,
  lang,
  s,
}: {
  report: CashFlowReportDto
  lang: Lang
  s: AccountingStrings
}) {
  const period = fill(s.reports.shared.period, {
    from: formatBusinessDate(report.from, lang),
    to: formatBusinessDate(report.to, lang),
  })
  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <CardHeader
          title={s.reports.cash.title}
          subtitle={period}
          icon={<Banknote className="size-5" />}
        />
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <MetricTile
            label={s.reports.cash.openingCash}
            value={formatUsd(report.openingCashUsdCents, lang)}
            tone="ink"
          />
          <MetricTile
            label={s.reports.cash.operating}
            value={formatUsd(report.operatingUsdCents, lang)}
            tone="brand"
            hint={s.reports.cash.operatingHint}
          />
          <MetricTile
            label={s.reports.cash.investing}
            value={formatUsd(report.investingUsdCents, lang)}
            tone="accent"
            hint={s.reports.cash.investingHint}
          />
          <MetricTile
            label={s.reports.cash.financing}
            value={formatUsd(report.financingUsdCents, lang)}
            tone="warning"
            hint={s.reports.cash.financingHint}
          />
          <MetricTile
            label={s.reports.cash.netChange}
            value={formatUsd(report.netChangeUsdCents, lang)}
            tone={report.netChangeUsdCents < 0 ? 'danger' : 'success'}
          />
          <MetricTile
            label={s.reports.cash.closingCash}
            value={formatUsd(report.closingCashUsdCents, lang)}
            tone="brand"
          />
        </div>
        <p className="mt-3 text-[11.5px] text-muted">{s.reports.cash.closingFormula}</p>
      </Card>

      <Card className="overflow-hidden">
        <ReportCardHeader
          title={fill(s.reports.cash.accountsTitle, {
            date: formatBusinessDate(report.to, lang),
          })}
          icon={<Banknote className="size-5" />}
        />
        {report.cashAccounts.length === 0 ? (
          <EmptyState compact title={s.reports.cash.noAccounts} />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[460px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {s.reports.shared.code}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.reports.shared.account}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {s.reports.cash.thBalance}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.cashAccounts.map((acc) => (
                  <tr key={acc.accountId} className="border-t border-line/70">
                    <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                      {acc.code}
                    </td>
                    <td className="px-3 py-2.5 text-[12.5px] text-ink">
                      {localizedPair(acc, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end text-[12.5px]">
                      <MoneyCell cents={acc.balanceUsdCents} lang={lang} colored />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  General ledger                                                             */
/* -------------------------------------------------------------------------- */

function LedgerView({
  report,
  lang,
  s,
  partyName,
}: {
  report: LedgerReportDto
  lang: Lang
  s: AccountingStrings
  partyName: string
}) {
  const accountName = localizedPair(
    { nameAr: report.account.nameAr, nameEn: report.account.nameEn },
    lang,
  )
  return (
    <Card className="overflow-hidden">
      <ReportCardHeader
        title={s.reports.ledger.title}
        subtitle={fill(s.reports.ledger.accountTitle, {
          code: report.account.code,
          name: accountName,
        })}
        icon={<BookOpenText className="size-5" />}
        action={
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <TypeBadge type={report.account.type} s={s} />
            <Badge tone="neutral" className="num">
              {fill(s.reports.shared.period, {
                from: formatBusinessDate(report.from, lang),
                to: formatBusinessDate(report.to, lang),
              })}
            </Badge>
            {partyName.trim() ? (
              <Badge tone="accent">
                {fill(s.reports.ledger.partyFilter, { name: partyName.trim() })}
              </Badge>
            ) : null}
          </div>
        }
      />

      <div className="grid gap-3 px-4 py-4 sm:grid-cols-2 lg:grid-cols-4 sm:px-5">
        <MetricTile
          label={s.reports.ledger.openingBalance}
          value={formatUsd(report.openingBalanceUsdCents, lang)}
          tone="ink"
        />
        <MetricTile
          label={s.reports.ledger.thDebit}
          value={formatUsd(report.totals.debitUsdCents, lang)}
          tone="brand"
        />
        <MetricTile
          label={s.reports.ledger.thCredit}
          value={formatUsd(report.totals.creditUsdCents, lang)}
          tone="accent"
        />
        <MetricTile
          label={s.reports.ledger.closingBalance}
          value={formatUsd(report.totals.closingBalanceUsdCents, lang)}
          tone="success"
        />
      </div>

      {report.rows.length === 0 ? (
        <EmptyState
          compact
          icon={<BookOpenText className="size-5" />}
          title={s.reports.ledger.emptyTitle}
          description={s.reports.ledger.emptyDescription}
        />
      ) : (
        <div className="thin-scroll overflow-x-auto border-t border-line">
          <table className="w-full min-w-[900px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                  {s.reports.ledger.thDate}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                  {s.reports.ledger.thEntryNo}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                  {s.reports.ledger.thDescription}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.ledger.thDebit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.reports.ledger.thCredit}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                  {s.reports.ledger.thRunning}
                </th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row, index) => {
                const subParts: string[] = []
                if (row.memo) {
                  subParts.push(fill(s.reports.ledger.memoPrefix, { memo: row.memo }))
                }
                if (row.partyName) {
                  subParts.push(fill(s.reports.ledger.partyPrefix, { name: row.partyName }))
                }
                if (row.sourceRef) {
                  subParts.push(fill(s.reports.ledger.sourceRefPrefix, { ref: row.sourceRef }))
                }
                return (
                  <tr
                    key={`${row.entryId}-${index}`}
                    className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                  >
                    <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                      {formatBusinessDate(row.entryDate, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-2.5 text-[12px] font-medium text-brand">
                      {row.entryNo}
                    </td>
                    <td className="px-3 py-2.5">
                      <p className="text-[12.5px] text-ink">{row.description}</p>
                      {subParts.length > 0 ? (
                        <p className="mt-0.5 text-[11px] leading-4 text-muted">
                          {subParts.join(' · ')}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5 text-end text-[12.5px]">
                      <MoneyCell cents={row.debitUsdCents} lang={lang} />
                    </td>
                    <td className="px-3 py-2.5 text-end text-[12.5px]">
                      <MoneyCell cents={row.creditUsdCents} lang={lang} />
                    </td>
                    <td className="px-4 py-2.5 text-end text-[12.5px]">
                      <MoneyCell cents={row.runningBalanceUsdCents} lang={lang} bold />
                    </td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-2/60">
                <td colSpan={3} className="px-4 py-2.5 text-[12px] font-semibold text-ink">
                  {s.reports.ledger.totals}
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={report.totals.debitUsdCents} lang={lang} bold />
                </td>
                <td className="px-3 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={report.totals.creditUsdCents} lang={lang} bold />
                </td>
                <td className="px-4 py-2.5 text-end text-[12.5px]">
                  <MoneyCell cents={report.totals.closingBalanceUsdCents} lang={lang} bold />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </Card>
  )
}

/* -------------------------------------------------------------------------- */
/*  Reports tab                                                                */
/* -------------------------------------------------------------------------- */

export function ReportsTab() {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const accountsState = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: 'all' }),
    [],
  )
  const accounts = useMemo(() => accountsState.data ?? [], [accountsState.data])

  const [subtab, setSubtab] = useState<Subtab>('trial-balance')
  const partyOptionsState = useAsyncData<{
    customers: Array<{ id: number; name: string }>
    suppliers: Array<{ id: number; name: string }>
  }>(
    async () => {
      if (subtab !== 'statement') return { customers: [], suppliers: [] }
      const [customers, suppliers] = await Promise.all([
        customersApi.list(),
        suppliersApi.list(),
      ])
      return { customers, suppliers }
    },
    [subtab],
  )
  const [filters, setFilters] = useState<Filters>(defaultFilters)
  const [applied, setApplied] = useState<Filters>(defaultFilters)
  const [filterErrors, setFilterErrors] = useState<Record<string, string | undefined>>({})

  const { data, loading, error, reload } = useAsyncData<ReportResult>(
    async (): Promise<ReportResult> => {
      switch (subtab) {
        case 'trial-balance':
          return {
            kind: 'trial',
            report: await accountingApi.reports.trialBalance({
              from: applied.from || undefined,
              to: applied.to || undefined,
            }),
          }
        case 'income-statement':
          return {
            kind: 'income',
            report: await accountingApi.reports.incomeStatement({
              from: applied.from || undefined,
              to: applied.to || undefined,
            }),
          }
        case 'balance-sheet':
          return {
            kind: 'balance',
            report: await accountingApi.reports.balanceSheet(applied.asOf || undefined),
          }
        case 'cash-flow':
          return {
            kind: 'cash',
            report: await accountingApi.reports.cashFlow({
              from: applied.from || undefined,
              to: applied.to || undefined,
            }),
          }
        case 'ledger': {
          const accountNum = Number(applied.ledgerAccountId)
          if (
            applied.ledgerAccountId === '' ||
            !Number.isSafeInteger(accountNum) ||
            accountNum < 1
          ) {
            return { kind: 'idle' }
          }
          return {
            kind: 'ledger',
            report: await accountingApi.reports.ledger({
              accountId: accountNum,
              from: applied.from || undefined,
              to: applied.to || undefined,
              partyName: applied.ledgerParty.trim() || undefined,
            }),
          }
        }
        case 'statement':
          return { kind: 'idle' }
      }
    },
    [subtab, applied],
  )

  const statementPartyType = filters.statementPartyType
  const statementPartyOptions = useMemo(() => {
    const rows =
      statementPartyType === 'customer'
        ? partyOptionsState.data?.customers ?? []
        : partyOptionsState.data?.suppliers ?? []
    return rows.map((row) => ({ id: row.id, name: row.name }))
  }, [statementPartyType, partyOptionsState.data])
  const partyOptionsLoading =
    subtab === 'statement' && partyOptionsState.loading

  const rangeInvalid =
    subtab !== 'balance-sheet' &&
    filters.from !== '' &&
    filters.to !== '' &&
    filters.from > filters.to

  function setFilter<K extends keyof Filters>(key: K, value: Filters[K]) {
    setFilters((prev) => ({ ...prev, [key]: value }))
    setFilterErrors((prev) => {
      const nextErrors = { ...prev }
      delete nextErrors[key]
      delete nextErrors.range
      delete nextErrors.party
      return nextErrors
    })
  }

  function handleStatementPartyTypeChange(nextType: 'customer' | 'supplier') {
    setFilters((prev) => ({
      ...prev,
      statementPartyType: nextType,
      statementPartyId: '',
    }))
    setFilterErrors((prev) => {
      const nextErrors = { ...prev }
      delete nextErrors.party
      delete nextErrors.range
      return nextErrors
    })
  }

  function handleApply(e?: FormEvent<HTMLFormElement>) {
    e?.preventDefault()
    const next: Record<string, string> = {}
    if (subtab === 'balance-sheet') {
      if (!filters.asOf.trim() || !isIsoDate(filters.asOf)) {
        next.asOf = s.reports.filters.validationDate
      }
    } else {
      if (!filters.from.trim() || !isIsoDate(filters.from)) {
        next.from = s.reports.filters.validationDate
      }
      if (!filters.to.trim() || !isIsoDate(filters.to)) {
        next.to = s.reports.filters.validationDate
      }
      if (!next.from && !next.to && filters.from > filters.to) {
        next.range = s.reports.filters.validationFromTo
        next.to = s.reports.filters.validationFromTo
      }
      if (subtab === 'ledger') {
        const accountNum = Number(filters.ledgerAccountId)
        if (
          filters.ledgerAccountId === '' ||
          !Number.isSafeInteger(accountNum) ||
          accountNum < 1
        ) {
          next.ledgerAccountId = s.reports.filters.validationAccount
        }
      }
      if (subtab === 'statement') {
        const partyNum = Number(filters.statementPartyId)
        if (
          filters.statementPartyId === '' ||
          !Number.isSafeInteger(partyNum) ||
          partyNum < 1
        ) {
          next.party = s.reports.filters.validationParty
        }
      }
    }
    if (Object.keys(next).length > 0) {
      setFilterErrors(next)
      return
    }
    setFilterErrors({})
    setApplied({ ...filters, ledgerParty: filters.ledgerParty.trim() })
  }

  function handleSubtab(next: Subtab) {
    if (next === subtab) return
    setSubtab(next)
    setFilterErrors({})
    // Keep the filter controls in sync with the period actually loaded.
    setFilters(applied)
  }

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function handlePrint() {
    if (!data || data.kind === 'idle') return
    const ctx: PrintReportContext = {
      shopName,
      lang,
      s,
      from: applied.from,
      to: applied.to,
      asOf: applied.asOf || applied.to,
      partyName: applied.ledgerParty,
    }
    let html = ''
    let title = ''
    switch (data.kind) {
      case 'trial':
        title = s.print.trialTitle
        html = buildTrialBalancePrintHtml(data.report, {
          ...ctx,
          from: data.report.from || applied.from,
          to: data.report.to || applied.to,
        })
        break
      case 'income':
        title = s.print.incomeTitle
        html = buildIncomeStatementPrintHtml(data.report, {
          ...ctx,
          from: data.report.from || applied.from,
          to: data.report.to || applied.to,
        })
        break
      case 'balance':
        title = s.print.balanceTitle
        html = buildBalanceSheetPrintHtml(data.report, {
          ...ctx,
          asOf: data.report.asOf || applied.asOf || applied.to,
        })
        break
      case 'cash':
        title = s.print.cashTitle
        html = buildCashFlowPrintHtml(data.report, {
          ...ctx,
          from: data.report.from || applied.from,
          to: data.report.to || applied.to,
        })
        break
      case 'ledger':
        title = s.print.ledgerTitle
        html = buildLedgerPrintHtml(data.report, {
          ...ctx,
          from: data.report.from || applied.from,
          to: data.report.to || applied.to,
        })
        break
    }
    if (!html) return
    printDocumentHtml(html, { title: `${title} — ${shopName}` })
  }

  const printDisabled = loading || !data || data.kind === 'idle'
  const showInitialSkeleton = loading && data === null
  const switchingReport =
    loading && data !== null && data.kind !== EXPECTED_KIND[subtab]
  const fatalError = error !== null && data === null

  const subtabLabel: Record<Subtab, string> = {
    'trial-balance': s.reports.subtabs.trialBalance,
    'income-statement': s.reports.subtabs.incomeStatement,
    'balance-sheet': s.reports.subtabs.balanceSheet,
    'cash-flow': s.reports.subtabs.cashFlow,
    ledger: s.reports.subtabs.ledger,
    statement: s.reports.subtabs.statement,
  }

  return (
    <div className="space-y-4">
      <Card className="p-3 sm:p-4">
        <div
          role="tablist"
          aria-label={s.reports.subtabsAria}
          className="thin-scroll flex gap-1 overflow-x-auto rounded-xl border border-line bg-surface-2/50 p-1"
        >
          {SUBTABS.map(({ key, icon: Icon }) => {
            const active = subtab === key
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleSubtab(key)}
                className={
                  'inline-flex h-9 shrink-0 items-center gap-2 rounded-lg px-3 text-[12.5px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
                  (active
                    ? 'bg-surface text-ink shadow-sm'
                    : 'text-muted hover:text-ink')
                }
              >
                <Icon className="size-4" />
                <span>{subtabLabel[key]}</span>
              </button>
            )
          })}
        </div>

        <form onSubmit={handleApply} noValidate className="mt-3 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
            {subtab === 'balance-sheet' ? (
              <Field
                label={s.reports.filters.asOf}
                error={filterErrors.asOf}
                htmlFor="report-as-of"
                className="lg:col-span-4"
              >
                <Input
                  id="report-as-of"
                  type="date"
                  value={filters.asOf}
                  max={todayIso()}
                  onChange={(e) => setFilter('asOf', e.target.value)}
                  invalid={!!filterErrors.asOf}
                  dir="ltr"
                  className="num text-start"
                />
              </Field>
            ) : (
              <>
                <Field
                  label={s.reports.filters.from}
                  error={filterErrors.from}
                  htmlFor="report-from"
                  className="lg:col-span-2"
                >
                  <Input
                    id="report-from"
                    type="date"
                    value={filters.from}
                    onChange={(e) => setFilter('from', e.target.value)}
                    invalid={!!(filterErrors.from || filterErrors.range || rangeInvalid)}
                    dir="ltr"
                    className="num text-start"
                  />
                </Field>
                <Field
                  label={s.reports.filters.to}
                  error={filterErrors.to}
                  htmlFor="report-to"
                  className="lg:col-span-2"
                >
                  <Input
                    id="report-to"
                    type="date"
                    value={filters.to}
                    onChange={(e) => setFilter('to', e.target.value)}
                    invalid={!!(filterErrors.to || filterErrors.range || rangeInvalid)}
                    dir="ltr"
                    className="num text-start"
                  />
                </Field>
              </>
            )}

            {subtab === 'statement' ? (
              <>
                <Field
                  label={s.reports.filters.partyType}
                  htmlFor="report-party-type"
                  className="lg:col-span-2"
                >
                  <Select
                    id="report-party-type"
                    value={filters.statementPartyType}
                    onChange={(e) =>
                      handleStatementPartyTypeChange(
                        e.target.value as 'customer' | 'supplier',
                      )
                    }
                  >
                    <option value="customer">{s.statement.customerLabel}</option>
                    <option value="supplier">{s.statement.supplierLabel}</option>
                  </Select>
                </Field>
                <Field
                  label={s.reports.filters.party}
                  required
                  error={filterErrors.party}
                  hint={
                    partyOptionsState.error !== null
                      ? undefined
                      : partyOptionsLoading
                        ? s.reports.filters.partyLoading
                        : !partyOptionsState.loading &&
                            partyOptionsState.data !== null &&
                            statementPartyOptions.length === 0
                          ? statementPartyType === 'customer'
                            ? s.reports.filters.partyEmptyCustomers
                            : s.reports.filters.partyEmptySuppliers
                          : undefined
                  }
                  htmlFor="report-statement-party"
                  className="lg:col-span-4"
                >
                  <Select
                    id="report-statement-party"
                    value={filters.statementPartyId}
                    onChange={(e) => setFilter('statementPartyId', e.target.value)}
                    invalid={!!filterErrors.party}
                    disabled={partyOptionsLoading || statementPartyOptions.length === 0}
                  >
                    <option value="">
                      {partyOptionsLoading
                        ? s.reports.filters.partyLoading
                        : s.reports.filters.partyPlaceholder}
                    </option>
                    {statementPartyOptions.map((party) => (
                      <option key={party.id} value={String(party.id)}>
                        {party.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </>
            ) : null}

            {subtab === 'ledger' ? (
              <>
                <Field
                  label={s.reports.filters.account}
                  required
                  error={filterErrors.ledgerAccountId}
                  htmlFor="report-ledger-account"
                  className="lg:col-span-4"
                >
                  <Select
                    id="report-ledger-account"
                    value={filters.ledgerAccountId}
                    onChange={(e) => setFilter('ledgerAccountId', e.target.value)}
                    invalid={!!filterErrors.ledgerAccountId}
                  >
                    <option value="">{s.reports.filters.accountPlaceholder}</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={String(a.id)}>
                        {a.code} — {localizedPair(a, lang)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label={s.reports.filters.partyName}
                  htmlFor="report-ledger-party"
                  className="lg:col-span-4"
                >
                  <Input
                    id="report-ledger-party"
                    value={filters.ledgerParty}
                    onChange={(e) => setFilter('ledgerParty', e.target.value)}
                    placeholder={s.reports.filters.partyNamePlaceholder}
                    maxLength={160}
                    autoComplete="off"
                  />
                </Field>
              </>
            ) : null}
          </div>

          {subtab === 'statement' && partyOptionsState.error !== null ? (
            <InlineAlert
              tone="warning"
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void partyOptionsState.reload()}
                  className="h-8"
                >
                  {s.common.retry}
                </Button>
              }
            >
              {s.reports.filters.partyLoadError}
            </InlineAlert>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={s.reports.filters.refresh}
              title={s.reports.filters.refresh}
              onClick={() => void reload()}
            >
              <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
            </Button>
            {subtab === 'statement' ? null : (
              <Button
                variant="secondary"
                icon={<Printer className="size-4" />}
                onClick={handlePrint}
                disabled={printDisabled}
                aria-label={s.reports.filters.printAria}
                title={s.reports.filters.printAria}
              >
                {s.reports.filters.print}
              </Button>
            )}
            <Button type="submit" icon={<Check className="size-4" />} loading={loading}>
              {s.reports.filters.apply}
            </Button>
          </div>
        </form>
      </Card>

      {error !== null && data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      {showInitialSkeleton || switchingReport ? (
        <Card className="space-y-4 p-4 sm:p-5">
          <Skeleton className="h-6 w-48" />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-20 rounded-2xl" />
            ))}
          </div>
          <Skeleton className="h-64 rounded-2xl" />
        </Card>
      ) : fatalError ? (
        <LoadErrorCard
          title={s.reports.shared.loadErrorTitle}
          description={accountingErrorText(error, s, s.reports.shared.loadErrorDescription)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : subtab === 'statement' ? (
        applied.statementPartyId === '' ||
        !Number.isSafeInteger(Number(applied.statementPartyId)) ||
        Number(applied.statementPartyId) < 1 ? (
          <Card>
            <EmptyState
              icon={<FileText className="size-6" />}
              title={s.statement.idleTitle}
              description={s.statement.idleDescription}
            />
          </Card>
        ) : (
          <PartyStatementView
            key={`${applied.statementPartyType}-${applied.statementPartyId}-${applied.from}-${applied.to}`}
            partyType={applied.statementPartyType}
            partyId={Number(applied.statementPartyId)}
            from={applied.from}
            to={applied.to}
          />
        )
      ) : data === null ? null : data.kind === 'idle' ? (
        <Card>
          <EmptyState
            icon={<BookOpenText className="size-6" />}
            title={s.reports.filters.ledgerIdleTitle}
            description={s.reports.filters.ledgerIdleDescription}
          />
        </Card>
      ) : data.kind === 'trial' ? (
        <TrialBalanceView report={data.report} lang={lang} s={s} />
      ) : data.kind === 'income' ? (
        <IncomeStatementView report={data.report} lang={lang} s={s} />
      ) : data.kind === 'balance' ? (
        <BalanceSheetView report={data.report} lang={lang} s={s} />
      ) : data.kind === 'cash' ? (
        <CashFlowView report={data.report} lang={lang} s={s} />
      ) : (
        <LedgerView
          report={data.report}
          lang={lang}
          s={s}
          partyName={applied.ledgerParty}
        />
      )}
    </div>
  )
}

export default ReportsTab

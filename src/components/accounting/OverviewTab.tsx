import {
  Banknote,
  CircleDollarSign,
  FileText,
  HandCoins,
  Landmark,
  Package,
  PiggyBank,
  ReceiptText,
  RefreshCw,
  Scale,
  ScrollText,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { accountingApi, type AccountingSummaryDto } from '../../lib/api'
import { formatBusinessDate } from '../../lib/format'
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
  Skeleton,
  StatCard,
} from '../kit'
import {
  accountingErrorText,
  formatUsd,
  LoadErrorCard,
  RefreshErrorBanner,
  sourceTypeLabel,
  useAsyncData,
} from './shared'

function OverviewSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-44 w-full rounded-card" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-[108px] rounded-card" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} className="h-[108px] rounded-card" />
        ))}
      </div>
      <div className="grid gap-4 xl:grid-cols-5">
        <Skeleton className="h-80 rounded-card xl:col-span-3" />
        <Skeleton className="h-80 rounded-card xl:col-span-2" />
      </div>
    </div>
  )
}

function MiniStat({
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
  const toneClass =
    tone === 'success'
      ? 'text-success'
      : tone === 'danger'
        ? 'text-danger'
        : tone === 'brand'
          ? 'text-brand'
          : 'text-ink'
  return (
    <div className="rounded-card border border-line bg-surface-2/40 px-4 py-3">
      <p className="text-xs font-medium text-muted">{label}</p>
      <p className={`num mt-1 font-display text-base font-semibold ${toneClass}`}>
        {value}
      </p>
      {hint ? <p className="mt-1 text-xs text-muted">{hint}</p> : null}
    </div>
  )
}

export function OverviewTab({
  canManage,
  onOpenJournal,
}: {
  canManage: boolean
  onOpenJournal: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const bumpData = useAppStore((state) => state.bumpData)

  const { data, loading, error, reload } = useAsyncData<AccountingSummaryDto>(
    () => accountingApi.summary(),
    [],
  )
  const [syncing, setSyncing] = useState(false)

  async function handleSync() {
    if (syncing) return
    setSyncing(true)
    try {
      const result = await accountingApi.sync()
      if (result.posted > 0) {
        toast.success(
          fill(s.overview.syncDone, { posted: result.posted, skipped: result.skipped }),
        )
      } else {
        toast.success(fill(s.overview.syncDoneNone, { skipped: result.skipped }))
      }
      await reload()
      bumpData()
    } catch (err) {
      toast.error(accountingErrorText(err, s, s.overview.syncFailed))
    } finally {
      setSyncing(false)
    }
  }

  if (loading && data === null) return <OverviewSkeleton />

  if (data === null) {
    return (
      <LoadErrorCard
        title={s.overview.loadErrorTitle}
        description={accountingErrorText(error, s, s.overview.loadErrorDescription)}
        retryLabel={s.common.retry}
        onRetry={() => void reload()}
      />
    )
  }

  const summary = data
  const trial = summary.trialBalance
  const balanceOk = summary.balanceCheckUsdCents === 0
  const monthNet = summary.month.netIncomeUsdCents

  return (
    <div className="space-y-4">
      {error !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      {/* Hero: trial balance status + sync */}
      <section className="hero-pattern relative overflow-hidden rounded-card p-4 text-sidebar-ink sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-medium text-sidebar-muted">
              {s.overview.heroTitle} · {fill(s.overview.asOf, { date: formatBusinessDate(summary.asOf, lang) })}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Badge
                tone={trial.balanced ? 'success' : 'danger'}
                dot
                className="border border-sidebar-ink/15"
              >
                {trial.balanced ? s.overview.heroBalanced : s.overview.heroUnbalanced}
              </Badge>
              {!canManage ? (
                <Badge className="border border-sidebar-ink/15 bg-sidebar-ink/10 text-sidebar-ink">
                  {s.overview.readOnlyBadge}
                </Badge>
              ) : null}
            </div>
            <p className="mt-2 text-xs text-sidebar-muted">
              {trial.balanced ? s.overview.heroBalancedHint : s.overview.heroUnbalancedHint}
            </p>
          </div>

          <div className="flex flex-col items-start gap-2 sm:items-end">
            {canManage ? (
              <Button
                variant="secondary"
                onClick={() => void handleSync()}
                loading={syncing}
                icon={syncing ? undefined : <RefreshCw className="size-4" />}
              >
                {syncing ? s.overview.syncing : s.overview.sync}
              </Button>
            ) : (
              <p className="max-w-[280px] rounded-control border border-sidebar-ink/15 bg-sidebar-ink/10 px-3 py-2 text-xs text-sidebar-muted">
                {s.overview.syncHintReadOnly}
              </p>
            )}
          </div>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-card border border-sidebar-ink/15 bg-sidebar-ink/10 px-4 py-3">
            <p className="text-xs text-sidebar-muted">{s.overview.trialDebit}</p>
            <p className="num mt-1 font-display text-2xl font-semibold text-sidebar-ink">
              {formatUsd(trial.totalDebitUsdCents, lang)}
            </p>
          </div>
          <div className="rounded-card border border-sidebar-ink/15 bg-sidebar-ink/10 px-4 py-3">
            <p className="text-xs text-sidebar-muted">{s.overview.trialCredit}</p>
            <p className="num mt-1 font-display text-2xl font-semibold text-sidebar-ink">
              {formatUsd(trial.totalCreditUsdCents, lang)}
            </p>
          </div>
          <div className="rounded-card border border-sidebar-ink/15 bg-sidebar-ink/10 px-4 py-3">
            <p className="text-xs text-sidebar-muted">{s.overview.balanceCheck}</p>
            <p className="num mt-1 font-display text-2xl font-semibold text-sidebar-ink">
              {balanceOk
                ? s.overview.balanceCheckOk
                : fill(s.overview.balanceCheckDiff, {
                    amount: formatUsd(summary.balanceCheckUsdCents, lang),
                  })}
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-sidebar-muted">
          <span>
            {s.overview.entriesCount}:{' '}
            <b className="num text-sidebar-ink">{summary.entriesCount}</b>
          </span>
          <span>
            {s.overview.accountsCount}:{' '}
            <b className="num text-sidebar-ink">
              {fill(s.overview.accountsCountHint, {
                active: summary.activeAccountsCount,
                total: summary.accountsCount,
              })}
            </b>
          </span>
        </div>
      </section>

      {/* Financial position */}
      <section>
        <div className="mb-3 flex items-center gap-3">
          <h2 className="font-display text-sm font-semibold text-ink">
            {s.overview.sectionPosition}
          </h2>
          <span className="h-px flex-1 bg-line" aria-hidden="true" />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            label={s.overview.cashAndBank}
            value={formatUsd(summary.cashAndBankUsdCents, lang)}
            icon={<Banknote className="size-4" />}
            tone="brand"
          />
          <StatCard
            label={s.overview.receivables}
            value={formatUsd(summary.receivablesUsdCents, lang)}
            icon={<HandCoins className="size-4" />}
            tone="info"
          />
          <StatCard
            label={s.overview.payables}
            value={formatUsd(summary.payablesUsdCents, lang)}
            icon={<ReceiptText className="size-4" />}
            tone="warning"
          />
          <StatCard
            label={s.overview.inventory}
            value={formatUsd(summary.inventoryUsdCents, lang)}
            icon={<Package className="size-4" />}
            tone="accent"
          />
        </div>
      </section>

      {/* Assets / liabilities / equity + all-time performance */}
      <section>
        <div className="mb-3 flex items-center gap-3">
          <h2 className="font-display text-sm font-semibold text-ink">
            {s.overview.sectionPerformance}
          </h2>
          <span className="h-px flex-1 bg-line" aria-hidden="true" />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <StatCard
            label={s.overview.totalAssets}
            value={formatUsd(summary.assetsUsdCents, lang)}
            icon={<Landmark className="size-4" />}
            tone="brand"
          />
          <StatCard
            label={s.overview.totalLiabilities}
            value={formatUsd(summary.liabilitiesUsdCents, lang)}
            icon={<Scale className="size-4" />}
            tone="warning"
          />
          <StatCard
            label={s.overview.totalEquity}
            value={formatUsd(summary.totalEquityUsdCents, lang)}
            icon={<PiggyBank className="size-4" />}
            tone="accent"
          />
          <StatCard
            label={s.overview.revenue}
            value={formatUsd(summary.revenueUsdCents, lang)}
            icon={<TrendingUp className="size-4" />}
            tone="success"
          />
          <StatCard
            label={s.overview.expenses}
            value={formatUsd(summary.expensesUsdCents, lang)}
            icon={<TrendingDown className="size-4" />}
            tone="danger"
          />
          <StatCard
            label={s.overview.netIncome}
            value={formatUsd(summary.netIncomeUsdCents, lang)}
            icon={<CircleDollarSign className="size-4" />}
            tone={summary.netIncomeUsdCents < 0 ? 'danger' : 'success'}
          />
        </div>
      </section>

      {/* Current month P&L */}
      <Card className="p-4 sm:p-4">
        <CardHeader
          title={s.overview.sectionMonth}
          subtitle={fill(s.overview.monthRange, {
            from: formatBusinessDate(summary.month.from, lang),
            to: formatBusinessDate(summary.month.to, lang),
          })}
          icon={<Scale className="size-4" />}
          action={
            <Badge tone={monthNet < 0 ? 'danger' : 'success'} dot>
              {monthNet < 0 ? s.overview.monthLoss : s.overview.monthProfit}
            </Badge>
          }
        />
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <MiniStat
            label={s.overview.monthRevenue}
            value={formatUsd(summary.month.revenueUsdCents, lang)}
            tone="brand"
          />
          <MiniStat
            label={s.overview.monthExpenses}
            value={formatUsd(summary.month.expensesUsdCents, lang)}
            tone="danger"
          />
          <MiniStat
            label={s.overview.monthNetIncome}
            value={formatUsd(monthNet, lang)}
            tone={monthNet < 0 ? 'danger' : 'success'}
          />
        </div>
      </Card>

      {/* System balances + recent entries */}
      <div className="grid gap-4 xl:grid-cols-5">
        <Card className="overflow-hidden xl:col-span-3">
          <div className="border-b border-line px-4 py-4 sm:px-4">
            <CardHeader
              title={s.overview.sectionSystem}
              subtitle={fill(s.overview.accountsCountHint, {
                active: summary.activeAccountsCount,
                total: summary.accountsCount,
              })}
              icon={<Landmark className="size-4" />}
              action={
                <Badge tone="neutral" className="num">
                  {summary.systemBalances.length}
                </Badge>
              }
            />
          </div>
          {summary.systemBalances.length === 0 ? (
            <EmptyState compact icon={<Landmark className="size-4" />} title={s.overview.systemEmpty} />
          ) : (
            <div className="thin-scroll max-h-[420px] overflow-auto">
              <table className="w-full min-w-[420px] text-start text-sm">
                <thead className="sticky top-0 z-10">
                  <tr className="bg-surface-2/90 text-xs text-muted">
                    <th scope="col" className="whitespace-nowrap px-4 py-3 text-start font-medium">
                      {s.overview.systemCode}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-3 text-start font-medium">
                      {s.overview.systemAccount}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-4 py-3 text-end font-medium">
                      {s.overview.systemBalance}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {summary.systemBalances.map((acc) => (
                    <tr
                      key={acc.accountId}
                      className="border-t border-line/70 transition-colors hover:bg-surface-2/50"
                    >
                      <td className="num whitespace-nowrap px-4 py-3 text-xs text-muted">
                        {acc.code}
                      </td>
                      <td className="px-3 py-3 text-xs text-ink">
                        {lang === 'ar' ? acc.nameAr || acc.nameEn : acc.nameEn || acc.nameAr}
                      </td>
                      <td
                        className={
                          'num whitespace-nowrap px-4 py-3 text-end text-xs font-medium ' +
                          (acc.balanceUsdCents === 0 ? 'text-muted' : 'text-ink')
                        }
                      >
                        {formatUsd(acc.balanceUsdCents, lang)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card className="overflow-hidden xl:col-span-2">
          <div className="border-b border-line px-4 py-4 sm:px-4">
            <CardHeader
              title={s.overview.sectionRecent}
              icon={<ScrollText className="size-4" />}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onOpenJournal}
                  className="text-brand"
                >
                  {s.overview.viewAllJournal}
                </Button>
              }
            />
          </div>
          {summary.recentEntries.length === 0 ? (
            <EmptyState
              compact
              icon={<FileText className="size-4" />}
              title={s.overview.recentEmpty}
              description={s.overview.recentEmptyHint}
            />
          ) : (
            <ul className="divide-y divide-line/70">
              {summary.recentEntries.map((entry) => (
                <li key={entry.id} className="px-4 py-3 sm:px-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="num text-xs font-semibold text-brand">
                          {entry.entryNo}
                        </span>
                        <Badge tone={entry.sourceType === null ? 'brand' : 'neutral'}>
                          {sourceTypeLabel(entry.sourceType, s)}
                        </Badge>
                        {entry.voided ? (
                          <Badge tone="danger">{s.overview.recentVoided}</Badge>
                        ) : null}
                      </div>
                      <p
                        className="mt-1 truncate text-xs text-ink"
                        title={entry.description}
                      >
                        {entry.description}
                      </p>
                      <p className="mt-1 text-xs text-muted">
                        {formatBusinessDate(entry.entryDate, lang)}
                      </p>
                    </div>
                    <p className="num shrink-0 whitespace-nowrap text-xs font-semibold text-ink">
                      {formatUsd(entry.totalDebitUsdCents, lang)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  )
}

export default OverviewTab

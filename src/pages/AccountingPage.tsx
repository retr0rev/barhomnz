/**
 * Accounting suite page (Barhomnz 4.1).
 *
 * Internal tabs over one route (`#/accounting`): overview, chart of accounts,
 * journal, vouchers, opening entry, closing accounts, financial reports,
 * parties, cheques and fixed assets. The route itself requires
 * `accounting_view` (see `ROUTE_PERMISSIONS`); mutations inside the tabs are
 * gated by `accounting_manage`.
 */
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react'
import {
  BookOpenCheck,
  Building2,
  CalendarCheck,
  Clock,
  FileBarChart,
  Landmark,
  Layers,
  LayoutDashboard,
  ListTree,
  Lock,
  NotebookPen,
  Percent,
  ReceiptText,
  ScrollText,
  Target,
  TrendingUp,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import accountingStrings from '../i18n/v2/accounting'
import { cn } from '../lib/cn'
import { formatDateFromISO } from '../lib/format'
import { periodLockApi, type PeriodLockDto } from '../lib/periodLockApi'
import { hasPermission } from '../lib/permissions'
import { useAppStore } from '../store/useAppStore'
import { PageHeader } from '../components/kit'
import { OverviewTab } from '../components/accounting/OverviewTab'
import { AccountsTab } from '../components/accounting/AccountsTab'
import { JournalTab } from '../components/accounting/JournalTab'
import { ReportsTab } from '../components/accounting/ReportsTab'
import { PartiesTab } from '../components/accounting/PartiesTab'
import { ChequesTab } from '../components/accounting/ChequesTab'
import { AssetsTab } from '../components/accounting/AssetsTab'
import { VouchersTab } from '../components/accounting/VouchersTab'
import { OpeningTab } from '../components/accounting/OpeningTab'
import { ClosingTab } from '../components/accounting/ClosingTab'
import { AgingTab } from '../components/accounting/AgingTab'
import { CashForecastTab } from '../components/accounting/CashForecastTab'
import { TaxReportTab } from '../components/accounting/TaxReportTab'
import { BankReconciliationTab } from '../components/accounting/BankReconciliationTab'
import { CostCentersTab } from '../components/accounting/CostCentersTab'
import { BudgetsTab } from '../components/accounting/BudgetsTab'
import { PayrollTab } from '../components/accounting/PayrollTab'

const TAB_KEYS = [
  'overview',
  'accounts',
  'journal',
  'vouchers',
  'opening',
  'closing',
  'reports',
  'parties',
  'aging',
  'forecast',
  'tax',
  'bank',
  'costCenters',
  'budgets',
  'payroll',
  'cheques',
  'assets',
] as const
type TabKey = (typeof TAB_KEYS)[number]

const TABS: readonly { key: TabKey; icon: LucideIcon }[] = [
  { key: 'overview', icon: LayoutDashboard },
  { key: 'accounts', icon: ListTree },
  { key: 'journal', icon: NotebookPen },
  { key: 'vouchers', icon: ReceiptText },
  { key: 'opening', icon: BookOpenCheck },
  { key: 'closing', icon: CalendarCheck },
  { key: 'reports', icon: FileBarChart },
  { key: 'parties', icon: Users },
  { key: 'aging', icon: Clock },
  { key: 'forecast', icon: TrendingUp },
  { key: 'tax', icon: Percent },
  { key: 'bank', icon: Landmark },
  { key: 'costCenters', icon: Layers },
  { key: 'budgets', icon: Target },
  { key: 'payroll', icon: Wallet },
  { key: 'cheques', icon: ScrollText },
  { key: 'assets', icon: Building2 },
]

export default function AccountingPage() {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const sessionUser = useAppStore((state) => state.sessionUser)
  const canManage = hasPermission(sessionUser, 'accounting_manage')

  const [activeTab, setActiveTab] = useState<TabKey>('overview')
  const [journalQuickQuery, setJournalQuickQuery] = useState<string | undefined>(undefined)
  const [periodLock, setPeriodLock] = useState<PeriodLockDto | null>(null)

  useEffect(() => {
    let cancelled = false
    periodLockApi
      .get()
      .then((data) => {
        if (!cancelled) setPeriodLock(data)
      })
      .catch(() => {
        if (!cancelled) setPeriodLock(null)
      })
    return () => {
      cancelled = true
    }
  }, [activeTab])

  const handleViewPartyJournal = useCallback((partyName: string) => {
    setJournalQuickQuery(partyName)
    setActiveTab('journal')
  }, [])

  const handleQuickQueryConsumed = useCallback(() => {
    setJournalQuickQuery(undefined)
  }, [])

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
    const step = (event.key === 'ArrowRight' ? 1 : -1) * (rtl ? -1 : 1)
    const index = TAB_KEYS.indexOf(activeTab)
    if (index < 0) return
    const next = TAB_KEYS[(index + step + TAB_KEYS.length) % TAB_KEYS.length]
    setActiveTab(next)
    document.getElementById(`accounting-tab-${next}`)?.focus()
  }

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1400px]">
        <PageHeader title={s.title} description={s.subtitle} />

        {periodLock?.locked && periodLock.lockedThrough ? (
          <div
            role="alert"
            className="mb-4 flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning-soft px-4 py-3 text-[12.5px] leading-6 text-warning"
          >
            <Lock className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-semibold">{s.periodLock.title}</p>
              <p>
                {fill(s.periodLock.lockedThrough, {
                  date: formatDateFromISO(periodLock.lockedThrough, lang),
                })}
              </p>
              <p className="text-[12px] opacity-90">{s.periodLock.hint}</p>
            </div>
          </div>
        ) : null}

        <div
          role="tablist"
          aria-label={s.tabsAria}
          onKeyDown={handleTabKeyDown}
          className="mb-4 flex flex-wrap gap-1 rounded-2xl border border-line bg-surface p-1.5 shadow-soft"
        >
          {TABS.map(({ key, icon: Icon }) => {
            const active = activeTab === key
            return (
              <button
                key={key}
                id={`accounting-tab-${key}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`accounting-panel-${key}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveTab(key)}
                className={cn(
                  'inline-flex h-9 shrink-0 items-center gap-2 rounded-xl px-3 text-[12.5px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                  active
                    ? 'bg-brand-soft text-brand shadow-sm'
                    : 'text-muted hover:bg-surface-2 hover:text-ink',
                )}
              >
                <Icon className="size-4" />
                <span>{s.tabs[key]}</span>
              </button>
            )
          })}
        </div>

        <div
          key={activeTab}
          id={`accounting-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`accounting-tab-${activeTab}`}
          className="view-enter pb-6"
        >
          {activeTab === 'overview' ? (
            <OverviewTab
              canManage={canManage}
              onOpenJournal={() => setActiveTab('journal')}
            />
          ) : activeTab === 'accounts' ? (
            <AccountsTab canManage={canManage} />
          ) : activeTab === 'journal' ? (
            <JournalTab
              canManage={canManage}
              quickQuery={journalQuickQuery}
              onQuickQueryConsumed={handleQuickQueryConsumed}
            />
          ) : activeTab === 'vouchers' ? (
            <VouchersTab canManage={canManage} />
          ) : activeTab === 'opening' ? (
            <OpeningTab canManage={canManage} />
          ) : activeTab === 'closing' ? (
            <ClosingTab canManage={canManage} />
          ) : activeTab === 'reports' ? (
            <ReportsTab />
          ) : activeTab === 'parties' ? (
            <PartiesTab onViewJournal={handleViewPartyJournal} />
          ) : activeTab === 'aging' ? (
            <AgingTab canManage={canManage} />
          ) : activeTab === 'forecast' ? (
            <CashForecastTab canManage={canManage} />
          ) : activeTab === 'tax' ? (
            <TaxReportTab />
          ) : activeTab === 'bank' ? (
            <BankReconciliationTab canManage={canManage} />
          ) : activeTab === 'costCenters' ? (
            <CostCentersTab canManage={canManage} />
          ) : activeTab === 'budgets' ? (
            <BudgetsTab canManage={canManage} />
          ) : activeTab === 'payroll' ? (
            <PayrollTab canManage={canManage} />
          ) : activeTab === 'cheques' ? (
            <ChequesTab canManage={canManage} />
          ) : (
            <AssetsTab canManage={canManage} />
          )}
        </div>
      </div>
    </div>
  )
}

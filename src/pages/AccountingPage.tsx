/**
 * Accounting suite page (Barhomnz 4.1+).
 *
 * Reorganizes the 17 accounting modules into 5 logical groups (Daily Operations,
 * Parties & Credit, Reports & Tax, Finance & Assets, Period Control) and
 * lazy-loads each tab component on demand for a smaller initial bundle.
 * The route requires `accounting_view`; mutations are gated by `accounting_manage`.
 */
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  BookOpenCheck,
  Briefcase,
  Building2,
  CalendarCheck,
  Clock,
  FileBarChart,
  FolderKanban,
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
import { PageHeader, Skeleton } from '../components/kit'

const OverviewTab = lazy(() =>
  import('../components/accounting/OverviewTab').then((m) => ({ default: m.OverviewTab })),
)
const AccountsTab = lazy(() =>
  import('../components/accounting/AccountsTab').then((m) => ({ default: m.AccountsTab })),
)
const JournalTab = lazy(() =>
  import('../components/accounting/JournalTab').then((m) => ({ default: m.JournalTab })),
)
const ReportsTab = lazy(() =>
  import('../components/accounting/ReportsTab').then((m) => ({ default: m.ReportsTab })),
)
const PartiesTab = lazy(() =>
  import('../components/accounting/PartiesTab').then((m) => ({ default: m.PartiesTab })),
)
const ChequesTab = lazy(() =>
  import('../components/accounting/ChequesTab').then((m) => ({ default: m.ChequesTab })),
)
const AssetsTab = lazy(() =>
  import('../components/accounting/AssetsTab').then((m) => ({ default: m.AssetsTab })),
)
const VouchersTab = lazy(() =>
  import('../components/accounting/VouchersTab').then((m) => ({ default: m.VouchersTab })),
)
const OpeningTab = lazy(() =>
  import('../components/accounting/OpeningTab').then((m) => ({ default: m.OpeningTab })),
)
const ClosingTab = lazy(() =>
  import('../components/accounting/ClosingTab').then((m) => ({ default: m.ClosingTab })),
)
const AgingTab = lazy(() =>
  import('../components/accounting/AgingTab').then((m) => ({ default: m.AgingTab })),
)
const CashForecastTab = lazy(() =>
  import('../components/accounting/CashForecastTab').then((m) => ({ default: m.CashForecastTab })),
)
const TaxReportTab = lazy(() =>
  import('../components/accounting/TaxReportTab').then((m) => ({ default: m.TaxReportTab })),
)
const BankReconciliationTab = lazy(() =>
  import('../components/accounting/BankReconciliationTab').then((m) => ({
    default: m.BankReconciliationTab,
  })),
)
const CostCentersTab = lazy(() =>
  import('../components/accounting/CostCentersTab').then((m) => ({ default: m.CostCentersTab })),
)
const BudgetsTab = lazy(() =>
  import('../components/accounting/BudgetsTab').then((m) => ({ default: m.BudgetsTab })),
)
const PayrollTab = lazy(() =>
  import('../components/accounting/PayrollTab').then((m) => ({ default: m.PayrollTab })),
)

type TabKey =
  | 'overview'
  | 'accounts'
  | 'journal'
  | 'vouchers'
  | 'opening'
  | 'closing'
  | 'reports'
  | 'parties'
  | 'aging'
  | 'forecast'
  | 'tax'
  | 'bank'
  | 'costCenters'
  | 'budgets'
  | 'payroll'
  | 'cheques'
  | 'assets'

type GroupKey = 'operations' | 'parties' | 'reports' | 'finance' | 'period'

interface TabDef {
  key: TabKey
  icon: LucideIcon
}

interface GroupDef {
  key: GroupKey
  icon: LucideIcon
  label: { ar: string; en: string }
  tabs: readonly TabDef[]
}

const GROUPS: readonly GroupDef[] = [
  {
    key: 'operations',
    icon: LayoutDashboard,
    label: { ar: 'العمليات اليومية', en: 'Daily Operations' },
    tabs: [
      { key: 'overview', icon: LayoutDashboard },
      { key: 'journal', icon: NotebookPen },
      { key: 'vouchers', icon: ReceiptText },
      { key: 'accounts', icon: ListTree },
    ],
  },
  {
    key: 'parties',
    icon: Users,
    label: { ar: 'الأطراف والذمم', en: 'Parties & Credit' },
    tabs: [
      { key: 'parties', icon: Users },
      { key: 'aging', icon: Clock },
      { key: 'cheques', icon: ScrollText },
    ],
  },
  {
    key: 'reports',
    icon: FileBarChart,
    label: { ar: 'التقارير والضرائب', en: 'Reports & Tax' },
    tabs: [
      { key: 'reports', icon: FileBarChart },
      { key: 'tax', icon: Percent },
      { key: 'forecast', icon: TrendingUp },
    ],
  },
  {
    key: 'finance',
    icon: Briefcase,
    label: { ar: 'المالية والأصول', en: 'Finance & Assets' },
    tabs: [
      { key: 'bank', icon: Landmark },
      { key: 'budgets', icon: Target },
      { key: 'costCenters', icon: Layers },
      { key: 'payroll', icon: Wallet },
      { key: 'assets', icon: Building2 },
    ],
  },
  {
    key: 'period',
    icon: FolderKanban,
    label: { ar: 'إدارة الفترة', en: 'Period Control' },
    tabs: [
      { key: 'opening', icon: BookOpenCheck },
      { key: 'closing', icon: CalendarCheck },
    ],
  },
]

function groupForTab(tab: TabKey): GroupDef {
  return GROUPS.find((g) => g.tabs.some((t) => t.key === tab)) ?? GROUPS[0]
}

function TabSkeleton() {
  return (
    <div className="space-y-4 rounded-card border border-line bg-surface p-6">
      <div className="flex items-center justify-between gap-4">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-9 w-32" />
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
      </div>
      <Skeleton className="h-48 rounded-card" />
    </div>
  )
}

export default function AccountingPage() {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const sessionUser = useAppStore((state) => state.sessionUser)
  const canManage = hasPermission(sessionUser, 'accounting_manage')

  const [activeTab, setActiveTab] = useState<TabKey>('overview')
  const [lastTabByGroup, setLastTabByGroup] = useState<Partial<Record<GroupKey, TabKey>>>({})
  const [journalQuickQuery, setJournalQuickQuery] = useState<string | undefined>(undefined)
  const [periodLock, setPeriodLock] = useState<PeriodLockDto | null>(null)

  const activeGroup = useMemo(() => groupForTab(activeTab), [activeTab])

  const selectTab = useCallback((next: TabKey) => {
    const group = groupForTab(next)
    setActiveTab(next)
    setLastTabByGroup((prev) => ({ ...prev, [group.key]: next }))
  }, [])

  const selectGroup = useCallback(
    (group: GroupDef) => {
      const target = lastTabByGroup[group.key] ?? group.tabs[0].key
      selectTab(target)
    },
    [lastTabByGroup, selectTab],
  )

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

  const handleViewPartyJournal = useCallback(
    (partyName: string) => {
      setJournalQuickQuery(partyName)
      selectTab('journal')
    },
    [selectTab],
  )

  const handleQuickQueryConsumed = useCallback(() => {
    setJournalQuickQuery(undefined)
  }, [])

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
    const step = (event.key === 'ArrowRight' ? 1 : -1) * (rtl ? -1 : 1)
    const keys = activeGroup.tabs.map((t) => t.key)
    const index = keys.indexOf(activeTab)
    if (index < 0) return
    const next = keys[(index + step + keys.length) % keys.length]
    selectTab(next)
    document.getElementById(`accounting-tab-${next}`)?.focus()
  }

  return (
    <div className="thin-scroll h-full overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto w-full max-w-[1400px]">
        <PageHeader title={s.title} description={s.subtitle} />

        {periodLock?.locked && periodLock.lockedThrough ? (
          <div
            role="alert"
            className="mb-4 flex items-start gap-3 rounded-card border border-warning/30 bg-warning-soft px-4 py-3 text-xs text-warning"
          >
            <Lock className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-semibold">{s.periodLock.title}</p>
              <p>
                {fill(s.periodLock.lockedThrough, {
                  date: formatDateFromISO(periodLock.lockedThrough, lang),
                })}
              </p>
              <p className="text-xs opacity-90">{s.periodLock.hint}</p>
            </div>
          </div>
        ) : null}

        {/* Tier 1: 5 logical accounting groups + Tier 2: sub-tabs for the active group */}
        <div className="mb-4 overflow-hidden rounded-card border border-line bg-surface">
          <div
            role="navigation"
            aria-label={lang === 'ar' ? 'مجموعات المحاسبة' : 'Accounting groups'}
            className="flex flex-wrap items-center gap-1 border-b border-line bg-surface-2/50 p-2"
          >
            {GROUPS.map((group) => {
              const GroupIcon = group.icon
              const selected = activeGroup.key === group.key
              return (
                <button
                  key={group.key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => selectGroup(group)}
                  className={cn(
                    'inline-flex h-9 shrink-0 items-center gap-2 rounded-control px-3 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected
                      ? 'bg-surface text-brand shadow-xs ring-1 ring-line'
                      : 'text-muted hover:bg-surface/70 hover:text-ink',
                  )}
                >
                  <GroupIcon className="size-4" />
                  <span>{group.label[lang]}</span>
                  <span className="num rounded bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium text-muted">
                    {group.tabs.length}
                  </span>
                </button>
              )
            })}
          </div>

          <div
            role="tablist"
            aria-label={s.tabsAria}
            onKeyDown={handleTabKeyDown}
            className="flex flex-wrap gap-1 p-2"
          >
            {activeGroup.tabs.map(({ key, icon: Icon }) => {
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
                  onClick={() => selectTab(key)}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center gap-2 rounded-control px-3 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                    active
                      ? 'bg-brand-soft text-brand'
                      : 'text-muted hover:bg-surface-2 hover:text-ink',
                  )}
                >
                  <Icon className="size-4" />
                  <span>{s.tabs[key]}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div
          key={activeTab}
          id={`accounting-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`accounting-tab-${activeTab}`}
          className="view-enter pb-6"
        >
          <Suspense fallback={<TabSkeleton />}>
            {activeTab === 'overview' ? (
              <OverviewTab
                canManage={canManage}
                onOpenJournal={() => selectTab('journal')}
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
          </Suspense>
        </div>
      </div>
    </div>
  )
}

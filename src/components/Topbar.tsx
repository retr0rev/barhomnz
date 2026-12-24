import {
  Bell,
  ChevronDown,
  Globe,
  Lock,
  LogOut,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Store,
  Sun,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import { useAppStore } from '../store/useAppStore'
import {
  fetchCurrentShift,
  inventoryApi,
  type CurrentShiftResponse,
  type InventoryKpis,
} from '../lib/api'
import { useLoad } from '../lib/hooks'
import { formatMoney } from '../lib/format'
import { summarizeDrawerCash } from '../lib/drawer'
import { navigate, type Route } from '../lib/router'
import { canAccessRoute } from '../lib/permissions'
import { cn } from '../lib/cn'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

export interface TopbarProps {
  route: Route
  username?: string
  onSignOut: () => void
}

const FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg'
const ICON_BUTTON = `${FOCUS} flex size-10 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink`

export function Topbar({ route, username, onSignOut }: TopbarProps) {
  const { lang, toggleLang } = useI18n()
  const s = tr(shell, lang)
  const settings = useAppStore((state) => state.settings)
  const rates = useAppStore((state) => state.rates)
  const theme = useAppStore((state) => state.theme)
  const toggleTheme = useAppStore((state) => state.toggleTheme)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const collapsed = useAppStore((state) => state.sidebarCollapsed)
  const setCommandOpen = useAppStore((state) => state.setCommandOpen)
  const dataVersion = useAppStore((state) => state.dataVersion)
  const sessionUser = useAppStore((state) => state.sessionUser)
  const pinEnabled = useAppStore((state) => state.pinEnabled)
  const lock = useAppStore((state) => state.lock)

  const canViewShift = sessionUser ? canAccessRoute(sessionUser, 'shifts') : true
  const canViewInventory = sessionUser ? canAccessRoute(sessionUser, 'inventory') : true

  const { data } = useLoad<{
    shift: CurrentShiftResponse | null
    kpis: InventoryKpis | null
  }>(
    async () => {
      const [shift, kpis] = await Promise.all([
        canViewShift ? fetchCurrentShift().catch(() => null) : Promise.resolve(null),
        canViewInventory ? inventoryApi.kpis().catch(() => null) : Promise.resolve(null),
      ])
      return { shift, kpis }
    },
    [route, dataVersion, canViewShift, canViewInventory],
  )

  const shiftOpen = data?.shift?.open !== null && data?.shift?.open !== undefined
  const shiftSummary = data?.shift?.summary ?? null
  const drawer = summarizeDrawerCash(data?.shift ?? null, rates)
  const lowStockCount = data?.kpis?.lowStockCount ?? 0
  const storeName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'برهومنز'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'
  const shiftLabel = shiftOpen ? s.topbar.shiftOpen : s.topbar.shiftClosed
  const drawerApprox = shiftOpen && drawer.totalUsdCents !== null && drawer.sypCashMinor !== 0
  const drawerAmountText =
    shiftOpen && drawer.totalUsdCents !== null
      ? formatMoney(drawer.totalUsdCents, 'USD', lang)
      : null
  const shiftButtonTitle = shiftOpen
    ? [
        s.topbar.shiftTitle,
        shiftLabel,
        fill(s.topbar.shiftDrawerUsd, {
          amount: formatMoney(drawer.usdCashMinor, 'USD', lang),
        }),
        fill(s.topbar.shiftDrawerSyp, {
          amount: formatMoney(drawer.sypCashMinor, 'SYP', lang),
        }),
        drawer.totalUsdCents !== null
          ? fill(s.topbar.shiftDrawerTotal, {
              amount: formatMoney(drawer.totalUsdCents, 'USD', lang),
            })
          : s.topbar.shiftDrawerMissingRate,
      ].join('\n')
    : s.topbar.shiftTitle
  const lowStockAria = fill(s.topbar.lowStockAria, { count: lowStockCount })
  const pageTitle = s.nav.items[route].label

  const displayName = sessionUser?.username || username || s.sidebar.defaultUser
  const roleLabel = sessionUser ? s.roles[sessionUser.role] : s.sidebar.role
  const initial = displayName.trim().slice(0, 1).toUpperCase() || '؟'

  const handleLock = () => {
    if (pinEnabled) {
      lock()
      toast.success(s.sidebar.lockedToast)
    } else {
      toast.info(s.sidebar.pinRequiredToast)
      navigate('settings', { section: 'security' })
    }
  }

  return (
    <header className="flex h-16 shrink-0 items-center justify-between gap-4 border-b border-line bg-surface px-4 sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={toggleSidebar}
          aria-label={collapsed ? s.nav.expand : s.nav.collapse}
          title={collapsed ? s.nav.expand : s.nav.collapse}
          className={ICON_BUTTON}
        >
          {collapsed ? (
            <PanelRightOpen className="size-4" strokeWidth={1.75} />
          ) : (
            <PanelRightClose className="size-4" strokeWidth={1.75} />
          )}
        </button>
        <h1 className="hidden shrink-0 whitespace-nowrap font-display text-base font-semibold text-ink sm:block">
          {pageTitle}
        </h1>
        <div className="hidden h-8 items-center gap-2 rounded-control border border-line bg-surface px-3 2xl:flex">
          <Store className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
          <span className="max-w-[170px] truncate text-xs font-medium text-ink">
            {storeName}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          className={cn(
            'hidden h-10 w-64 items-center gap-2 rounded-control border border-line bg-surface px-3 text-start text-sm text-muted transition-colors duration-150 hover:border-line-strong hover:bg-surface-2 xl:flex',
            FOCUS,
          )}
        >
          <Search className="size-4 shrink-0" strokeWidth={1.75} />
          <span className="flex-1 truncate">{s.topbar.searchPlaceholder}</span>
          <kbd className="rounded-control border border-line bg-surface-2 px-2 text-xs text-muted">
            Ctrl K
          </kbd>
        </button>
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          aria-label={s.topbar.commandAria}
          title={s.topbar.commandAria}
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-control border border-line bg-surface text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink xl:hidden',
            FOCUS,
          )}
        >
          <Search className="size-4" strokeWidth={1.75} />
        </button>

        {canViewShift ? (
          <button
            type="button"
            onClick={() => navigate('shifts')}
            title={shiftButtonTitle}
            className={cn(
              'hidden h-10 items-center gap-2 rounded-control border px-3 text-xs font-medium transition-colors duration-150 md:flex',
              FOCUS,
              shiftOpen
                ? 'border-line bg-surface text-ink hover:bg-surface-2'
                : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink',
            )}
          >
            <span
              className={cn(
                'size-2 rounded-full',
                shiftOpen ? 'bg-success' : 'bg-muted/50',
              )}
            />
            <Wallet className="size-4" strokeWidth={1.75} />
            <span>{shiftLabel}</span>
            {drawerAmountText ? (
              <>
                <span className="hidden text-muted 2xl:inline" aria-hidden="true">
                  ·
                </span>
                <span className="num hidden font-medium 2xl:inline">
                  {drawerApprox ? '≈ ' : ''}
                  {drawerAmountText}
                </span>
              </>
            ) : null}
            {shiftOpen && shiftSummary ? (
              <span className="num hidden rounded-control bg-surface-2 px-2 text-xs text-muted 2xl:inline">
                {shiftSummary.salesCount}
              </span>
            ) : null}
            <ChevronDown className="size-4 text-muted" strokeWidth={1.75} />
          </button>
        ) : null}

        {canViewInventory ? (
          <button
            type="button"
            onClick={() => navigate('inventory', { filter: 'low' })}
            aria-label={lowStockAria}
            title={s.topbar.lowStockTitle}
            className={cn(ICON_BUTTON, 'relative')}
          >
            <Bell className="size-4" strokeWidth={1.75} />
            {lowStockCount > 0 ? (
              <span className="absolute end-1 top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-danger px-1 text-xs font-semibold text-danger-ink">
                {lowStockCount > 99 ? '99+' : lowStockCount}
              </span>
            ) : null}
          </button>
        ) : null}

        <span className="mx-1 hidden h-6 w-px bg-line md:inline-block" aria-hidden="true" />

        <button
          type="button"
          onClick={toggleLang}
          aria-label={s.topbar.langToggleLabel}
          title={s.topbar.langToggleLabel}
          className={cn(
            'flex h-10 items-center gap-2 rounded-control px-3 text-xs font-medium text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink',
            FOCUS,
          )}
        >
          <Globe className="size-4" strokeWidth={1.75} />
          {s.topbar.langToggle}
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? s.topbar.themeToLight : s.topbar.themeToDark}
          title={theme === 'dark' ? s.topbar.themeLightShort : s.topbar.themeDarkShort}
          className={ICON_BUTTON}
        >
          {theme === 'dark' ? (
            <Sun className="size-4" strokeWidth={1.75} />
          ) : (
            <Moon className="size-4" strokeWidth={1.75} />
          )}
        </button>

        <div
          className="hidden h-10 items-center gap-2 rounded-control border border-line bg-surface px-2 2xl:flex"
          title={`${displayName} — ${roleLabel}`}
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-accent-soft text-xs font-semibold text-accent">
            {initial}
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="max-w-[110px] truncate text-xs font-medium text-ink">
              {displayName}
            </span>
            <span className="max-w-[110px] truncate text-xs text-muted">{roleLabel}</span>
          </span>
        </div>

        <button
          type="button"
          onClick={handleLock}
          aria-label={pinEnabled ? s.sidebar.lockAria : s.sidebar.lockPinHint}
          title={pinEnabled ? s.sidebar.lock : s.sidebar.lockPinHint}
          className={ICON_BUTTON}
        >
          <Lock className="size-4" strokeWidth={1.75} />
        </button>

        <button
          type="button"
          onClick={onSignOut}
          aria-label={s.topbar.signOutAria}
          title={displayName ? `${s.topbar.signOut} — ${displayName}` : s.topbar.signOut}
          className={cn(
            'flex h-10 items-center gap-2 rounded-control px-3 text-xs font-medium text-muted transition-colors duration-150 hover:bg-danger-soft hover:text-danger',
            FOCUS,
          )}
        >
          <LogOut className="size-4" strokeWidth={1.75} />
          <span className="hidden sm:inline">{s.topbar.signOut}</span>
        </button>
      </div>
    </header>
  )
}

export default Topbar


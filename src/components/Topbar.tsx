import {
  Bell,
  Globe,
  Lock,
  LogOut,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Sun,
  Wallet,
} from 'lucide-react'
import { useEffect } from 'react'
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
const ICON_BUTTON = `${FOCUS} flex size-9 shrink-0 items-center justify-center rounded-control text-muted transition-[transform,background-color,color] duration-150 ease-[var(--motion-ease-creamy)] hover:bg-surface-2 hover:text-ink active:scale-[0.94]`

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
  const setLowStockCount = useAppStore((state) => state.setLowStockCount)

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

  // The sidebar inventory badge consumes this count from the store.
  useEffect(() => {
    setLowStockCount(canViewInventory ? (data?.kpis?.lowStockCount ?? 0) : 0)
  }, [data, canViewInventory, setLowStockCount])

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
  const displayName = sessionUser?.username || username || s.sidebar.defaultUser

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
    <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-line bg-surface px-4 sm:px-6">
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
        <span className="hidden max-w-[200px] truncate text-sm font-semibold text-ink whitespace-nowrap 2xl:inline">
          {storeName}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          className={cn(
            'hidden h-9 w-60 items-center gap-2 rounded-control border border-line bg-surface-2/60 px-3 text-start text-xs text-muted transition-colors duration-110 hover:border-line-strong hover:bg-surface-2 xl:flex',
            FOCUS,
          )}
        >
          <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="flex-1 truncate">{s.topbar.searchPlaceholder}</span>
          <kbd className="font-mono text-[11px] text-muted/80">Ctrl K</kbd>
        </button>
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          aria-label={s.topbar.commandAria}
          title={s.topbar.commandAria}
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-control border border-line bg-surface text-muted transition-colors duration-110 hover:bg-surface-2 hover:text-ink xl:hidden',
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
              'hidden h-9 items-center gap-2 whitespace-nowrap rounded-control border px-3 text-xs font-medium transition-colors duration-110 md:flex',
              FOCUS,
              shiftOpen
                ? 'border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-2'
                : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink',
            )}
          >
            <Wallet
              className={cn('size-3.5 shrink-0', shiftOpen ? 'text-success' : 'text-muted')}
              strokeWidth={1.75}
            />
            <span>{shiftLabel}</span>
            {drawerAmountText ? (
              <>
                <span className="hidden text-muted/60 2xl:inline" aria-hidden="true">
                  ·
                </span>
                <span className="num hidden font-semibold text-ink 2xl:inline">
                  {drawerApprox ? '≈ ' : ''}
                  {drawerAmountText}
                </span>
              </>
            ) : null}
            {shiftOpen && shiftSummary ? (
              <>
                <span className="hidden text-muted/60 2xl:inline" aria-hidden="true">
                  ·
                </span>
                <span className="num hidden text-muted 2xl:inline">
                  {shiftSummary.salesCount}
                </span>
              </>
            ) : null}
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
              <span className="num absolute end-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-[4px] bg-danger px-1 text-[10px] font-semibold leading-none text-danger-ink">
                {lowStockCount > 99 ? '99+' : lowStockCount}
              </span>
            ) : null}
          </button>
        ) : null}

        <span className="mx-1 hidden h-5 w-px bg-line md:inline-block" aria-hidden="true" />

        <button
          type="button"
          onClick={toggleLang}
          aria-label={s.topbar.langToggleLabel}
          title={s.topbar.langToggleLabel}
          className={cn(
            'flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-xs font-medium text-muted transition-colors duration-110 hover:bg-surface-2 hover:text-ink',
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
          className={cn(ICON_BUTTON, 'group')}
        >
          {theme === 'dark' ? (
            <Sun
              className="size-4 transition-transform duration-200 ease-[var(--motion-ease-spring)] group-hover:rotate-12"
              strokeWidth={1.75}
            />
          ) : (
            <Moon
              className="size-4 transition-transform duration-200 ease-[var(--motion-ease-spring)] group-hover:-rotate-12"
              strokeWidth={1.75}
            />
          )}
        </button>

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
            'flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-xs font-medium text-muted transition-colors duration-110 hover:bg-danger-soft hover:text-danger',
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

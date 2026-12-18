import {
  Bell,
  ChevronDown,
  Globe,
  LogOut,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Store,
  Sun,
  Wallet,
} from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import {
  fetchCurrentShift,
  inventoryApi,
  type CurrentShiftResponse,
  type InventoryKpis,
} from '../lib/api'
import { useLoad } from '../lib/hooks'
import { formatDate, getInitials } from '../lib/format'
import { navigate, type Route } from '../lib/router'
import { cn } from '../lib/cn'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

export interface TopbarProps {
  route: Route
  username?: string
  onSignOut: () => void
}

export function Topbar({ route, username, onSignOut }: TopbarProps) {
  const { lang, toggleLang } = useI18n()
  const s = tr(shell, lang)
  const settings = useAppStore((state) => state.settings)
  const theme = useAppStore((state) => state.theme)
  const toggleTheme = useAppStore((state) => state.toggleTheme)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const collapsed = useAppStore((state) => state.sidebarCollapsed)
  const setCommandOpen = useAppStore((state) => state.setCommandOpen)
  const dataVersion = useAppStore((state) => state.dataVersion)

  const { data } = useLoad<{
    shift: CurrentShiftResponse | null
    kpis: InventoryKpis | null
  }>(
    async () => {
      const [shift, kpis] = await Promise.all([
        fetchCurrentShift().catch(() => null),
        inventoryApi.kpis().catch(() => null),
      ])
      return { shift, kpis }
    },
    [route, dataVersion],
  )

  const shiftOpen = data?.shift?.open !== null && data?.shift?.open !== undefined
  const shiftSummary = data?.shift?.summary ?? null
  const lowStockCount = data?.kpis?.lowStockCount ?? 0
  const storeName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'برهومنز'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'
  const shiftLabel = shiftOpen ? s.topbar.shiftOpen : s.topbar.shiftClosed
  const lowStockAria = fill(s.topbar.lowStockAria, { count: lowStockCount })

  return (
    <header className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-line bg-bg/80 px-4 backdrop-blur-md sm:px-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <button
          type="button"
          onClick={toggleSidebar}
          aria-label={collapsed ? s.nav.expand : s.nav.collapse}
          title={collapsed ? s.nav.expand : s.nav.collapse}
          className="flex size-9 shrink-0 items-center justify-center rounded-xl text-muted transition hover:bg-surface-2 hover:text-ink"
        >
          {collapsed ? (
            <PanelRightOpen className="size-[18px]" />
          ) : (
            <PanelRightClose className="size-[18px]" />
          )}
        </button>
        <div className="hidden items-center gap-2 rounded-xl border border-line bg-surface/70 px-3 py-1.5 sm:flex">
          <Store className="size-4 shrink-0 text-brand" />
          <span className="max-w-[170px] truncate text-[12.5px] font-medium text-ink">
            {storeName}
          </span>
        </div>
        <span className="hidden text-[12px] text-muted xl:inline">
          {formatDate(Date.now(), 'long', lang)}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          className="hidden h-10 w-[250px] items-center gap-2 rounded-xl border border-line bg-surface/70 px-3 text-start text-[12.5px] text-muted transition hover:border-brand/30 hover:bg-surface lg:flex"
        >
          <Search className="size-4 shrink-0" />
          <span className="flex-1 truncate">{s.topbar.searchPlaceholder}</span>
          <kbd className="rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted">
            Ctrl K
          </kbd>
        </button>
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          aria-label={s.topbar.commandAria}
          title={s.topbar.commandAria}
          className="flex size-10 items-center justify-center rounded-xl border border-line bg-surface/70 text-muted transition hover:bg-surface hover:text-ink lg:hidden"
        >
          <Search className="size-[18px]" />
        </button>

        <button
          type="button"
          onClick={() => navigate('shifts')}
          title={s.topbar.shiftTitle}
          className={cn(
            'hidden h-10 items-center gap-2 rounded-xl border px-3 text-[12px] font-medium transition md:flex',
            shiftOpen
              ? 'border-success/25 bg-success-soft text-success hover:brightness-95'
              : 'border-line bg-surface/70 text-muted hover:bg-surface hover:text-ink',
          )}
        >
          <span
            className={cn(
              'size-2 rounded-full',
              shiftOpen ? 'bg-success' : 'bg-muted/50',
            )}
          />
          <Wallet className="size-4" />
          <span>{shiftLabel}</span>
          {shiftOpen && shiftSummary ? (
            <span className="num hidden rounded-md bg-black/5 px-1.5 py-0.5 text-[10.5px] opacity-80 xl:inline">
              {shiftSummary.salesCount}
            </span>
          ) : null}
          <ChevronDown className="size-3.5 opacity-60" />
        </button>

        <button
          type="button"
          onClick={() => navigate('inventory', { filter: 'low' })}
          aria-label={lowStockAria}
          title={s.topbar.lowStockTitle}
          className="relative flex size-10 items-center justify-center rounded-xl text-muted transition hover:bg-surface-2 hover:text-ink"
        >
          <Bell className={cn('size-[18px]', lowStockCount > 0 && 'motion-safe:animate-pulse')} />
          {lowStockCount > 0 ? (
            <span className="absolute -end-0.5 -top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold leading-none text-white dark:text-[#2a0b08]">
              {lowStockCount > 99 ? '99+' : lowStockCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          onClick={toggleLang}
          aria-label={s.topbar.langToggleLabel}
          title={s.topbar.langToggleLabel}
          className="flex h-10 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium text-muted transition hover:bg-surface-2 hover:text-ink"
        >
          <Globe className="size-[17px]" />
          {s.topbar.langToggle}
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? s.topbar.themeToLight : s.topbar.themeToDark}
          title={theme === 'dark' ? s.topbar.themeLightShort : s.topbar.themeDarkShort}
          className="flex size-10 items-center justify-center rounded-xl text-muted transition hover:bg-surface-2 hover:text-ink"
        >
          {theme === 'dark' ? (
            <Sun className="size-[18px]" />
          ) : (
            <Moon className="size-[18px]" />
          )}
        </button>

        {username ? (
          <div
            className="hidden size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-[11px] font-bold text-brand md:flex"
            title={username}
          >
            {getInitials(username, '؟')}
          </div>
        ) : null}

        <button
          type="button"
          onClick={onSignOut}
          aria-label={s.topbar.signOutAria}
          title={s.topbar.signOut}
          className="flex h-10 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium text-muted transition hover:bg-danger-soft hover:text-danger"
        >
          <LogOut className="size-[17px]" />
          <span className="hidden sm:inline">{s.topbar.signOut}</span>
        </button>
      </div>
    </header>
  )
}

export default Topbar

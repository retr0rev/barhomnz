import { Lock, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { toast } from 'sonner'
import { useAppStore } from '../store/useAppStore'
import { navGroupsFor } from '../lib/nav'
import { navigate, type Route } from '../lib/router'
import { BrandMark } from './BrandMark'
import { cn } from '../lib/cn'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

const SIDEBAR_FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ink focus-visible:ring-inset'

export function Sidebar({ route, username }: { route: Route; username?: string }) {
  const { lang } = useI18n()
  const s = tr(shell, lang)
  const collapsed = useAppStore((state) => state.sidebarCollapsed)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const settings = useAppStore((state) => state.settings)
  const pinEnabled = useAppStore((state) => state.pinEnabled)
  const lock = useAppStore((state) => state.lock)
  const sessionUser = useAppStore((state) => state.sessionUser)
  const lowStockCount = useAppStore((state) => state.lowStockCount)

  const userName =
    sessionUser?.username || settings?.cashierName?.trim() || username || s.sidebar.defaultUser
  const roleLabel = sessionUser ? s.roles[sessionUser.role] : s.sidebar.role
  const groups = navGroupsFor(sessionUser)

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
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col border-s border-sidebar-ink/10 bg-sidebar text-sidebar-ink transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
        collapsed ? 'w-[72px]' : 'w-[244px]',
      )}
    >
      <div
        className={cn(
          'flex shrink-0 items-center gap-3 border-b border-sidebar-ink/10',
          collapsed ? 'flex-col justify-center gap-2 px-2 py-3' : 'h-14 px-4',
        )}
      >
        <BrandMark size={collapsed ? 32 : 34} />
        {!collapsed ? (
          <>
            <div className="min-w-0 flex-1">
              <div className="truncate font-display text-sm font-semibold leading-5 text-sidebar-ink">
                {s.app.name}
              </div>
              <div className="truncate text-[11px] leading-4 text-sidebar-muted">
                {s.sidebar.tagline}
              </div>
            </div>
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label={s.nav.collapse}
              title={s.nav.collapse}
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-control text-sidebar-muted transition-colors duration-150 hover:bg-sidebar-ink/10 hover:text-sidebar-ink',
                SIDEBAR_FOCUS,
              )}
            >
              <PanelRightClose className="size-4" strokeWidth={1.75} />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={s.nav.expand}
            title={s.nav.expand}
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-control text-sidebar-muted transition-colors duration-150 hover:bg-sidebar-ink/10 hover:text-sidebar-ink',
              SIDEBAR_FOCUS,
            )}
          >
            <PanelRightOpen className="size-4" strokeWidth={1.75} />
          </button>
        )}
      </div>

      <nav className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2.5 pb-4 pt-3">
        {groups.map((group) => (
          <div key={group.key} className="mb-4">
            {!collapsed ? (
              <p className="mb-1.5 px-2.5 text-[11px] font-medium text-sidebar-muted/75">
                {s.nav.groups[group.key]}
              </p>
            ) : (
              <div className="mx-auto mb-2 h-px w-6 bg-sidebar-ink/10" />
            )}
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = route === item.route
                const Icon = item.icon
                const label = s.nav.items[item.route].label
                return (
                  <button
                    key={item.route}
                    type="button"
                    onClick={() => navigate(item.route)}
                    title={collapsed ? label : undefined}
                    aria-label={collapsed ? label : undefined}
                    aria-current={active ? 'page' : undefined}
                    aria-keyshortcuts={item.shortcut}
                    className={cn(
                      'group relative h-9 w-full rounded-control text-sm transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--motion-ease-creamy)] active:scale-[0.985]',
                      collapsed
                        ? 'flex items-center justify-center px-0'
                        : 'grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-2.5 px-2.5',
                      active
                        ? 'bg-sidebar-active font-medium text-sidebar-ink ring-1 ring-sidebar-ink/12'
                        : 'text-sidebar-muted hover:bg-sidebar-ink/8 hover:text-sidebar-ink',
                      SIDEBAR_FOCUS,
                    )}
                  >
                    <Icon
                      className={cn(
                        'col-start-1 row-start-1 size-4 shrink-0 transition-transform duration-150 ease-[var(--motion-ease-creamy)] group-hover:scale-105',
                        active
                          ? 'text-sidebar-ink'
                          : 'text-sidebar-muted/85 group-hover:text-sidebar-ink',
                      )}
                      strokeWidth={1.75}
                    />
                    {!collapsed ? (
                      <>
                        <span className="col-start-2 row-start-1 min-w-0 truncate text-start whitespace-nowrap">
                          {label}
                        </span>
                        {item.shortcut ? (
                          <kbd
                            className={cn(
                              'col-start-3 row-start-1 font-mono text-[11px] font-normal leading-none tabular-nums',
                              active ? 'text-sidebar-ink/75' : 'text-sidebar-muted/60',
                            )}
                          >
                            {item.shortcut}
                          </kbd>
                        ) : null}
                        {item.route === 'inventory' && lowStockCount > 0 ? (
                          <span
                            className="col-start-3 row-start-1 inline-flex h-5 min-w-5 items-center justify-center justify-self-end rounded-[4px] bg-danger/20 px-1.5 font-mono text-[11px] font-medium leading-none text-danger tabular-nums"
                            title={label}
                            aria-label={`${label}: ${lowStockCount}`}
                          >
                            {lowStockCount > 99 ? '99+' : lowStockCount}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                    {collapsed && item.route === 'inventory' && lowStockCount > 0 ? (
                      <span
                        className="absolute top-1.5 end-1.5 size-1.5 rounded-full bg-danger"
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>
        ))}
      </nav>

      <div
        className={cn(
          'shrink-0 border-t border-sidebar-ink/10 px-3 py-2.5',
          collapsed && 'px-2',
        )}
      >
        <div
          className={cn(
            'flex items-center gap-2',
            collapsed && 'flex-col justify-center',
          )}
        >
          {!collapsed ? (
            <div className="min-w-0 flex-1 px-1">
              <p className="truncate text-sm font-medium text-sidebar-ink">{userName}</p>
              <p className="truncate text-xs text-sidebar-muted">{roleLabel}</p>
            </div>
          ) : null}
          <button
            type="button"
            aria-label={pinEnabled ? s.sidebar.lockAria : s.sidebar.lockPinHint}
            title={pinEnabled ? s.sidebar.lock : s.sidebar.lockPinHint}
            onClick={handleLock}
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-control text-sidebar-muted transition-colors duration-110 hover:bg-sidebar-ink/10 hover:text-sidebar-ink',
              SIDEBAR_FOCUS,
            )}
          >
            <Lock className="size-4" strokeWidth={1.75} />
          </button>
        </div>
      </div>
    </aside>
  )
}

export default Sidebar

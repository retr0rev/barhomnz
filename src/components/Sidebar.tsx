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
        'sidebar-pattern flex h-full shrink-0 flex-col border-s border-sidebar-ink/15 bg-sidebar text-sidebar-ink transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
        collapsed ? 'w-[78px]' : 'w-[252px]',
      )}
    >
      <div
        className={cn(
          'flex shrink-0 items-center gap-3',
          collapsed ? 'flex-col justify-center gap-2 px-2 py-3' : 'h-16 px-4',
        )}
      >
        <BrandMark size={collapsed ? 36 : 40} />
        {!collapsed ? (
          <>
            <div className="min-w-0 flex-1">
              <div className="truncate font-display text-base font-semibold text-sidebar-ink">
                {s.app.name}
              </div>
              <div className="truncate text-xs text-tide/85">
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

      <nav className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-4 pt-3">
        {groups.map((group) => (
          <div key={group.key} className="mb-4">
            {!collapsed ? (
              <p className="mb-2 px-3 text-xs font-medium text-sidebar-muted">
                {s.nav.groups[group.key]}
              </p>
            ) : (
              <div className="mx-auto mb-2 h-px w-6 bg-sidebar-ink/10" />
            )}
            <div className="space-y-1">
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
                      'group relative h-10 w-full rounded-control text-sm transition-[background-color,color,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
                      collapsed
                        ? 'flex items-center justify-center px-0'
                        : 'grid grid-cols-[1rem_minmax(0,1fr)_2rem] items-center gap-3 px-3',
                      active
                        ? 'bg-sidebar-active font-medium text-sidebar-ink'
                        : 'text-sidebar-muted hover:bg-sidebar-ink/10 hover:text-sidebar-ink ltr:hover:-translate-x-0.5 rtl:hover:translate-x-0.5',
                      SIDEBAR_FOCUS,
                    )}
                  >
                    <Icon
                      className={cn(
                        'col-start-1 row-start-1 size-4 shrink-0',
                        active
                          ? 'text-sidebar-ink'
                          : 'text-sidebar-muted group-hover:text-sidebar-ink',
                      )}
                      strokeWidth={1.75}
                    />
                    {!collapsed ? (
                      <>
                        <span className="col-start-2 row-start-1 min-w-0 truncate text-start">{label}</span>
                        {item.shortcut ? (
                          <kbd
                            className={cn(
                              'col-start-3 row-start-1 inline-flex h-5 w-8 items-center justify-center rounded-control border font-sans text-[11px] font-semibold leading-none tabular-nums',
                              active
                                ? 'border-white/30 bg-white/15 text-white'
                                : 'border-tide/30 bg-tide/15 text-tide',
                            )}
                          >
                            {item.shortcut}
                          </kbd>
                        ) : null}
                        {item.route === 'inventory' && lowStockCount > 0 ? (
                          <span
                            className="col-start-3 row-start-1 inline-flex h-5 min-w-5 items-center justify-center justify-self-end rounded-full bg-tide px-1.5 font-sans text-[11px] font-semibold leading-none text-tide-ink tabular-nums"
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
                        className="absolute top-1.5 end-1.5 size-2 rounded-full bg-tide"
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
          'shrink-0 border-t border-sidebar-ink/15 p-3',
          collapsed && 'px-2',
        )}
      >
        <div
          className={cn(
            'flex items-center gap-2 rounded-card border border-sidebar-ink/10 bg-sidebar-ink/10 p-2',
            collapsed && 'flex-col bg-transparent p-0',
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
              'flex size-8 shrink-0 items-center justify-center rounded-control text-sidebar-muted transition-colors duration-150 hover:bg-sidebar-ink/10 hover:text-sidebar-ink',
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

import { Lock, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { toast } from 'sonner'
import { useAppStore } from '../store/useAppStore'
import { NAV_GROUPS } from '../lib/nav'
import { navigate, type Route } from '../lib/router'
import { BrandMark } from './BrandMark'
import { cn } from '../lib/cn'
import { getInitials } from '../lib/format'
import { APP_VERSION } from '../lib/version'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

export function Sidebar({ route, username }: { route: Route; username?: string }) {
  const { lang } = useI18n()
  const s = tr(shell, lang)
  const collapsed = useAppStore((state) => state.sidebarCollapsed)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const settings = useAppStore((state) => state.settings)
  const pinEnabled = useAppStore((state) => state.pinEnabled)
  const lock = useAppStore((state) => state.lock)

  const userName = settings?.cashierName?.trim() || username || s.sidebar.defaultUser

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
        'sidebar-pattern flex h-full shrink-0 flex-col border-s border-white/[0.06] bg-sidebar text-sidebar-ink transition-[width] duration-200',
        collapsed ? 'w-[78px]' : 'w-[252px]',
      )}
    >
      <div
        className={cn(
          'flex h-16 shrink-0 items-center gap-3 px-4',
          collapsed && 'justify-center px-2',
        )}
      >
        <BrandMark size={40} />
        {!collapsed ? (
          <>
            <div className="min-w-0 flex-1">
              <div className="truncate font-display text-[18px] font-bold leading-6 text-white">
                {s.app.name}
              </div>
              <div className="truncate text-[10.5px] leading-4 text-sidebar-muted">
                {s.sidebar.tagline}
              </div>
            </div>
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label={s.nav.collapse}
              title={s.nav.collapse}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-sidebar-muted transition hover:bg-white/[0.08] hover:text-sidebar-ink"
            >
              <PanelRightClose className="size-4" />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={s.nav.expand}
            title={s.nav.expand}
            className="sr-only"
          >
            <PanelRightOpen className="size-4" />
          </button>
        )}
      </div>

      <nav className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-4 pt-3">
        {NAV_GROUPS.map((group) => (
          <div key={group.key} className="mb-4">
            {!collapsed ? (
              <p className="mb-1.5 px-3 text-[10.5px] font-medium tracking-wide text-sidebar-muted/75">
                {s.nav.groups[group.key]}
              </p>
            ) : (
              <div className="mx-auto mb-2 h-px w-6 bg-white/10" />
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
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'group relative flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-[13px] transition-all duration-150',
                      collapsed && 'justify-center px-0',
                      active
                        ? 'bg-sidebar-active font-medium text-white shadow-sm'
                        : 'text-sidebar-muted hover:bg-white/[0.06] hover:text-sidebar-ink',
                    )}
                  >
                    {active ? (
                      <span className="absolute inset-y-2 start-0 w-[3px] rounded-full bg-accent" />
                    ) : null}
                    <Icon
                      className={cn(
                        'size-[19px] shrink-0',
                        active
                          ? 'text-[#FCD34D]'
                          : 'text-sidebar-muted group-hover:text-sidebar-ink',
                      )}
                      strokeWidth={1.75}
                    />
                    {!collapsed ? (
                      <>
                        <span className="truncate">{label}</span>
                        {item.shortcut ? (
                          <kbd className="ms-auto rounded-md border border-white/10 bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-sidebar-muted">
                            {item.shortcut}
                          </kbd>
                        ) : null}
                      </>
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
          'shrink-0 border-t border-white/[0.08] p-3',
          collapsed && 'px-2',
        )}
      >
        <div
          className={cn(
            'flex items-center gap-2.5 rounded-2xl bg-white/[0.06] p-2',
            collapsed && 'flex-col bg-transparent p-0',
          )}
        >
          <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-[12px] font-bold text-[#2b1a05]">
            {getInitials(userName, '؟')}
          </div>
          {!collapsed ? (
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12.5px] font-medium text-sidebar-ink">{userName}</p>
              <p className="text-[10.5px] text-sidebar-muted">{s.sidebar.role}</p>
            </div>
          ) : null}
          <button
            type="button"
            aria-label={pinEnabled ? s.sidebar.lockAria : s.sidebar.lockPinHint}
            title={pinEnabled ? s.sidebar.lock : s.sidebar.lockPinHint}
            onClick={handleLock}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-sidebar-muted transition hover:bg-white/[0.08] hover:text-sidebar-ink"
          >
            <Lock className="size-4" />
          </button>
        </div>
        {!collapsed ? (
          <p className="mt-3 px-1 text-center text-[10px] text-sidebar-muted/80">
            Barhomnz v{APP_VERSION} · {s.sidebar.localDataNote}
          </p>
        ) : null}
      </div>
    </aside>
  )
}

export default Sidebar

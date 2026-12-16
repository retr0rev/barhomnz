/**
 * Collapsible navigation shell.
 *
 * Wide: labels + brand text. Collapsed: icon rail. Uses logical borders
 * (`border-e`) and text alignment (`text-start`) so the whole rail mirrors
 * to the right edge under `dir="rtl"`. Settings lives in the footer (owner
 * menu stays the avatar in the top bar).
 */
import { useState } from 'react'
import { useI18n } from '../i18n'
import { Badge, Icon, type IconName } from './ui'

export type View =
  | 'pos'
  | 'inventory'
  | 'purchases'
  | 'expenses'
  | 'suppliers'
  | 'reports'
  | 'settings'

/**
 * Ctrl+1…7 target order, shared with the App-level shortcut handler so the
 * tooltip and the keybinding can never drift apart.
 */
export const SHORTCUT_ORDER: readonly View[] = [
  'pos',
  'inventory',
  'purchases',
  'suppliers',
  'expenses',
  'reports',
  'settings',
]

interface SidebarProps {
  view: View
  onNavigate: (view: View) => void
  /** Low-stock product count for the inventory badge (wired in Task 6). */
  lowStockCount?: number
}

interface NavButtonProps {
  active: boolean
  collapsed: boolean
  label: string
  icon: IconName
  badge?: number
  /** Keyboard hint shown in the tooltip, e.g. "Ctrl+1". */
  shortcut?: string
  onClick: () => void
}

function NavButton({ active, collapsed, label, icon, badge, shortcut, onClick }: NavButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      title={shortcut ? `${label}, ${shortcut}` : collapsed ? label : undefined}
      className={`group flex h-10 w-full items-center gap-3 rounded-lg text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
        collapsed ? 'justify-center px-0' : 'px-3'
      } ${
        active
          ? 'bg-primary/[0.08] font-semibold text-primary'
          : 'font-medium text-slate-600 hover:bg-slate-100/90 hover:text-ink'
      }`}
    >
      <Icon
        name={icon}
        className={`h-[18px] w-[18px] shrink-0 ${active ? 'text-primary' : 'text-slate-500 group-hover:text-ink'}`}
      />
      <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-start'}>{label}</span>
      {!collapsed && badge !== undefined && badge > 0 ? (
        <Badge tone="warning">{badge}</Badge>
      ) : null}
    </button>
  )
}

export function Sidebar({ view, onNavigate, lowStockCount = 0 }: SidebarProps) {
  const { t, dir } = useI18n()
  const [collapsed, setCollapsed] = useState(false)

  const mainItems: Array<{ view: View; label: string; icon: IconName; badge?: number }> = [
    { view: 'pos', label: t.nav.pos, icon: 'pos' },
    { view: 'inventory', label: t.nav.inventory, icon: 'inventory', badge: lowStockCount },
    { view: 'purchases', label: t.nav.purchases, icon: 'purchases' },
    { view: 'suppliers', label: t.nav.suppliers, icon: 'suppliers' },
    { view: 'expenses', label: t.nav.expenses, icon: 'expenses' },
    { view: 'reports', label: t.nav.reports, icon: 'reports' },
  ]

  // Chevrons point toward the edge the rail collapses to (mirrored in AR).
  const collapseIcon: IconName = dir === 'rtl' ? 'chevron-right' : 'chevron-left'
  const expandIcon: IconName = dir === 'rtl' ? 'chevron-left' : 'chevron-right'

  return (
    <aside
      className={`flex h-full shrink-0 flex-col border-e border-border bg-card transition-[width] duration-200 ${
        collapsed ? 'w-[4.5rem]' : 'w-64'
      }`}
    >
      <div
        className={`flex h-16 shrink-0 items-center gap-3 border-b border-border px-4 ${
          collapsed ? 'justify-center px-0' : ''
        }`}
      >
        <img
          src="/brand/logo.svg"
          alt=""
          width={36}
          height={36}
          className="h-9 w-9 shrink-0 rounded-[10px] shadow-[0_1px_2px_rgba(79,70,229,0.35)]"
        />
        {collapsed ? null : (
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold leading-tight text-ink">{t.app.name}</p>
            <p className="truncate text-xs leading-tight text-slate-500">{t.app.tagline}</p>
          </div>
        )}
      </div>

      <nav className="flex-1 space-y-1 overflow-y-auto p-3" aria-label={t.app.name}>
        {mainItems.map(item => (
          <NavButton
            key={item.view}
            active={view === item.view}
            collapsed={collapsed}
            label={item.label}
            icon={item.icon}
            badge={item.badge}
            shortcut={`Ctrl+${SHORTCUT_ORDER.indexOf(item.view) + 1}`}
            onClick={() => onNavigate(item.view)}
          />
        ))}
      </nav>

      <div className="space-y-1 border-t border-border p-3">
        <NavButton
          active={view === 'settings'}
          collapsed={collapsed}
          label={t.nav.settings}
          icon="settings"
          shortcut="Ctrl+7"
          onClick={() => onNavigate('settings')}
        />
        <button
          type="button"
          onClick={() => setCollapsed(current => !current)}
          aria-label={collapsed ? t.nav.expand : t.nav.collapse}
          title={collapsed ? t.nav.expand : t.nav.collapse}
          className={`flex h-10 w-full items-center gap-3 rounded-lg text-sm font-medium text-slate-500 transition-colors hover:bg-slate-100/90 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
            collapsed ? 'justify-center px-0' : 'px-3'
          }`}
        >
          <Icon name={collapsed ? expandIcon : collapseIcon} className="h-[18px] w-[18px] shrink-0" />
          <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-start'}>
            {collapsed ? t.nav.expand : t.nav.collapse}
          </span>
        </button>
      </div>
    </aside>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Database,
  Lock,
  Moon,
  Package,
  Plus,
  ReceiptText,
  Search,
  ShoppingCart,
  Sun,
  Wallet,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { NAV_ITEMS } from '../lib/nav'
import { navigate } from '../lib/router'
import { canAccessRoute } from '../lib/permissions'
import { useAppStore } from '../store/useAppStore'
import { cn } from '../lib/cn'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'
import { trapTabKey } from './kit/Modal'

interface Command {
  id: string
  label: string
  hint: string
  icon: LucideIcon
  keywords: string
  shortcut?: string
  group: 'quick' | 'nav'
  /** Route permission required for this command (quick actions only). */
  requires?: string
  run: () => void
}

export function CommandPalette({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const { lang, dir } = useI18n()
  const s = tr(shell, lang)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const toggleTheme = useAppStore((state) => state.toggleTheme)
  const theme = useAppStore((state) => state.theme)
  const pinEnabled = useAppStore((state) => state.pinEnabled)
  const lock = useAppStore((state) => state.lock)
  const sessionUser = useAppStore((state) => state.sessionUser)

  const commands = useMemo<Command[]>(() => {
    const c = s.command.commands
    const actions: Command[] = [
      {
        id: 'new-sale',
        label: c.newSale.label,
        hint: c.newSale.hint,
        icon: ShoppingCart,
        keywords: c.newSale.keywords,
        shortcut: 'F2',
        group: 'quick',
        requires: 'pos',
        run: () => navigate('pos'),
      },
      {
        id: 'add-product',
        label: c.addProduct.label,
        hint: c.addProduct.hint,
        icon: Package,
        keywords: c.addProduct.keywords,
        shortcut: 'F3',
        group: 'quick',
        requires: 'products',
        run: () => navigate('products', { action: 'new' }),
      },
      {
        id: 'add-expense',
        label: c.addExpense.label,
        hint: c.addExpense.hint,
        icon: ReceiptText,
        keywords: c.addExpense.keywords,
        group: 'quick',
        requires: 'expenses',
        run: () => navigate('expenses', { action: 'new' }),
      },
      {
        id: 'shift',
        label: c.shifts.label,
        hint: c.shifts.hint,
        icon: Wallet,
        keywords: c.shifts.keywords,
        group: 'quick',
        requires: 'shifts',
        run: () => navigate('shifts'),
      },
      {
        id: 'theme',
        label: theme === 'dark' ? c.themeLight.label : c.themeDark.label,
        hint: theme === 'dark' ? c.themeLight.hint : c.themeDark.hint,
        icon: theme === 'dark' ? Sun : Moon,
        keywords:
          theme === 'dark'
            ? `${c.themeLight.keywords} ${c.themeDark.keywords}`
            : `${c.themeDark.keywords} ${c.themeLight.keywords}`,
        group: 'quick',
        run: () => toggleTheme(),
      },
      {
        id: 'backup',
        label: c.backup.label,
        hint: c.backup.hint,
        icon: Database,
        keywords: c.backup.keywords,
        group: 'quick',
        run: () => navigate('settings', { section: 'data' }),
      },
      {
        id: 'lock',
        label: pinEnabled ? c.lock.label : c.lockPinHint.label,
        hint: pinEnabled ? c.lock.hint : c.lockPinHint.hint,
        icon: Lock,
        keywords: `${c.lock.keywords} ${c.lockPinHint.keywords}`,
        group: 'quick',
        run: () => {
          if (pinEnabled) {
            lock()
            toast.success(s.sidebar.lockedToast)
          } else {
            toast.info(s.sidebar.pinRequiredToast)
            navigate('settings', { section: 'security' })
          }
        },
      },
    ]
    const navs: Command[] = NAV_ITEMS.filter((item) =>
      canAccessRoute(sessionUser, item.route),
    ).map((item) => {
      const localized = s.nav.items[item.route]
      return {
        id: `nav-${item.route}`,
        label: localized.label,
        hint: localized.description,
        icon: item.icon,
        keywords: `${item.keywords} ${item.label} ${item.labelEn} ${item.description} ${item.descriptionEn} ${localized.label} ${localized.description}`,
        shortcut: item.shortcut,
        group: 'nav',
        run: () => navigate(item.route),
      }
    })
    const allowedActions = actions.filter(
      (command) => !command.requires || canAccessRoute(sessionUser, command.requires),
    )
    return [...allowedActions, ...navs]
  }, [theme, pinEnabled, toggleTheme, lock, s, sessionUser])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return commands
    return commands.filter((command) =>
      `${command.label} ${command.hint} ${command.keywords}`.toLowerCase().includes(q),
    )
  }, [commands, query])

  useEffect(() => {
    if (!open) return
    const opener = document.activeElement as HTMLElement | null
    setQuery('')
    setIndex(0)
    const raf = requestAnimationFrame(() => inputRef.current?.focus())
    return () => {
      cancelAnimationFrame(raf)
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [open])

  useEffect(() => {
    setIndex(0)
  }, [query])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        setIndex((current) =>
          filtered.length ? Math.min(current + 1, filtered.length - 1) : 0,
        )
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setIndex((current) => Math.max(current - 1, 0))
      } else if (event.key === 'Tab') {
        trapTabKey(event, dialogRef.current)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        const command = filtered[index]
        if (command) {
          onClose()
          command.run()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, filtered, index, onClose])

  useEffect(() => {
    const current = filtered[index]
    if (current) {
      document.getElementById(`cmd-${current.id}`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [index, filtered])

  if (!open) return null

  const groups: Array<{ key: 'quick' | 'nav'; label: string }> = [
    { key: 'quick', label: s.command.quickGroup },
    { key: 'nav', label: s.command.navGroup },
  ]
  const indexById = new Map(filtered.map((command, i) => [command.id, i]))

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center px-4 pt-[11vh]"
      dir={dir}
    >
      <div
        className="absolute inset-0 animate-fade-in bg-overlay"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={s.command.title}
        className="relative w-full max-w-[590px] animate-scale-in overflow-hidden rounded-card border border-line bg-surface text-ink shadow-overlay"
      >
        <div className="flex items-center gap-3 border-b border-line px-4">
          <Search className="size-4 shrink-0 text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={s.command.placeholder}
            aria-label={s.command.searchAria}
            className="h-14 min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-muted/60"
          />
          <kbd className="rounded-control border border-line bg-surface-2 px-2 py-1 text-xs text-muted">
            {s.command.escHint}
          </kbd>
        </div>
        <div className="thin-scroll max-h-[min(440px,52vh)] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center">
              <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-control bg-accent-soft text-accent">
                <Search className="size-4" />
              </div>
              <p className="text-sm font-medium text-ink">{s.command.noResults}</p>
              <p className="mt-1 text-xs text-muted">{s.command.noResultsHint}</p>
            </div>
          ) : (
            groups.map((group) => {
              const items = filtered.filter((command) => command.group === group.key)
              if (items.length === 0) return null
              return (
                <div key={group.key} className="mb-2">
                  <p className="px-3 pb-1 pt-2 text-xs font-medium text-muted">
                    {group.label}
                  </p>
                  <div className="space-y-1">
                    {items.map((command) => {
                      const Icon = command.icon
                      const flatIndex = indexById.get(command.id) ?? 0
                      const active = flatIndex === index
                      return (
                        <button
                          key={command.id}
                          id={`cmd-${command.id}`}
                          type="button"
                          onMouseMove={() => setIndex(flatIndex)}
                          onClick={() => {
                            onClose()
                            command.run()
                          }}
                          className={cn(
                            'flex w-full items-center gap-3 rounded-control px-3 py-3 text-start transition-[transform,background-color,color] duration-130 ease-[var(--motion-ease-creamy)] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            active ? 'bg-accent-soft' : 'hover:bg-surface-2',
                          )}
                        >
                          <span
                            className={cn(
                              'flex size-8 shrink-0 items-center justify-center rounded-control transition-colors duration-130 ease-[var(--motion-ease-creamy)]',
                              active
                                ? 'bg-accent text-accent-ink'
                                : 'bg-surface-2 text-muted',
                            )}
                          >
                            <Icon className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-ink">
                              {command.label}
                            </span>
                            <span className="block truncate text-xs text-muted">
                              {command.hint}
                            </span>
                          </span>
                          {command.shortcut ? (
                            <kbd className="rounded-control border border-line bg-surface px-2 py-1 text-xs text-muted">
                              {command.shortcut}
                            </kbd>
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            })
          )}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-line bg-surface-2 px-4 py-3 text-xs text-muted">
          <span className="flex items-center gap-2">
            <kbd className="rounded-control border border-line bg-surface px-1 py-1">↑</kbd>
            <kbd className="rounded-control border border-line bg-surface px-1 py-1">↓</kbd>
            {s.command.navigateHint}
            <kbd className="rounded-control border border-line bg-surface px-1 py-1">Enter</kbd>
            {s.command.selectHint}
          </span>
          <span className="flex items-center gap-2">
            <Plus className="size-4" />
            {s.command.footerBrand}
          </span>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * Top bar: product search (owned by App, consumed by the POS view), the
 * disabled barcode-v2 placeholder, a static shift chip until Task 9, the
 * language toggle and the owner avatar placeholder.
 */
import { useI18n } from '../i18n'
import { Button, Icon } from './ui'

interface TopBarProps {
  query: string
  onQueryChange: (query: string) => void
}

export function TopBar({ query, onQueryChange }: TopBarProps) {
  const { t, lang, toggleLang } = useI18n()

  return (
    <header className="flex h-16 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
      <div className="relative min-w-0 flex-1 sm:max-w-md">
        <Icon
          name="search"
          className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
        />
        <input
          type="search"
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          placeholder={t.topbar.searchPlaceholder}
          aria-label={t.topbar.searchPlaceholder}
          className="w-full rounded-lg border border-border bg-canvas py-2 pe-3 ps-9 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
        />
      </div>

      <div className="ms-auto flex items-center gap-2">
        <span
          className="hidden items-center gap-2 rounded-full border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-slate-500 lg:inline-flex"
          title={t.topbar.shiftHint}
        >
          <span className="h-2 w-2 rounded-full bg-slate-300" aria-hidden="true" />
          {t.topbar.shiftClosed}
        </span>

        <Button
          variant="secondary"
          disabled
          aria-disabled="true"
          title={t.topbar.barcodeSoon}
          className="hidden sm:inline-flex"
        >
          <Icon name="barcode" className="h-4 w-4" />
          <span className="hidden md:inline">{t.topbar.barcode}</span>
        </Button>

        <Button
          variant="ghost"
          onClick={toggleLang}
          aria-label={t.topbar.langToggleLabel}
          title={t.topbar.langToggleLabel}
          lang={lang === 'en' ? 'ar' : 'en'}
        >
          <Icon name="globe" className="h-4 w-4" />
          <span className="text-sm">{t.topbar.langToggle}</span>
        </Button>

        <div
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary ring-1 ring-primary/20"
          title={t.topbar.ownerMenu}
          aria-label={t.topbar.ownerMenu}
          role="img"
        >
          {t.topbar.ownerInitials}
        </div>
      </div>
    </header>
  )
}

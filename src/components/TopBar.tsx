/**
 * Top bar: product search (owned by App, consumed by the POS view), the
 * disabled barcode-v2 placeholder, the ShiftBar open/close widget (Task 9),
 * the language toggle and the owner avatar placeholder.
 */
import { useI18n } from '../i18n'
import { ShiftBar } from './ShiftBar'
import { Button, Icon } from './ui'

interface TopBarProps {
  query: string
  onQueryChange: (query: string) => void
  onShiftChange?: (open: boolean) => void
  /** Product search only exists on the POS view; elsewhere it is inert. */
  searchEnabled?: boolean
  /** Signed-in owner, shown next to the sign-out control. */
  username?: string
  onSignOut?: () => void
}

export function TopBar({
  query,
  onQueryChange,
  onShiftChange,
  searchEnabled = true,
  username,
  onSignOut,
}: TopBarProps) {
  const { t, lang, toggleLang } = useI18n()

  return (
    <header className="flex h-16 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
      {!searchEnabled ? null : (
      <div className="relative min-w-0 flex-1 sm:max-w-md">
        <Icon
          name="search"
          className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
        />
        <input
          id="global-search"
          type="search"
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          placeholder={t.topbar.searchPlaceholder}
          aria-label={t.topbar.searchPlaceholder}
          className="w-full min-w-0 truncate rounded-lg border border-border bg-canvas py-2 pe-3 ps-9 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
        />
      </div>
      )}

      <div className="ms-auto flex items-center gap-2">
        <ShiftBar onShiftChange={onShiftChange} />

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
          <span className="hidden text-sm sm:inline">{t.topbar.langToggle}</span>
        </Button>

        <div className="flex items-center gap-2">
          <div
            className="hidden h-9 w-9 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary ring-1 ring-primary/20 sm:grid"
            title={username ? `${t.auth.signedInAs} ${username}` : t.topbar.ownerMenu}
          >
            {(username ?? t.topbar.ownerInitials).slice(0, 2)}
          </div>
          {onSignOut ? (
            <Button
              variant="ghost"
              onClick={onSignOut}
              aria-label={t.auth.signOut}
              title={username ? `${t.auth.signOut} — ${username}` : t.auth.signOut}
              className="whitespace-nowrap"
            >
              <span className="text-sm">{t.auth.signOut}</span>
            </Button>
          ) : null}
        </div>
      </div>
    </header>
  )
}

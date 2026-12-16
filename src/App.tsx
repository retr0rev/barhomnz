/**
 * App shell: view-state routing (no router library), collapsible sidebar and
 * top bar. All views are wired; Settings is reachable from the sidebar
 * footer.
 */
import { useCallback, useEffect, useState } from 'react'
import { Sidebar, SHORTCUT_ORDER, type View } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { useI18n } from './i18n'
import { inventoryApi } from './lib/api'
import { fetchSession, logout, type SessionUser } from './lib/auth'
import { Inventory } from './pages/Inventory'
import { LoginPage } from './pages/Login'
import { Pos } from './pages/Pos'
import { Purchases } from './pages/Purchases'
import SettingsPage from './pages/Settings'
import ReportsPage from './pages/Reports'
import ExpensesPage from './pages/Expenses'
import { Suppliers } from './pages/Suppliers'

function PlaceholderPage({ title }: { title: string }) {
  const { t } = useI18n()
  return (
    <div className="flex min-h-full flex-col items-center justify-center px-6 py-16 text-center">
      <p className="text-xs font-semibold uppercase tracking-wide text-primary">{t.comingSoon}</p>
      <h2 className="mt-2 text-lg font-semibold text-ink">{title}</h2>
      <p className="mt-1 max-w-sm text-sm text-slate-500">{t.comingSoonHint}</p>
    </div>
  )
}

export default function App() {
  const { t } = useI18n()
  const [view, setView] = useState<View>('pos')
  const [query, setQuery] = useState('')
  const [lowStockCount, setLowStockCount] = useState(0)
  // `undefined` = still checking for a session; `null` = signed out.
  const [session, setSession] = useState<SessionUser | null | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    void fetchSession().then((user) => {
      if (!cancelled) setSession(user)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const handleSignOut = useCallback(async () => {
    await logout()
    setSession(null)
    setView('pos')
    setQuery('')
  }, [])

  // Sidebar low-stock badge: fetch KPIs on mount and refetch whenever the
  // user navigates back to POS or Inventory (the Inventory page also
  // pushes fresh KPIs up via `handleKpisChange` after its own loads).
  useEffect(() => {
    if (!session) return
    if (view !== 'pos' && view !== 'inventory') return
    let cancelled = false
    inventoryApi
      .kpis()
      .then((kpis) => {
        if (!cancelled) setLowStockCount(kpis.lowStockCount)
      })
      .catch(() => {
        // Badge stays at its last value; the pages surface load errors.
      })
    return () => {
      cancelled = true
    }
  }, [view, session])

  const handleKpisChange = useCallback((kpis: { lowStockCount: number }) => {
    setLowStockCount(kpis.lowStockCount)
  }, [])

  // Global '/' shortcut: focus the top-bar product search (Task 16 a11y).
  // Ctrl+1…7 jump straight to a section (1 = POS … 7 = Settings) — the
  // cashier never has to aim at the sidebar. Both are skipped while typing
  // (input/textarea/select/contentEditable), with a modifier held where the
  // shortcut does not ask for one, and while a dialog or drawer is open so
  // focus never escapes a modal.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      const typing =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable === true
      const modalOpen = document.querySelector('[role="dialog"], [role="alertdialog"]')

      if (event.ctrlKey || event.metaKey) {
        if (event.altKey || event.shiftKey || modalOpen) return
        const index = Number(event.key)
        if (!Number.isInteger(index) || index < 1 || index > SHORTCUT_ORDER.length) return
        event.preventDefault()
        setView(SHORTCUT_ORDER[index - 1])
        return
      }

      if (event.key !== '/' || event.altKey) return
      if (typing) return
      if (modalOpen) return
      const search = document.getElementById('global-search')
      if (!(search instanceof HTMLInputElement)) return
      event.preventDefault()
      search.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Session still being checked: neutral splash, so an already-signed-in
  // owner never sees the login form flash.
  if (session === undefined) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas">
        <p className="text-sm text-slate-500">{t.auth.signingIn}</p>
      </div>
    )
  }

  // Signed out: the app shell is never mounted, so no page can fetch
  // shop data before authentication.
  if (session === null) {
    return <LoginPage onSignedIn={setSession} />
  }

  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:start-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:border focus:border-border focus:bg-card focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-ink focus:shadow-lg"
      >
        {t.a11y.skipToContent}
      </a>
      <Sidebar view={view} onNavigate={setView} lowStockCount={lowStockCount} />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          query={query}
          onQueryChange={setQuery}
          searchEnabled={view === 'pos'}
          username={session.username}
          onSignOut={() => void handleSignOut()}
        />
        <main id="main-content" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto focus:outline-none">
          <div key={view} className="view-enter min-h-full">
            {view === 'pos' ? (
              <Pos query={query} />
            ) : view === 'inventory' ? (
              <Inventory onKpisChange={handleKpisChange} />
            ) : view === 'purchases' ? (
              <Purchases />
            ) : view === 'expenses' ? (
              <ExpensesPage />
            ) : view === 'suppliers' ? (
              <Suppliers />
            ) : view === 'settings' ? (
              <SettingsPage />
            ) : view === 'reports' ? (
              <ReportsPage />
            ) : (
              <PlaceholderPage title={t.nav[view]} />
            )}
          </div>
        </main>
      </div>
    </div>
  )
}

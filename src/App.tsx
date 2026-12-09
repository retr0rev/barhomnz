/**
 * App shell: view-state routing (no router library), collapsible sidebar and
 * top bar. Reports remains a placeholder until Task 15; Settings is reachable
 * from the sidebar footer.
 */
import { useCallback, useEffect, useState } from 'react'
import { Sidebar, type View } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { useI18n } from './i18n'
import { inventoryApi } from './lib/api'
import { Inventory } from './pages/Inventory'
import { Pos } from './pages/Pos'
import { Purchases } from './pages/Purchases'
import SettingsPage from './pages/Settings'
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

  // Sidebar low-stock badge: fetch KPIs on mount and refetch whenever the
  // user navigates back to POS or Inventory (the Inventory page also
  // pushes fresh KPIs up via `handleKpisChange` after its own loads).
  useEffect(() => {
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
  }, [view])

  const handleKpisChange = useCallback((kpis: { lowStockCount: number }) => {
    setLowStockCount(kpis.lowStockCount)
  }, [])

  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      <Sidebar view={view} onNavigate={setView} lowStockCount={lowStockCount} />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar query={query} onQueryChange={setQuery} />
        <main className="min-h-0 flex-1 overflow-y-auto">
          {view === 'pos' ? (
            <Pos query={query} />
          ) : view === 'inventory' ? (
            <Inventory onKpisChange={handleKpisChange} />
          ) : view === 'purchases' ? (
            <Purchases />
          ) : view === 'suppliers' ? (
            <Suppliers />
          ) : view === 'settings' ? (
            <SettingsPage />
          ) : (
            <PlaceholderPage title={t.nav[view]} />
          )}
        </main>
      </div>
    </div>
  )
}

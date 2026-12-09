/**
 * App shell: view-state routing (no router library), collapsible sidebar and
 * top bar. Catalog screens other than POS are placeholders until their tasks
 * land; Settings is reachable from the sidebar footer.
 */
import { useState } from 'react'
import { Sidebar, type View } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { useI18n } from './i18n'
import { Pos } from './pages/Pos'
import { Purchases } from './pages/Purchases'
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

  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      <Sidebar view={view} onNavigate={setView} lowStockCount={0} />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar query={query} onQueryChange={setQuery} />
        <main className="min-h-0 flex-1 overflow-y-auto">
          {view === 'pos' ? (
            <Pos query={query} />
          ) : view === 'purchases' ? (
            <Purchases />
          ) : view === 'suppliers' ? (
            <Suppliers />
          ) : (
            <PlaceholderPage title={t.nav[view]} />
          )}
        </main>
      </div>
    </div>
  )
}

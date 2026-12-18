/**
 * Barhomnz 2.0 app shell.
 *
 * Flow: session check → LoginPage → store boot (splash / boot error) →
 * PIN lock screen when enabled → shell (Sidebar + Topbar + routed page +
 * CommandPalette) with global shortcuts and sonner toasts.
 */
import { useCallback, useEffect, useState } from 'react'
import { Toaster } from 'sonner'
import { useAppStore } from './store/useAppStore'
import { navigate, useRoute, type Route } from './lib/router'
import { fetchSession, logout, type SessionUser } from './lib/auth'
import { useI18n } from './i18n'
import { Sidebar } from './components/Sidebar'
import { Topbar } from './components/Topbar'
import { CommandPalette } from './components/CommandPalette'
import { LockScreen } from './components/LockScreen'
import { BootErrorScreen, SplashScreen } from './components/Splash'
import LoginPage from './pages/LoginPage'
import DashboardPage from './pages/DashboardPage'
import PosPage from './pages/PosPage'
import ProductsPage from './pages/ProductsPage'
import InventoryPage from './pages/InventoryPage'
import CustomersPage from './pages/CustomersPage'
import SalesPage from './pages/SalesPage'
import PurchasesPage from './pages/PurchasesPage'
import ReportsPage from './pages/ReportsPage'
import ShiftsPage from './pages/ShiftsPage'
import SettingsPage from './pages/SettingsPage'

function renderPage(route: Route, params: Record<string, string>) {
  switch (route) {
    case 'dashboard':
      return <DashboardPage />
    case 'pos':
      return <PosPage />
    case 'products':
      return <ProductsPage params={params} />
    case 'inventory':
      return <InventoryPage params={params} />
    case 'customers':
      return <CustomersPage params={params} />
    case 'sales':
      return <SalesPage params={params} />
    case 'purchases':
      return <PurchasesPage params={params} />
    case 'reports':
      return <ReportsPage params={params} />
    case 'shifts':
      return <ShiftsPage />
    case 'settings':
      return <SettingsPage params={params} />
    default:
      return <DashboardPage />
  }
}

export default function App() {
  const { lang } = useI18n()
  const boot = useAppStore((state) => state.boot)
  const bootLoading = useAppStore((state) => state.bootLoading)
  const bootError = useAppStore((state) => state.bootError)
  const pinEnabled = useAppStore((state) => state.pinEnabled)
  const unlocked = useAppStore((state) => state.unlocked)
  const settings = useAppStore((state) => state.settings)
  const theme = useAppStore((state) => state.theme)
  const commandOpen = useAppStore((state) => state.commandOpen)
  const setCommandOpen = useAppStore((state) => state.setCommandOpen)
  const resetLockState = useAppStore((state) => state.unlock)
  const { route, params } = useRoute()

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

  // Boot the store once a session exists (and again after a fresh sign-in).
  useEffect(() => {
    if (session) void boot()
  }, [session, boot])

  // Document title follows the shop name.
  useEffect(() => {
    if (settings) {
      const shop = lang === 'ar' ? settings.shopNameAr : settings.shopNameEn
      document.title = `${shop} — Barhomnz`
    } else {
      document.title = lang === 'ar' ? 'Barhomnz — نقطة البيع والمخزون' : 'Barhomnz — POS & Inventory'
    }
  }, [settings, lang])

  const handleSignOut = useCallback(async () => {
    await logout()
    setSession(null)
    resetLockState()
    setCommandOpen(false)
    navigate('dashboard')
  }, [resetLockState, setCommandOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (unlocked) setCommandOpen(!useAppStore.getState().commandOpen)
        return
      }
      if (!unlocked || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (event.key === 'F2') {
        event.preventDefault()
        navigate('pos')
      } else if (event.key === 'F3' && !typing) {
        event.preventDefault()
        navigate('products')
      } else if (event.key === 'F4' && !typing) {
        event.preventDefault()
        navigate('sales')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [unlocked, setCommandOpen])

  let content
  if (session === undefined) {
    content = <SplashScreen />
  } else if (session === null) {
    content = <LoginPage onSignedIn={setSession} />
  } else if (bootLoading || (!settings && !bootError)) {
    content = <SplashScreen />
  } else if (bootError) {
    content = <BootErrorScreen message={bootError} onRetry={() => void boot()} />
  } else if (pinEnabled && !unlocked) {
    content = <LockScreen />
  } else {
    content = (
      <div className="flex h-screen w-screen overflow-hidden bg-bg text-ink">
        <Sidebar route={route} username={session.username} />
        <div className="flex min-w-0 flex-1 flex-col">
          <Topbar
            route={route}
            username={session.username}
            onSignOut={() => void handleSignOut()}
          />
          <main id="main-content" className="min-h-0 flex-1 overflow-hidden">
            <div key={route} className="view-enter h-full">
              {renderPage(route, params)}
            </div>
          </main>
        </div>
        <CommandPalette open={commandOpen} onClose={() => setCommandOpen(false)} />
      </div>
    )
  }

  return (
    <>
      {content}
      <Toaster
        position="bottom-left"
        theme={theme}
        className="barhomnz-toaster"
        toastOptions={{ duration: 3200 }}
      />
    </>
  )
}

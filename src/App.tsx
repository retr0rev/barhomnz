/**
 * Barhomnz app shell.
 *
 * Flow: session check → LoginPage → store boot (splash / boot error) →
 * customer display (standalone `#/display`) or PIN lock screen → shell
 * (Sidebar + Topbar + routed page + CommandPalette) with global shortcuts
 * and sonner toasts. Routes the signed-in role cannot open redirect to the
 * first allowed route.
 */
import { Suspense, lazy, useCallback, useEffect, useState } from 'react'
import { Toaster, toast } from 'sonner'
import { useAppStore } from './store/useAppStore'
import { navigate, useRoute, type Route } from './lib/router'
import { fetchSession, logout, type SessionUser } from './lib/auth'
import { canAccessRoute, firstAllowedRoute } from './lib/permissions'
import { useI18n } from './i18n'
import { Sidebar } from './components/Sidebar'
import { Topbar } from './components/Topbar'
import { CommandPalette } from './components/CommandPalette'
import { LockScreen } from './components/LockScreen'
import { ShortcutHelp } from './components/ShortcutHelp'
import { BootErrorScreen, SplashScreen } from './components/Splash'
import { Skeleton } from './components/kit'
import LoginPage from './pages/LoginPage'

const DashboardPage = lazy(() => import('./pages/DashboardPage'))
const PosPage = lazy(() => import('./pages/PosPage'))
const CustomersPage = lazy(() => import('./pages/CustomersPage'))
const ProductsPage = lazy(() => import('./pages/ProductsPage'))
const InventoryPage = lazy(() => import('./pages/InventoryPage'))
const StocktakesPage = lazy(() => import('./pages/StocktakesPage'))
const SalesPage = lazy(() => import('./pages/SalesPage'))
const PurchasesPage = lazy(() => import('./pages/PurchasesPage'))
const ReportsPage = lazy(() => import('./pages/ReportsPage'))
const AccountingPage = lazy(() => import('./pages/AccountingPage'))
const ShiftsPage = lazy(() => import('./pages/ShiftsPage'))
const ExpensesPage = lazy(() => import('./pages/ExpensesPage'))
const PromotionsPage = lazy(() => import('./pages/PromotionsPage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const CustomerDisplayPage = lazy(() => import('./pages/CustomerDisplayPage'))

function RouteFallback() {
  return (
    <div className="h-full space-y-4 overflow-hidden p-6">
      <div className="flex items-center justify-between gap-4">
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-9 w-36" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
      </div>
      <Skeleton className="h-72 rounded-card" />
    </div>
  )
}

function renderPage(route: Route, params: Record<string, string>) {
  switch (route) {
    case 'dashboard':
      return <DashboardPage />
    case 'pos':
      return <PosPage />
    case 'customers':
      return <CustomersPage />
    case 'products':
      return <ProductsPage params={params} />
    case 'inventory':
      return <InventoryPage params={params} />
    case 'stocktakes':
      return <StocktakesPage />
    case 'sales':
      return <SalesPage params={params} />
    case 'purchases':
      return <PurchasesPage params={params} />
    case 'reports':
      return <ReportsPage params={params} />
    case 'accounting':
      return <AccountingPage />
    case 'shifts':
      return <ShiftsPage />
    case 'expenses':
      return <ExpensesPage params={params} />
    case 'promotions':
      return <PromotionsPage />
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
  const sessionUser = useAppStore((state) => state.sessionUser)
  const setSessionUser = useAppStore((state) => state.setSessionUser)
  const { route, params } = useRoute()

  // `undefined` = still checking for a session; `null` = signed out.
  const [session, setSession] = useState<SessionUser | null | undefined>(undefined)
  const [helpOpen, setHelpOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    void fetchSession().then((user) => {
      if (cancelled) return
      setSession(user)
      setSessionUser(user)
    })
    return () => {
      cancelled = true
    }
  }, [setSessionUser])

  const refreshRates = useAppStore((state) => state.refreshRates)

  // Boot the store once a session exists (and again after a fresh sign-in).
  useEffect(() => {
    if (session) void boot()
  }, [session, boot])

  // Keep today's SYP rate fresh while the app stays open so server-side
  // automatic sp-today.com syncs propagate to POS without reloading.
  useEffect(() => {
    if (!session) return
    const refresh = () => {
      if (document.visibilityState === 'visible') void refreshRates()
    }
    const timer = window.setInterval(refresh, 30 * 60 * 1000)
    window.addEventListener('focus', refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [session, refreshRates])

  // Document title follows the shop name.
  useEffect(() => {
    if (settings) {
      const shop = lang === 'ar' ? settings.shopNameAr : settings.shopNameEn
      document.title = `${shop} — Barhomnz`
    } else {
      document.title = lang === 'ar' ? 'Barhomnz — نقطة البيع والمخزون' : 'Barhomnz — POS & Inventory'
    }
  }, [settings, lang])

  const handleSignedIn = useCallback(
    (user: SessionUser) => {
      setSession(user)
      setSessionUser(user)
    },
    [setSessionUser],
  )

  const handleSignOut = useCallback(async () => {
    try {
      await logout()
    } catch {
      // Logout is only complete once the server has revoked the session.
      // Keep the current session visible so a later reload cannot silently
      // restore a still-valid HttpOnly cookie.
      toast.error(
        lang === 'ar'
          ? 'تعذر تسجيل الخروج. تحقق من الاتصال ثم حاول مرة أخرى.'
          : 'Could not sign out. Check the connection and try again.',
      )
      return
    }
    setSession(null)
    setSessionUser(null)
    resetLockState()
    setCommandOpen(false)
    navigate('dashboard')
  }, [lang, resetLockState, setCommandOpen, setSessionUser])

  // Route guard: a signed-in user may only open routes their role allows
  // (`display` and `settings` are open to any authenticated user).
  const routeForbidden =
    !!session && !!sessionUser && route !== 'display' && !canAccessRoute(sessionUser, route)

  useEffect(() => {
    if (!routeForbidden || !sessionUser) return
    const target = firstAllowedRoute(sessionUser) as Route
    if (target !== route) navigate(target)
  }, [routeForbidden, route, sessionUser])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (route === 'display' || helpOpen) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (unlocked) setCommandOpen(!useAppStore.getState().commandOpen)
        return
      }
      if (!unlocked || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
      const targetEl = event.target as HTMLElement | null
      const typing =
        !!targetEl &&
        (targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'TEXTAREA' ||
          targetEl.tagName === 'SELECT' ||
          targetEl.isContentEditable)
      if (event.key === '?' && !typing && !useAppStore.getState().commandOpen) {
        event.preventDefault()
        setHelpOpen(true)
        return
      }
      const shortcutRoute: Record<string, Route> = {
        F2: 'pos',
        F3: 'products',
        F4: 'sales',
      }
      const target = shortcutRoute[event.key]
      if (!target) return
      const state = useAppStore.getState()
      // Function keys are global: work even while an input has focus. They
      // must never jump to a route the signed-in role cannot open.
      if (state.sessionUser && !canAccessRoute(state.sessionUser, target)) return
      event.preventDefault()
      if (state.commandOpen) setCommandOpen(false)
      navigate(target)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [unlocked, setCommandOpen, route, helpOpen])

  let content
  if (session === undefined) {
    content = <SplashScreen />
  } else if (session === null) {
    content = <LoginPage onSignedIn={handleSignedIn} />
  } else if (bootLoading || (!settings && !bootError)) {
    content = <SplashScreen />
  } else if (bootError) {
    content = <BootErrorScreen message={bootError} onRetry={() => void boot()} />
  } else if (route === 'display') {
    // Standalone customer display (second Tauri window or browser tab at
    // `#/display`): no shell, no palette. It deliberately skips the in-memory
    // PIN lock — the second window boots with its own `unlocked` state and
    // must render unattended; a valid session is still required.
    content = (
      <div className="h-screen w-screen overflow-hidden bg-bg text-ink">
        <Suspense fallback={<SplashScreen />}>
          <CustomerDisplayPage />
        </Suspense>
      </div>
    )
  } else if (pinEnabled && !unlocked) {
    content = <LockScreen />
  } else if (routeForbidden) {
    content = <SplashScreen />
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
              <Suspense fallback={<RouteFallback />}>
                {renderPage(route, params)}
              </Suspense>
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
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
      <Toaster
        position="bottom-left"
        theme={theme}
        className="barhomnz-toaster"
        toastOptions={{ duration: 3200 }}
      />
    </>
  )
}

/**
 * Settings page (v3) — permission-filtered tab layout over the shop settings
 * store: Store, Appearance, Currencies & Rates, Tax & Invoicing, Operations,
 * Printers, Users, Audit log, Security, and Data & Backup.
 *
 * Visibility:
 * - appearance: every signed-in user (device theme + mode preference);
 * - security: every signed-in user (password + PIN lock);
 * - store / currencies / tax / operations / printers / data: `settings_manage`;
 * - users: `users_manage`; audit: `audit_view`.
 *
 * Deep link `#/settings?section=<tab>` selects an allowed tab and clears the
 * query; forbidden tabs fall back to the default tab (store for settings
 * managers, security otherwise).
 */
import { useEffect, useState, type KeyboardEvent } from 'react'
import {
  Coins,
  Database,
  Palette,
  Percent,
  Printer,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Store,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import settingsStrings from '../i18n/v2/settings'
import { navigate } from '../lib/router'
import { hasPermission } from '../lib/permissions'
import { cn } from '../lib/cn'
import { PageHeader, Skeleton } from '../components/kit'
import { useAppStore } from '../store/useAppStore'
import { StoreTab } from '../components/settings/StoreTab'
import { AppearanceTab } from '../components/settings/AppearanceTab'
import { CurrenciesTab } from '../components/settings/CurrenciesTab'
import { TaxTab } from '../components/settings/TaxTab'
import { OperationsTab } from '../components/settings/OperationsTab'
import { PrintersTab } from '../components/settings/PrintersTab'
import { UsersTab } from '../components/settings/UsersTab'
import { AuditTab } from '../components/settings/AuditTab'
import { SecurityTab } from '../components/settings/SecurityTab'
import { DataTab } from '../components/settings/DataTab'

const SECTION_KEYS = [
  'store',
  'appearance',
  'currencies',
  'tax',
  'operations',
  'printers',
  'users',
  'audit',
  'security',
  'data',
] as const
type Section = (typeof SECTION_KEYS)[number]

const SECTIONS: readonly {
  key: Section
  icon: LucideIcon
  permission: string | null
}[] = [
  { key: 'store', icon: Store, permission: 'settings_manage' },
  { key: 'appearance', icon: Palette, permission: null },
  { key: 'currencies', icon: Coins, permission: 'settings_manage' },
  { key: 'tax', icon: Percent, permission: 'settings_manage' },
  { key: 'operations', icon: SlidersHorizontal, permission: 'settings_manage' },
  { key: 'printers', icon: Printer, permission: 'settings_manage' },
  { key: 'users', icon: Users, permission: 'users_manage' },
  { key: 'audit', icon: ScrollText, permission: 'audit_view' },
  { key: 'security', icon: ShieldCheck, permission: null },
  { key: 'data', icon: Database, permission: 'settings_manage' },
]

export default function SettingsPage({
  params,
}: {
  params?: Record<string, string>
}) {
  const { lang } = useI18n()
  const s = tr(settingsStrings, lang)

  const settings = useAppStore((state) => state.settings)
  const settingsRaw = useAppStore((state) => state.settingsRaw)
  const rates = useAppStore((state) => state.rates)
  const refreshSettings = useAppStore((state) => state.refreshSettings)
  const refreshCategories = useAppStore((state) => state.refreshCategories)
  const refreshRates = useAppStore((state) => state.refreshRates)
  const pinEnabled = useAppStore((state) => state.pinEnabled)
  const setPinEnabled = useAppStore((state) => state.setPinEnabled)
  const lock = useAppStore((state) => state.lock)
  const unlock = useAppStore((state) => state.unlock)
  const bumpData = useAppStore((state) => state.bumpData)
  const boot = useAppStore((state) => state.boot)
  const sessionUser = useAppStore((state) => state.sessionUser)

  const visibleSections = SECTIONS.filter(
    (section) => section.permission === null || hasPermission(sessionUser, section.permission),
  )
  const visibleKeys = visibleSections.map((section) => section.key)
  const visibleSignature = visibleKeys.join(',')
  const canManageSettings = hasPermission(sessionUser, 'settings_manage')
  const defaultSection: Section = canManageSettings ? 'store' : 'security'
  const isOwner =
    sessionUser?.role === 'owner' || hasPermission(sessionUser, 'data_reset')

  const [activeSection, setActiveSection] = useState<Section>(() => {
    const requested = params?.section
    if (requested && visibleKeys.includes(requested as Section)) {
      return requested as Section
    }
    return defaultSection
  })

  // Deep link: `#/settings?section=security` → open that tab (if allowed), then clear the query.
  useEffect(() => {
    const requested = params?.section
    if (!requested) return
    setActiveSection(
      visibleKeys.includes(requested as Section) ? (requested as Section) : defaultSection,
    )
    navigate('settings')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params?.section, visibleSignature, defaultSection])

  // If the active tab becomes hidden (session user / permissions changed), fall back.
  useEffect(() => {
    if (!visibleKeys.includes(activeSection)) setActiveSection(defaultSection)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSection, visibleSignature, defaultSection])

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
    const step = (event.key === 'ArrowRight' ? 1 : -1) * (rtl ? -1 : 1)
    const index = visibleKeys.indexOf(activeSection)
    if (index < 0 || visibleKeys.length === 0) return
    const next = visibleKeys[(index + step + visibleKeys.length) % visibleKeys.length]
    setActiveSection(next)
    document.getElementById(`settings-tab-${next}`)?.focus()
  }

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1120px]">
        <PageHeader title={s.title} description={s.subtitle} />

        {/* Tab strip — pill buttons filtered by permission */}
        <div
          role="tablist"
          aria-label={s.tabsAria}
          onKeyDown={handleTabKeyDown}
          className="thin-scroll mb-4 flex gap-1 overflow-x-auto rounded-2xl border border-line bg-surface p-1.5 shadow-soft"
        >
          {visibleSections.map(({ key, icon: Icon }) => {
            const active = activeSection === key
            return (
              <button
                key={key}
                id={`settings-tab-${key}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`settings-panel-${key}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveSection(key)}
                className={cn(
                  'inline-flex h-9 shrink-0 items-center gap-2 rounded-xl px-3 text-[12.5px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                  active
                    ? 'bg-brand-soft text-brand shadow-sm'
                    : 'text-muted hover:bg-surface-2 hover:text-ink',
                )}
              >
                <Icon className="size-4" />
                <span>{s.tabs[key]}</span>
              </button>
            )
          })}
        </div>

        <div
          key={activeSection}
          id={`settings-panel-${activeSection}`}
          role="tabpanel"
          aria-labelledby={`settings-tab-${activeSection}`}
          className="view-enter"
        >
          {activeSection === 'security' ? (
            <SecurityTab
              pinEnabled={pinEnabled}
              setPinEnabled={setPinEnabled}
              lock={lock}
              unlock={unlock}
            />
          ) : activeSection === 'appearance' ? (
            <AppearanceTab />
          ) : activeSection === 'users' ? (
            <UsersTab currentUsername={sessionUser?.username ?? null} />
          ) : activeSection === 'audit' ? (
            <AuditTab />
          ) : settings ? (
            activeSection === 'store' ? (
              <StoreTab settings={settings} refreshSettings={refreshSettings} />
            ) : activeSection === 'currencies' ? (
              <CurrenciesTab
                settings={settings}
                settingsRaw={settingsRaw}
                rates={rates}
                refreshSettings={refreshSettings}
                refreshRates={refreshRates}
              />
            ) : activeSection === 'tax' ? (
              <TaxTab settings={settings} refreshSettings={refreshSettings} />
            ) : activeSection === 'operations' ? (
              <OperationsTab
                settings={settings}
                settingsRaw={settingsRaw}
                refreshSettings={refreshSettings}
              />
            ) : activeSection === 'printers' ? (
              <PrintersTab settings={settings} refreshSettings={refreshSettings} />
            ) : (
              <DataTab
                boot={boot}
                bumpData={bumpData}
                refreshCategories={refreshCategories}
                canReset={isOwner}
              />
            )
          ) : (
            <Skeleton className="h-64 w-full rounded-[20px]" />
          )}
        </div>
      </div>
    </div>
  )
}

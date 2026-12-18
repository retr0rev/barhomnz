/**
 * Settings page (v2) — six-tab layout over the shop settings store:
 * Store, Currencies & Rates, Tax & Invoicing, Loyalty, Security, and
 * Data & Backup. Deep link `section=<tab>` selects a tab and clears the
 * query so refreshes return to the default tab.
 */
import { useEffect, useState, type KeyboardEvent } from 'react'
import {
  Coins,
  Database,
  Percent,
  ShieldCheck,
  Star,
  Store,
  type LucideIcon,
} from 'lucide-react'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import settingsStrings from '../i18n/v2/settings'
import { navigate } from '../lib/router'
import { cn } from '../lib/cn'
import { PageHeader, Skeleton } from '../components/kit'
import { useAppStore } from '../store/useAppStore'
import { StoreTab } from '../components/settings/StoreTab'
import { CurrenciesTab } from '../components/settings/CurrenciesTab'
import { TaxTab } from '../components/settings/TaxTab'
import { LoyaltyTab } from '../components/settings/LoyaltyTab'
import { SecurityTab } from '../components/settings/SecurityTab'
import { DataTab } from '../components/settings/DataTab'

const SECTION_KEYS = ['store', 'currencies', 'tax', 'loyalty', 'security', 'data'] as const
type Section = (typeof SECTION_KEYS)[number]

const SECTIONS: readonly { key: Section; icon: LucideIcon }[] = [
  { key: 'store', icon: Store },
  { key: 'currencies', icon: Coins },
  { key: 'tax', icon: Percent },
  { key: 'loyalty', icon: Star },
  { key: 'security', icon: ShieldCheck },
  { key: 'data', icon: Database },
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

  const [activeSection, setActiveSection] = useState<Section>(() => {
    const requested = params?.section
    return requested && (SECTION_KEYS as readonly string[]).includes(requested)
      ? (requested as Section)
      : 'store'
  })

  // Deep link: `#/settings?section=security` → open that tab, then clear the query.
  useEffect(() => {
    const requested = params?.section
    if (requested && (SECTION_KEYS as readonly string[]).includes(requested)) {
      setActiveSection(requested as Section)
      navigate('settings')
    }
  }, [params?.section])

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
    const step = (event.key === 'ArrowRight' ? 1 : -1) * (rtl ? -1 : 1)
    const index = SECTION_KEYS.indexOf(activeSection)
    const next = SECTION_KEYS[(index + step + SECTION_KEYS.length) % SECTION_KEYS.length]
    setActiveSection(next)
    document.getElementById(`settings-tab-${next}`)?.focus()
  }

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1120px]">
        <PageHeader title={s.title} description={s.subtitle} />

        {/* Tab strip — six pill buttons with icons */}
        <div
          role="tablist"
          aria-label={s.tabsAria}
          onKeyDown={handleTabKeyDown}
          className="thin-scroll mb-4 flex gap-1 overflow-x-auto rounded-2xl border border-line bg-surface p-1.5 shadow-soft"
        >
          {SECTIONS.map(({ key, icon: Icon }) => {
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
          {settings ? (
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
            ) : activeSection === 'loyalty' ? (
              <LoyaltyTab settings={settings} refreshSettings={refreshSettings} />
            ) : activeSection === 'security' ? (
              <SecurityTab
                pinEnabled={pinEnabled}
                setPinEnabled={setPinEnabled}
                lock={lock}
                unlock={unlock}
              />
            ) : (
              <DataTab
                boot={boot}
                bumpData={bumpData}
                refreshCategories={refreshCategories}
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

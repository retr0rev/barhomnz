/**
 * Settings page (Task 9 UI half): daily USD→TL/SYP rates + shop profile.
 *
 * It talks to `GET/POST /api/rates` and `GET/PUT /api/settings` through
 * `src/lib/api.ts`. Strings come from the `settings` catalog namespace
 * (`t.settings`); the page title reuses `t.nav.settings`.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useI18n } from '../i18n'
import { Button, PageHeader } from '../components/ui'
import { ChangePasswordCard } from '../components/ChangePasswordCard'
import { BackupCard } from '../components/BackupCard'
import { isPositiveDecimalString } from '../components/ShiftBar'
import { APP_VERSION } from '../lib/version'
import { checkForUpdates, installUpdate, isDesktopShell, useUpdateState } from '../lib/updates'
import {
  ApiRequestError,
  fetchRates,
  fetchSettings,
  saveRate,
  saveSettings,
  type RatesResponse,
} from '../lib/api'
import type { Messages } from '../i18n/en'

const RATE_CURRENCIES = ['TL', 'SYP'] as const
type RateCurrency = (typeof RATE_CURRENCIES)[number]

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

const SHOP_FIELDS = [
  'shop_name_en',
  'shop_name_ar',
  'shop_phone',
  'shop_address_en',
  'shop_address_ar',
] as const
type ShopField = (typeof SHOP_FIELDS)[number]

const SHOP_LABEL_KEYS: Record<ShopField, keyof Messages['settings']> = {
  shop_name_en: 'shopNameEn',
  shop_name_ar: 'shopNameAr',
  shop_phone: 'shopPhone',
  shop_address_en: 'shopAddressEn',
  shop_address_ar: 'shopAddressAr',
}

const TIMEZONES: readonly string[] = [
  'Asia/Damascus',
  'UTC',
  'Asia/Beirut',
  'Asia/Dubai',
  'Europe/Berlin',
  'Europe/Istanbul',
]

interface ShopForm {
  shop_name_en: string
  shop_name_ar: string
  shop_phone: string
  shop_address_en: string
  shop_address_ar: string
  timezone: string
  return_window_days: string
  unit_factor_dozen: string
  unit_factor_set: string
  unit_factor_pack: string
  unit_factor_carton: string
}

const EMPTY_SHOP: ShopForm = {
  shop_name_en: '',
  shop_name_ar: '',
  shop_phone: '',
  shop_address_en: '',
  shop_address_ar: '',
  timezone: 'Asia/Damascus',
  return_window_days: '14',
  unit_factor_dozen: '12',
  unit_factor_set: '1',
  unit_factor_pack: '1',
  unit_factor_carton: '1',
}

const UNIT_FACTOR_FIELDS = [
  { key: 'unit_factor_dozen', unit: 'dozen' },
  { key: 'unit_factor_set', unit: 'set' },
  { key: 'unit_factor_pack', unit: 'pack' },
  { key: 'unit_factor_carton', unit: 'carton' },
] as const

interface RateFormState {
  unitsPerUsd: string
  effectiveDate: string
}

const EMPTY_RATE_FORMS: Record<RateCurrency, RateFormState> = {
  TL: { unitsPerUsd: '', effectiveDate: '' },
  SYP: { unitsPerUsd: '', effectiveDate: '' },
}

export default function SettingsPage() {
  const { t } = useI18n()
  const update = useUpdateState()

  // One line under the About card's update button, in the cashier's language.
  const updateMessage = !isDesktopShell()
    ? t.updates.notDesktop
    : update.phase === 'current'
      ? t.updates.upToDate
      : update.phase === 'available'
        ? `${t.updates.available} ${update.version ?? ''}`.trim()
        : update.phase === 'error'
          ? t.updates.checkFailed
          : update.phase === 'checking'
            ? t.updates.checking
            : update.phase === 'downloading'
              ? t.updates.downloading
              : update.phase === 'installing'
                ? t.updates.installing
                : t.updates.autoCheck
  // NOTE: do NOT spread t.settings/t.shift into a fresh object here and
  // list it as a useCallback dep — a new identity every render re-fires
  // the mount effects, whose setLoading() re-render loops forever
  // (fetch /api/rates + /api/settings per iteration). Depend on the
  // stable catalog object `t` (memoized by the i18n provider) instead;
  // `strings` below is render-only convenience.
  const strings = { ...t.settings, ...t.shift }

  // ---- Daily rates card -------------------------------------------------
  const [rates, setRates] = useState<RatesResponse | null>(null)
  const [ratesLoading, setRatesLoading] = useState(true)
  const [ratesError, setRatesError] = useState<string | null>(null)
  const [rateForms, setRateForms] =
    useState<Record<RateCurrency, RateFormState>>(EMPTY_RATE_FORMS)
  const [rateErrors, setRateErrors] = useState<Partial<Record<RateCurrency, string>>>({})
  const [savingRate, setSavingRate] = useState<RateCurrency | null>(null)
  const [savedRate, setSavedRate] = useState<RateCurrency | null>(null)

  // ---- Shop settings card ----------------------------------------------
  const [shopForm, setShopForm] = useState<ShopForm>(EMPTY_SHOP)
  const [shopLoading, setShopLoading] = useState(true)
  const [shopError, setShopError] = useState<string | null>(null)
  const [savingShop, setSavingShop] = useState(false)
  const [shopSaved, setShopSaved] = useState(false)

  const loadRates = useCallback(async () => {
    setRatesLoading(true)
    setRatesError(null)
    try {
      const response = await fetchRates()
      setRates(response)
      setRateForms({
        TL: {
          unitsPerUsd: response.rates.TL?.unitsPerUsd ?? '',
          effectiveDate: response.date,
        },
        SYP: {
          unitsPerUsd: response.rates.SYP?.unitsPerUsd ?? '',
          effectiveDate: response.date,
        },
      })
    } catch {
      setRatesError(strings.errLoad)
    } finally {
      setRatesLoading(false)
    }
  }, [t])

  const loadShop = useCallback(async () => {
    setShopLoading(true)
    setShopError(null)
    try {
      const values = await fetchSettings()
      setShopForm({
        shop_name_en: values.shop_name_en ?? '',
        shop_name_ar: values.shop_name_ar ?? '',
        shop_phone: values.shop_phone ?? '',
        shop_address_en: values.shop_address_en ?? '',
        shop_address_ar: values.shop_address_ar ?? '',
        timezone: values.timezone ?? 'Asia/Damascus',
        return_window_days: values.return_window_days ?? '14',
        unit_factor_dozen: values.unit_factor_dozen ?? '12',
        unit_factor_set: values.unit_factor_set ?? '1',
        unit_factor_pack: values.unit_factor_pack ?? '1',
        unit_factor_carton: values.unit_factor_carton ?? '1',
      })
    } catch {
      setShopError(strings.errLoad)
    } finally {
      setShopLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadRates()
  }, [loadRates])

  useEffect(() => {
    void loadShop()
  }, [loadShop])

  function updateRateForm(currency: RateCurrency, patch: Partial<RateFormState>) {
    setRateForms((prev) => ({
      ...prev,
      [currency]: { ...prev[currency], ...patch },
    }))
  }

  async function handleSaveRate(currency: RateCurrency, event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = rateForms[currency]
    const unitsPerUsd = form.unitsPerUsd.trim()

    if (!form.effectiveDate) {
      setRateErrors((prev) => ({ ...prev, [currency]: strings.errDate }))
      return
    }
    if (!isPositiveDecimalString(unitsPerUsd)) {
      setRateErrors((prev) => ({ ...prev, [currency]: strings.errPositiveRate }))
      return
    }

    setSavingRate(currency)
    setSavedRate(null)
    setRateErrors((prev) => ({ ...prev, [currency]: undefined }))
    try {
      await saveRate({ currency, effectiveDate: form.effectiveDate, unitsPerUsd })
      setRates(await fetchRates())
      setSavedRate(currency)
    } catch {
      setRateErrors((prev) => ({ ...prev, [currency]: strings.errSaveRate }))
    } finally {
      setSavingRate(null)
    }
  }

  async function handleSaveShop(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (savingShop) return

    const returnWindow = shopForm.return_window_days.trim()
    const returnWindowValue = Number(returnWindow)
    if (
      !/^\d+$/.test(returnWindow) ||
      !Number.isSafeInteger(returnWindowValue) ||
      returnWindowValue > 3650
    ) {
      setShopError(strings.errReturnWindow)
      return
    }
    const unitFactors: Record<(typeof UNIT_FACTOR_FIELDS)[number]['key'], string> = {
      unit_factor_dozen: '',
      unit_factor_set: '',
      unit_factor_pack: '',
      unit_factor_carton: '',
    }
    for (const field of UNIT_FACTOR_FIELDS) {
      const raw = shopForm[field.key].trim()
      const value = Number(raw)
      if (
        !/^\d+$/.test(raw) ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > 1_000_000
      ) {
        setShopError(strings.errUnitFactor)
        return
      }
      unitFactors[field.key] = String(value)
    }

    setSavingShop(true)
    setShopError(null)
    setShopSaved(false)
    try {
      await saveSettings({
        shop_name_en: shopForm.shop_name_en.trim(),
        shop_name_ar: shopForm.shop_name_ar.trim(),
        shop_phone: shopForm.shop_phone.trim(),
        shop_address_en: shopForm.shop_address_en.trim(),
        shop_address_ar: shopForm.shop_address_ar.trim(),
        timezone: shopForm.timezone,
        return_window_days: String(returnWindowValue),
        ...unitFactors,
      })
      setShopSaved(true)
    } catch (error) {
      setShopError(
        error instanceof ApiRequestError && error.code === 'INVALID_TIMEZONE'
          ? strings.errTimezone
          : error instanceof ApiRequestError && error.code === 'INVALID_RETURN_WINDOW'
            ? strings.errReturnWindow
            : error instanceof ApiRequestError && error.code === 'INVALID_UNIT_FACTOR'
              ? strings.errUnitFactor
              : strings.errSaveSettings,
      )
    } finally {
      setSavingShop(false)
    }
  }

  const timezoneOptions = TIMEZONES.includes(shopForm.timezone)
    ? TIMEZONES
    : [shopForm.timezone, ...TIMEZONES]

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <PageHeader title={t.nav.settings} subtitle={strings.subtitle} />

      <div className="grid items-start gap-4 xl:grid-cols-2">
        {/* Daily rates -------------------------------------------------- */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-card lg:p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-ink">{strings.ratesTitle}</h2>
            {rates ? (
              <p className="text-xs tabular-nums text-slate-500">
                {strings.effectiveDate}: {rates.date}
              </p>
            ) : null}
          </div>

          {ratesError ? (
            <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
              {ratesError}
            </p>
          ) : ratesLoading ? (
            <div className="space-y-2">
              {[0, 1].map((index) => (
                <div key={index} className="h-32 animate-pulse rounded-lg bg-slate-100" />
              ))}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {RATE_CURRENCIES.map((currency) => {
                const current = rates?.rates[currency] ?? null
                const label = currency === 'TL' ? strings.ratesTl : strings.ratesSyp
                const error = rateErrors[currency]
                return (
                  <form
                    key={currency}
                    onSubmit={(event) => void handleSaveRate(currency, event)}
                    className="space-y-3 rounded-lg border border-border p-3"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="text-sm font-semibold text-ink">{label}</h3>
                      <span className="text-xs tabular-nums text-slate-500">
                        {strings.currentRate}: {current ? current.unitsPerUsd : strings.noRate}
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor={`rate-units-${currency}`}
                        className="text-xs font-medium text-slate-600"
                      >
                        {strings.unitsPerUsd}
                      </label>
                      <input
                        id={`rate-units-${currency}`}
                        inputMode="decimal"
                        autoComplete="off"
                        value={rateForms[currency].unitsPerUsd}
                        onChange={(event) =>
                          updateRateForm(currency, { unitsPerUsd: event.target.value })
                        }
                        className={INPUT_CLASS}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor={`rate-date-${currency}`}
                        className="text-xs font-medium text-slate-600"
                      >
                        {strings.effectiveDate}
                      </label>
                      <input
                        id={`rate-date-${currency}`}
                        type="date"
                        value={rateForms[currency].effectiveDate}
                        onChange={(event) =>
                          updateRateForm(currency, { effectiveDate: event.target.value })
                        }
                        className={INPUT_CLASS}
                      />
                    </div>

                    {error ? (
                      <p role="alert" className="text-xs text-rose-600">
                        {error}
                      </p>
                    ) : null}

                    <div className="flex items-center gap-3">
                      <Button type="submit" disabled={savingRate === currency}>
                        {strings.saveRate}
                      </Button>
                      {savedRate === currency ? (
                        <span className="text-xs font-medium text-emerald-600">
                          {strings.rateSaved}
                        </span>
                      ) : null}
                    </div>
                  </form>
                )
              })}
            </div>
          )}
        </section>

        {/* Shop settings ------------------------------------------------ */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-card lg:p-5">
          <h2 className="text-base font-semibold text-ink">{strings.shopTitle}</h2>

          {shopError ? (
            <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
              {shopError}
            </p>
          ) : null}

          {shopLoading ? (
            <div className="space-y-2">
              {[0, 1, 2, 3].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-slate-100" />
              ))}
            </div>
          ) : (
            <form onSubmit={(event) => void handleSaveShop(event)} className="space-y-3">
              {SHOP_FIELDS.map((field) => (
                <div key={field} className="space-y-1.5">
                  <label
                    htmlFor={`shop-${field}`}
                    className="text-xs font-medium text-slate-600"
                  >
                    {strings[SHOP_LABEL_KEYS[field]]}
                  </label>
                  <input
                    id={`shop-${field}`}
                    value={shopForm[field]}
                    onChange={(event) =>
                      setShopForm({ ...shopForm, [field]: event.target.value })
                    }
                    className={INPUT_CLASS}
                  />
                </div>
              ))}

              <div className="space-y-1.5">
                <label htmlFor="shop-timezone" className="text-xs font-medium text-slate-600">
                  {strings.timezone}
                </label>
                <select
                  id="shop-timezone"
                  value={shopForm.timezone}
                  onChange={(event) =>
                    setShopForm({ ...shopForm, timezone: event.target.value })
                  }
                  className={INPUT_CLASS}
                >
                  {timezoneOptions.map((timezone) => (
                    <option key={timezone} value={timezone}>
                      {timezone}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="shop-return-window" className="text-xs font-medium text-slate-600">
                  {strings.returnWindowDays}
                </label>
                <input
                  id="shop-return-window"
                  inputMode="numeric"
                  value={shopForm.return_window_days}
                  onChange={(event) =>
                    setShopForm({ ...shopForm, return_window_days: event.target.value })
                  }
                  className={INPUT_CLASS}
                />
                <p className="text-xs text-slate-500">{strings.returnWindowHint}</p>
              </div>

              <div className="space-y-2 rounded-lg border border-border bg-canvas/50 p-3">
                <div>
                  <p className="text-xs font-semibold text-slate-700">
                    {strings.unitFactorsTitle}
                  </p>
                  <p className="text-[11px] text-slate-500">{strings.unitFactorsHint}</p>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {UNIT_FACTOR_FIELDS.map((field) => (
                    <label key={field.key} className="space-y-1">
                      <span className="block text-[11px] font-medium text-slate-600">
                        1 {t.units[field.unit]} =
                      </span>
                      <div className="flex items-center gap-1.5">
                        <input
                          inputMode="numeric"
                          aria-label={`1 ${t.units[field.unit]} =`}
                          value={shopForm[field.key]}
                          onChange={(event) =>
                            setShopForm({ ...shopForm, [field.key]: event.target.value })
                          }
                          className={`${INPUT_CLASS} min-w-0 flex-1`}
                        />
                        <span className="text-[11px] text-slate-500">{t.units.piece}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-3 border-t border-border pt-3">
                <Button type="submit" disabled={savingShop}>
                  {strings.saveSettings}
                </Button>
                {shopSaved ? (
                  <span className="text-xs font-medium text-emerald-600">
                    {strings.settingsSaved}
                  </span>
                ) : null}
              </div>
            </form>
          )}
        </section>

        <BackupCard />

        <ChangePasswordCard />

        {/* About ---------------------------------------------------------- */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-card lg:p-5 xl:col-span-2">
          <div className="flex items-center gap-3">
            <img
              src="/brand/logo.svg"
              alt=""
              width={40}
              height={40}
              className="h-10 w-10 shrink-0 rounded-xl shadow-card"
            />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold leading-tight text-ink">{t.app.name}</p>
              <p className="truncate text-xs leading-tight text-slate-500">{t.app.tagline}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border pt-3">
            <h2 className="text-base font-semibold text-ink">{t.about.title}</h2>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-slate-600">
              {t.about.version} {APP_VERSION}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              className="px-3 py-1.5 text-xs"
              onClick={() => void checkForUpdates()}
              disabled={update.phase === 'checking' || update.phase === 'downloading' || update.phase === 'installing'}
            >
              {update.phase === 'checking' ? t.updates.checking : t.updates.checkNow}
            </Button>
            <p role="status" className="text-xs text-slate-500">
              {updateMessage}
            </p>
            {update.phase === 'available' ? (
              <Button className="px-3 py-1.5 text-xs" onClick={() => void installUpdate()}>
                {t.updates.install}
              </Button>
            ) : null}
          </div>

          <div>
            <h3 className="text-xs font-medium text-slate-500">
              {t.about.whatsNew}
            </h3>
            <ul className="mt-2 space-y-1.5 text-sm text-slate-600">
              {t.about.items.map((item) => (
                <li key={item} className="flex gap-2">
                  <span
                    aria-hidden="true"
                    className="mt-[0.4rem] h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                  />
                  <span className="leading-relaxed">{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-medium text-slate-500">
              {t.about.shortcutsTitle}
            </h3>
            <dl className="mt-2 space-y-1.5 text-sm">
              {[
                { keys: 'Ctrl + 1…7', label: t.about.shortcutNav },
                { keys: 'Ctrl + Enter', label: t.about.shortcutSubmit },
                { keys: '/', label: t.about.shortcutSearch },
                { keys: 'Esc', label: t.about.shortcutEscape },
              ].map((row) => (
                <div key={row.keys} className="flex items-center justify-between gap-3">
                  <dt className="text-slate-600">{row.label}</dt>
                  <dd>
                    <kbd className="rounded-md border border-border bg-canvas px-2 py-0.5 font-mono text-[11px] text-slate-600">
                      {row.keys}
                    </kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </div>

          <p className="border-t border-border pt-3 text-xs leading-relaxed text-slate-500">
            {t.about.localNote}
          </p>
        </section>
      </div>
    </div>
  )
}

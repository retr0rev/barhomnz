/**
 * Settings → Currencies & Rates tab.
 *
 * USD is the base currency; SYP is stored as decimal `unitsPerUsd`
 * revisions per business day (`POST /api/rates`). Turkish Lira was retired
 * in 4.1. Today's rates are fetched on open, a missing/stale (>24h) rate raises
 * a warning banner, and the default invoice currency + default unit conversion
 * factors save through `PUT /api/settings`.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  BadgeDollarSign,
  CloudDownload,
  Coins,
  KeyRound,
  Lock,
  RefreshCw,
  Scale,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Field,
  Input,
  Select,
  Skeleton,
} from '../kit'
import {
  ApiRequestError,
  clearAutoRateKey,
  fetchAutoRateStatus,
  fetchRates,
  saveAutoRateKey,
  saveRate,
  saveSettings,
  syncRateNow,
  type AutoRateStatusDto,
  type FxAutoCity,
  type FxAutoPriceSide,
  type FxRateV2,
  type ParsedSettingsV2,
  type SettingsMap,
} from '../../lib/api'
import {
  convertUsdCentsToCurrencyMinor,
  formatRateInput,
  isPositiveRateString,
  isRateStale,
  isValidRateString,
} from '../../lib/rates'
import {
  formatDate,
  formatDateTime,
  formatMoney,
  normalizeDigits,
} from '../../lib/format'
import { CURRENCIES, CURRENCY_META, UNIT_LABELS } from '../../lib/constants'
import { cn } from '../../lib/cn'
import { ToggleRow } from './ToggleRow'
import { localDateStamp, settingsErrorMessage, type SettingsStrings } from './shared'

type RateCurrency = 'SYP'
const RATE_CODES: readonly RateCurrency[] = ['SYP']

type CurrencyCode = ParsedSettingsV2['defaultCurrency']

interface TodayRates {
  date: string
  SYP: FxRateV2 | null
}

type UnitFactorKey =
  | 'unit_factor_dozen'
  | 'unit_factor_set'
  | 'unit_factor_pack'
  | 'unit_factor_carton'

const UNIT_FACTORS: readonly {
  key: UnitFactorKey
  unit: 'dozen' | 'set' | 'pack' | 'carton'
}[] = [
  { key: 'unit_factor_dozen', unit: 'dozen' },
  { key: 'unit_factor_set', unit: 'set' },
  { key: 'unit_factor_pack', unit: 'pack' },
  { key: 'unit_factor_carton', unit: 'carton' },
]

type UnitForm = Record<UnitFactorKey, string>
type UnitErrors = Partial<Record<UnitFactorKey, string>>

function unitFormFrom(settings: ParsedSettingsV2, raw: SettingsMap | null): UnitForm {
  return {
    unit_factor_dozen: raw?.['unit_factor_dozen'] ?? String(settings.unitFactors.dozen),
    unit_factor_set: raw?.['unit_factor_set'] ?? String(settings.unitFactors.set),
    unit_factor_pack: raw?.['unit_factor_pack'] ?? String(settings.unitFactors.pack),
    unit_factor_carton: raw?.['unit_factor_carton'] ?? String(settings.unitFactors.carton),
  }
}

function CurrencyBadge({ code }: { code: 'USD' | RateCurrency }) {
  const meta = CURRENCY_META[code]
  return (
    <span
      className={cn(
        'flex size-10 shrink-0 items-center justify-center rounded-control font-display font-semibold',
        code === 'SYP' ? 'text-xs' : 'text-base',
      )}
      style={{
        backgroundColor: `color-mix(in srgb, ${meta.color} 14%, transparent)`,
        color: meta.color,
      }}
    >
      {meta.symbol}
    </span>
  )
}

export function CurrenciesTab({
  settings,
  settingsRaw,
  rates,
  refreshSettings,
  refreshRates,
}: {
  settings: ParsedSettingsV2
  settingsRaw: SettingsMap | null
  rates: TodayRates | null
  refreshSettings: () => Promise<void>
  refreshRates: (date?: string) => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [today, setToday] = useState<TodayRates | null>(() =>
    rates ? { date: rates.date, SYP: rates.SYP } : null,
  )
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [inputs, setInputs] = useState<Record<RateCurrency, string>>(() => ({
    SYP: formatRateInput(rates?.SYP?.unitsPerUsd ?? ''),
  }))
  const [rateErrors, setRateErrors] = useState<Partial<Record<RateCurrency, string>>>({})
  // Hide the trailing currency symbol while the owner is typing a rate so it
  // never sits on top of the digits.
  const [focusedRate, setFocusedRate] = useState<RateCurrency | null>(null)
  const [saving, setSaving] = useState(false)
  const [defaultCurrency, setDefaultCurrency] = useState<CurrencyCode>(
    settings.defaultCurrency,
  )

  const [autoStatus, setAutoStatus] = useState<AutoRateStatusDto | null>(null)
  const [autoSavingPref, setAutoSavingPref] = useState(false)
  const [syncingNow, setSyncingNow] = useState(false)
  // Write-only API key input: cleared immediately after save and never populated from the server.
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [editingKey, setEditingKey] = useState(false)
  const [savingKey, setSavingKey] = useState(false)
  const [removingKey, setRemovingKey] = useState(false)
  const [apiKeyError, setApiKeyError] = useState<string | null>(null)

  const [unitForm, setUnitForm] = useState<UnitForm>(() => unitFormFrom(settings, settingsRaw))
  const [unitErrors, setUnitErrors] = useState<UnitErrors>({})
  const [savingUnits, setSavingUnits] = useState(false)

  const loadToday = useCallback(async () => {
    setLoading(true)
    setLoadError(false)
    try {
      const [response, auto] = await Promise.all([
        fetchRates(),
        fetchAutoRateStatus().catch(() => null),
      ])
      setToday({ date: response.date, SYP: response.rates.SYP })
      if (auto) setAutoStatus(auto)
    } catch {
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadToday()
  }, [loadToday])

  // Prefill the rate inputs whenever today's saved rates arrive (initial
  // store value then the fresh fetch, or after saving a revision).
  useEffect(() => {
    if (!today) return
    setInputs({
      SYP: formatRateInput(today.SYP?.unitsPerUsd ?? ''),
    })
  }, [today])

  useEffect(() => {
    setDefaultCurrency(settings.defaultCurrency)
  }, [settings.defaultCurrency])

  // Reset the unit-factor form only when the saved values themselves change
  // (not on every store refresh, which would discard unrelated edits).
  const unitsSignature = [
    settings.unitFactors.dozen,
    settings.unitFactors.set,
    settings.unitFactors.pack,
    settings.unitFactors.carton,
    settingsRaw?.['unit_factor_dozen'] ?? '',
    settingsRaw?.['unit_factor_set'] ?? '',
    settingsRaw?.['unit_factor_pack'] ?? '',
    settingsRaw?.['unit_factor_carton'] ?? '',
  ].join('|')
  useEffect(() => {
    setUnitForm(unitFormFrom(settings, settingsRaw))
    setUnitErrors({})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unitsSignature])

  function updateRate(code: RateCurrency, value: string) {
    setInputs((prev) => ({ ...prev, [code]: value }))
    setRateErrors((prev) => (prev[code] ? { ...prev, [code]: undefined } : prev))
  }

  function updateUnit(key: UnitFactorKey, value: string) {
    setUnitForm((prev) => ({ ...prev, [key]: value }))
    setUnitErrors((prev) => (prev[key] ? { ...prev, [key]: undefined } : prev))
  }

  async function handleSave() {
    if (saving) return
    const nextErrors: Partial<Record<RateCurrency, string>> = {}
    const toSave: Array<{ currency: RateCurrency; unitsPerUsd: string }> = []

    for (const code of RATE_CODES) {
      const raw = normalizeDigits(inputs[code]).trim()
      if (raw === '') continue
      const current = today?.[code]?.unitsPerUsd ?? ''
      if (formatRateInput(raw) === formatRateInput(current)) continue
      if (!isPositiveRateString(raw)) {
        nextErrors[code] = s.currencies.errPositive
        continue
      }
      if (!isValidRateString(raw)) {
        nextErrors[code] = s.currencies.errTooSmall
        continue
      }
      toSave.push({ currency: code, unitsPerUsd: raw })
    }

    setRateErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }

    const currencyChanged = defaultCurrency !== settings.defaultCurrency
    if (toSave.length === 0 && !currencyChanged) {
      toast.info(s.currencies.noChanges)
      return
    }

    setSaving(true)
    try {
      const effectiveDate = today?.date || localDateStamp()
      for (const item of toSave) {
        await saveRate({
          currency: item.currency,
          effectiveDate,
          unitsPerUsd: item.unitsPerUsd,
        })
      }
      if (currencyChanged) {
        await saveSettings({ default_currency: defaultCurrency })
        await refreshSettings()
      }
      if (toSave.length > 0) {
        const [response, auto] = await Promise.all([
          fetchRates().catch(() => null),
          fetchAutoRateStatus().catch(() => null),
        ])
        if (response) {
          setToday({ date: response.date, SYP: response.rates.SYP })
        }
        if (auto) setAutoStatus(auto)
        await refreshRates()
      }
      toast.success(s.currencies.ratesSaved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.currencies.errRateSave))
    } finally {
      setSaving(false)
    }
  }

  async function handleAutoPrefChange(patch: {
    fx_auto_enabled?: '0' | '1'
    fx_auto_city?: FxAutoCity
    fx_auto_price_side?: FxAutoPriceSide
  }) {
    if (autoSavingPref) return
    setAutoSavingPref(true)
    try {
      await saveSettings(patch)
      await refreshSettings()
      const fresh = await fetchAutoRateStatus().catch(() => null)
      if (fresh) setAutoStatus(fresh)
      toast.success(s.currencies.autoPrefSaved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.common.errSave))
    } finally {
      setAutoSavingPref(false)
    }
  }

  async function handleSyncNow() {
    if (syncingNow) return
    setSyncingNow(true)
    try {
      const result = await syncRateNow()
      setAutoStatus(result.status)
      if (result.rate) {
        setToday({
          date: result.status.businessDate || today?.date || localDateStamp(),
          SYP: result.rate,
        })
        await refreshRates()
        toast.success(
          fill(
            result.changed ? s.currencies.autoSynced : s.currencies.autoUnchanged,
            { rate: formatRateInput(result.rate.unitsPerUsd) },
          ),
        )
      }
    } catch (error) {
      const fresh = await fetchAutoRateStatus().catch(() => null)
      if (fresh) setAutoStatus(fresh)
      if (error instanceof ApiRequestError) {
        if (error.code === 'RATE_SYNC_LIMIT_REACHED') {
          toast.info(s.currencies.autoLimitReached)
        } else if (error.code === 'FX_AUTO_NOT_CONFIGURED') {
          toast.error(s.currencies.autoNotConfigured)
        } else if (error.code === 'FX_UPSTREAM_OFFLINE') {
          toast.error(s.currencies.autoOfflineNote)
        } else if (error.code === 'FX_INVALID_API_KEY') {
          toast.error(s.currencies.autoErrInvalidKey)
        } else {
          toast.error(s.currencies.autoErrGeneric)
        }
      } else {
        toast.error(s.currencies.autoOfflineNote)
      }
    } finally {
      setSyncingNow(false)
    }
  }

  async function handleSaveApiKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (savingKey) return
    const trimmed = apiKeyInput.trim()
    if (trimmed.length < 8 || trimmed.length > 256 || /\s/.test(trimmed)) {
      setApiKeyError(s.currencies.autoKeyErrInvalid)
      return
    }
    setApiKeyError(null)
    setSavingKey(true)
    try {
      const fresh = await saveAutoRateKey(trimmed)
      setAutoStatus(fresh)
      setApiKeyInput('')
      setEditingKey(false)
      toast.success(s.currencies.autoKeySavedToast)
    } catch (error) {
      const message =
        error instanceof ApiRequestError && error.code === 'VALIDATION_ERROR'
          ? s.currencies.autoKeyErrInvalid
          : settingsErrorMessage(error, s, s.common.errSave)
      setApiKeyError(message)
      toast.error(message)
    } finally {
      setSavingKey(false)
    }
  }

  async function handleRemoveApiKey() {
    if (removingKey) return
    setRemovingKey(true)
    setApiKeyError(null)
    try {
      const fresh = await clearAutoRateKey()
      setAutoStatus(fresh)
      setApiKeyInput('')
      setEditingKey(false)
      toast.success(s.currencies.autoKeyRemovedToast)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.common.errSave))
    } finally {
      setRemovingKey(false)
    }
  }

  async function handleSaveUnits() {
    if (savingUnits) return
    const nextErrors: UnitErrors = {}
    const values: Record<UnitFactorKey, string> = {
      unit_factor_dozen: '',
      unit_factor_set: '',
      unit_factor_pack: '',
      unit_factor_carton: '',
    }
    for (const { key } of UNIT_FACTORS) {
      const raw = normalizeDigits(unitForm[key]).trim()
      const value = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
        nextErrors[key] = s.currencies.errUnitFactor
      } else {
        values[key] = String(value)
      }
    }
    setUnitErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    setSavingUnits(true)
    try {
      await saveSettings(values)
      await refreshSettings()
      toast.success(s.currencies.unitsSaved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.common.errSave))
    } finally {
      setSavingUnits(false)
    }
  }

  const staleCodes = today ? RATE_CODES.filter((code) => isRateStale(today[code])) : []
  const staleNames = staleCodes
    .map((code) => CURRENCY_META[code].name[lang])
    .join(lang === 'ar' ? ' و' : ' and ')

  return (
    <div className="space-y-4">
      {/* Info banner: USD base currency */}
      <div className="flex items-start gap-3 rounded-card border border-info/20 bg-info-soft px-4 py-4 text-xs text-info">
        <BadgeDollarSign className="mt-1 size-4 shrink-0" />
        <div>{s.currencies.info}</div>
      </div>

      {/* Warning banner: missing or >24h stale rate */}
      {staleCodes.length > 0 ? (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-card border border-warning/25 bg-warning-soft px-4 py-4 text-xs text-warning"
        >
          <TriangleAlert className="mt-1 size-4 shrink-0" />
          <div>
            <p className="font-semibold">{s.currencies.staleTitle}</p>
            <p>{fill(s.currencies.staleBody, { currencies: staleNames })}</p>
          </div>
        </div>
      ) : null}

      {loadError && !today ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/20 bg-danger-soft px-4 py-3 text-xs text-danger"
        >
          <span>{s.currencies.loadError}</span>
          <Button size="sm" variant="secondary" onClick={() => void loadToday()}>
            {s.currencies.retry}
          </Button>
        </div>
      ) : null}

      <Card className="p-4 sm:p-6">
        <CardHeader
          title={s.currencies.ratesTitle}
          subtitle={s.currencies.ratesSubtitle}
          icon={<Coins className="size-4" />}
        />

        {!today && loading ? (
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            {[0, 1].map((index) => (
              <Skeleton key={index} className="h-48 rounded-card" />
            ))}
          </div>
        ) : (
          <>
            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* USD — fixed base currency */}
              <div className="rounded-card border border-line bg-surface-2 p-4">
                <div className="flex items-center gap-3">
                  <CurrencyBadge code="USD" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-ink">
                      {CURRENCY_META.USD.name[lang]}
                    </p>
                    <p className="text-xs text-muted">USD · {CURRENCY_META.USD.nameEn}</p>
                  </div>
                  <Badge tone="accent">{s.currencies.base}</Badge>
                </div>
                <div className="mt-4 rounded-control border border-line bg-surface px-3 py-3">
                  <p className="text-xs text-muted">{s.currencies.rateLabel}</p>
                  <p className="num mt-1 font-display text-2xl font-semibold text-ink">
                    1.00
                  </p>
                  <p className="text-xs text-muted">{s.currencies.baseFixed}</p>
                </div>
              </div>

              {/* SYP — editable today's rate */}
              {RATE_CODES.map((code) => {
                const meta = CURRENCY_META[code]
                const current = today?.[code] ?? null
                const raw = normalizeDigits(inputs[code]).trim()
                const positive = isPositiveRateString(raw)
                const valid = isValidRateString(raw)
                let previewMinor: number | null = null
                if (positive) {
                  try {
                    previewMinor = convertUsdCentsToCurrencyMinor(10000, code, raw)
                  } catch {
                    previewMinor = null
                  }
                }
                const lastUpdatedText = current?.createdAt
                  ? formatDateTime(current.createdAt, lang)
                  : current?.effectiveDate
                    ? formatDate(current.effectiveDate, 'medium', lang)
                    : '—'
                const error = rateErrors[code]
                const missing = today !== null && current === null
                const stale = current !== null && isRateStale(current)
                const invalidLive = raw !== '' && !valid

                return (
                  <div key={code} className="rounded-card border border-line bg-surface-2/50 p-4">
                    <div className="flex items-center gap-3">
                      <CurrencyBadge code={code} />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-ink">{meta.name[lang]}</p>
                        <p className="text-xs text-muted">
                          {code} · {meta.nameEn}
                        </p>
                      </div>
                      {missing ? (
                        <Badge tone="warning">{s.currencies.noRateToday}</Badge>
                      ) : stale ? (
                        <Badge tone="warning">{s.currencies.staleBadge}</Badge>
                      ) : null}
                    </div>

                    <div className="mt-4 space-y-2">
                      <label
                        htmlFor={`rate-${code}`}
                        className="block text-xs font-medium text-ink"
                      >
                        {fill(s.currencies.perUsdLabel, { code })}
                      </label>
                      <Input
                        id={`rate-${code}`}
                        inputMode="decimal"
                        autoComplete="off"
                        dir="ltr"
                        value={inputs[code]}
                        onChange={(event) => updateRate(code, event.target.value)}
                        onFocus={() => setFocusedRate(code)}
                        onBlur={() => setFocusedRate((prev) => (prev === code ? null : prev))}
                        className="num pe-8 text-base font-semibold"
                        trailing={
                          focusedRate === code || inputs[code].trim() !== '' ? undefined : (
                            <span className="text-xs font-medium text-muted">
                              {meta.symbol}
                            </span>
                          )
                        }
                        invalid={invalidLive || Boolean(error)}
                        aria-invalid={invalidLive || Boolean(error)}
                      />
                      <p className="num text-xs text-muted">
                        {previewMinor !== null ? (
                          <span dir="ltr" className="inline-block">
                            {fill(s.currencies.preview, {
                              usd: formatMoney(10000, 'USD', lang),
                              converted: formatMoney(previewMinor, code, lang),
                            })}
                          </span>
                        ) : (
                          s.currencies.previewInvalid
                        )}
                      </p>
                      {error ? (
                        <p role="alert" className="text-xs text-danger">
                          {error}
                        </p>
                      ) : null}
                      <p className="text-xs text-muted">
                        {fill(s.currencies.lastUpdated, { value: lastUpdatedText })}
                        {autoStatus?.todaySource ? (
                          <>
                            {' · '}
                            <span>
                              {autoStatus.todaySource === 'auto'
                                ? s.currencies.sourceAuto
                                : s.currencies.sourceManual}
                            </span>
                          </>
                        ) : null}
                      </p>
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 border-t border-line pt-4 sm:grid-cols-2 sm:items-end">
              <Field
                label={s.currencies.defaultCurrency}
                hint={s.currencies.defaultCurrencyHint}
                htmlFor="default-currency"
              >
                <Select
                  id="default-currency"
                  value={defaultCurrency}
                  onChange={(event) => setDefaultCurrency(event.target.value as CurrencyCode)}
                >
                  {CURRENCIES.map((code) => (
                    <option key={code} value={code}>
                      {`${CURRENCY_META[code].name[lang]} (${code})${
                        code === 'USD' ? ` — ${s.currencies.optionBase}` : ''
                      }`}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex justify-end">
                <Button
                  onClick={() => void handleSave()}
                  loading={saving}
                  icon={<RefreshCw className="size-4" />}
                >
                  {s.currencies.saveRates}
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>

      {/* Automatic sync via sp-today.com (strictly max 3 requests/day, manual fallback always active) */}
      <Card className="p-4 sm:p-6">
        <CardHeader
          title={s.currencies.autoTitle}
          subtitle={s.currencies.autoSubtitle}
          icon={<CloudDownload className="size-4" />}
          action={
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void handleSyncNow()}
              loading={syncingNow}
              disabled={
                !autoStatus?.configured ||
                (autoStatus !== null && autoStatus.usedToday >= autoStatus.maxPerDay)
              }
              icon={<RefreshCw className="size-3.5" />}
            >
              {s.currencies.autoSyncNow}
            </Button>
          }
        />

        <div className="mt-4 space-y-4">
          {/* Write-only API key panel: never reveals or echoes the stored key */}
          <div className="rounded-card border border-line bg-surface-2/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="fx-auto-api-key"
                className="flex items-center gap-2 text-xs font-semibold text-ink"
              >
                <KeyRound className="size-3.5 text-muted" />
                <span>{s.currencies.autoKeyLabel}</span>
              </label>
              {autoStatus?.configured ? (
                <Badge tone="success">
                  {autoStatus.keySource === 'env'
                    ? s.currencies.autoKeyEnvBadge
                    : s.currencies.autoKeySavedBadge}
                </Badge>
              ) : null}
            </div>

            {autoStatus?.configured && !editingKey ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs text-muted">
                  <Lock className="size-3.5 shrink-0" />
                  <span
                    aria-hidden="true"
                    className="select-none font-mono tracking-widest text-ink/70"
                  >
                    ••••••••••••••••
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={removingKey}
                    onClick={() => {
                      setApiKeyInput('')
                      setApiKeyError(null)
                      setEditingKey(true)
                    }}
                  >
                    {s.currencies.autoKeyChange}
                  </Button>
                  {autoStatus.keySource === 'saved' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-danger hover:bg-danger-soft"
                      loading={removingKey}
                      icon={<Trash2 className="size-3.5" />}
                      onClick={() => void handleRemoveApiKey()}
                    >
                      {s.currencies.autoKeyRemove}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <form
                onSubmit={(event) => void handleSaveApiKey(event)}
                noValidate
                className="mt-3 space-y-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id="fx-auto-api-key"
                    type="password"
                    dir="ltr"
                    autoComplete="new-password"
                    spellCheck={false}
                    className="min-w-0 flex-1 font-mono text-xs"
                    placeholder={
                      editingKey
                        ? s.currencies.autoKeyNewPlaceholder
                        : s.currencies.autoKeyPlaceholder
                    }
                    value={apiKeyInput}
                    disabled={savingKey}
                    onChange={(event) => {
                      setApiKeyInput(event.target.value)
                      if (apiKeyError) setApiKeyError(null)
                    }}
                    invalid={Boolean(apiKeyError)}
                    aria-invalid={Boolean(apiKeyError)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    loading={savingKey}
                    disabled={apiKeyInput.trim().length === 0}
                  >
                    {s.currencies.autoKeySave}
                  </Button>
                  {editingKey ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={savingKey}
                      onClick={() => {
                        setApiKeyInput('')
                        setApiKeyError(null)
                        setEditingKey(false)
                      }}
                    >
                      {s.common.cancel}
                    </Button>
                  ) : null}
                </div>
                {apiKeyError ? (
                  <p role="alert" className="text-xs text-danger">
                    {apiKeyError}
                  </p>
                ) : null}
              </form>
            )}

            <p className="mt-2 text-xs text-muted">{s.currencies.autoKeyHint}</p>
          </div>

          <ToggleRow
            id="fx-auto-enabled"
            label={s.currencies.autoEnabledLabel}
            hint={s.currencies.autoEnabledHint}
            checked={autoStatus ? autoStatus.enabled : settingsRaw?.['fx_auto_enabled'] !== '0'}
            disabled={autoSavingPref}
            onChange={(next) => void handleAutoPrefChange({ fx_auto_enabled: next ? '1' : '0' })}
          />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={s.currencies.autoCityLabel} htmlFor="fx-auto-city">
              <Select
                id="fx-auto-city"
                value={autoStatus?.city ?? 'damascus'}
                disabled={autoSavingPref}
                onChange={(event) =>
                  void handleAutoPrefChange({ fx_auto_city: event.target.value as FxAutoCity })
                }
              >
                <option value="damascus">{s.currencies.autoCityDamascus}</option>
                <option value="alhasakah">{s.currencies.autoCityAlhasakah}</option>
              </Select>
            </Field>

            <Field label={s.currencies.autoPriceSideLabel} htmlFor="fx-auto-price-side">
              <Select
                id="fx-auto-price-side"
                value={autoStatus?.priceSide ?? 'sell'}
                disabled={autoSavingPref}
                onChange={(event) =>
                  void handleAutoPrefChange({
                    fx_auto_price_side: event.target.value as FxAutoPriceSide,
                  })
                }
              >
                <option value="sell">{s.currencies.autoPriceSell}</option>
                <option value="buy">{s.currencies.autoPriceBuy}</option>
                <option value="mid">{s.currencies.autoPriceMid}</option>
              </Select>
            </Field>
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line pt-3 text-xs text-muted">
            <span className="num font-medium text-ink">
              {fill(s.currencies.autoQuota, {
                used: autoStatus?.usedToday ?? 0,
                max: autoStatus?.maxPerDay ?? 3,
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {fill(s.currencies.autoLastSync, {
                value: autoStatus?.lastSuccessAt
                  ? formatDateTime(autoStatus.lastSuccessAt, lang)
                  : s.currencies.autoNeverSynced,
              })}
            </span>
          </div>

          {autoStatus && !autoStatus.configured ? (
            <p className="text-xs text-warning">{s.currencies.autoNotConfigured}</p>
          ) : autoStatus && autoStatus.usedToday >= autoStatus.maxPerDay ? (
            <p className="text-xs text-muted">{s.currencies.autoLimitReached}</p>
          ) : autoStatus?.lastError === 'OFFLINE' ? (
            <p className="text-xs text-warning">{s.currencies.autoOfflineNote}</p>
          ) : autoStatus?.lastError === 'INVALID_API_KEY' ? (
            <p className="text-xs text-danger">{s.currencies.autoErrInvalidKey}</p>
          ) : autoStatus?.lastError ? (
            <p className="text-xs text-warning">{s.currencies.autoErrGeneric}</p>
          ) : null}
        </div>
      </Card>

      <div className="flex items-start gap-3 rounded-card border border-line bg-surface-2/60 px-4 py-3 text-xs text-muted">
        <TriangleAlert className="mt-1 size-4 shrink-0 text-warning" />
        <span>{s.currencies.rateTip}</span>
      </div>

      {/* Default unit conversion factors */}
      <Card className="p-4 sm:p-6">
        <CardHeader
          title={s.currencies.unitsTitle}
          subtitle={s.currencies.unitsSubtitle}
          icon={<Scale className="size-4" />}
        />
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {UNIT_FACTORS.map(({ key, unit }) => (
            <Field
              key={key}
              label={fill(s.currencies.unitOne, { unit: UNIT_LABELS[unit][lang] })}
              htmlFor={`unit-${key}`}
              error={unitErrors[key]}
            >
              <div className="flex items-center gap-2">
                <Input
                  id={`unit-${key}`}
                  inputMode="numeric"
                  autoComplete="off"
                  className="num min-w-0 flex-1"
                  value={unitForm[key]}
                  onChange={(event) => updateUnit(key, event.target.value)}
                  invalid={Boolean(unitErrors[key])}
                />
                <span className="shrink-0 text-xs text-muted">
                  {UNIT_LABELS.piece[lang]}
                </span>
              </div>
            </Field>
          ))}
        </div>
        <div className="mt-4 flex justify-end border-t border-line pt-4">
          <Button onClick={() => void handleSaveUnits()} loading={savingUnits}>
            {s.currencies.saveUnits}
          </Button>
        </div>
      </Card>
    </div>
  )
}

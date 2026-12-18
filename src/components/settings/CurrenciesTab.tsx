/**
 * Settings → Currencies & Rates tab.
 *
 * USD is the base currency; TL/SYP are stored as decimal `unitsPerUsd`
 * revisions per business day (`POST /api/rates`). Today's rates are fetched
 * on open, a missing/stale (>24h) rate raises a warning banner, and the
 * default invoice currency + default unit conversion factors save through
 * `PUT /api/settings`.
 */
import { useCallback, useEffect, useState } from 'react'
import {
  BadgeDollarSign,
  Coins,
  RefreshCw,
  Scale,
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
  fetchRates,
  saveRate,
  saveSettings,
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
import { localDateStamp, settingsErrorMessage, type SettingsStrings } from './shared'

type RateCurrency = 'TL' | 'SYP'
const RATE_CODES: readonly RateCurrency[] = ['TL', 'SYP']

type CurrencyCode = ParsedSettingsV2['defaultCurrency']

interface TodayRates {
  date: string
  TL: FxRateV2 | null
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
        'flex size-10 shrink-0 items-center justify-center rounded-2xl font-display font-bold',
        code === 'SYP' ? 'text-[12px]' : 'text-[16px]',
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
    rates ? { date: rates.date, TL: rates.TL, SYP: rates.SYP } : null,
  )
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [inputs, setInputs] = useState<Record<RateCurrency, string>>(() => ({
    TL: formatRateInput(rates?.TL?.unitsPerUsd ?? ''),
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

  const [unitForm, setUnitForm] = useState<UnitForm>(() => unitFormFrom(settings, settingsRaw))
  const [unitErrors, setUnitErrors] = useState<UnitErrors>({})
  const [savingUnits, setSavingUnits] = useState(false)

  const loadToday = useCallback(async () => {
    setLoading(true)
    setLoadError(false)
    try {
      const response = await fetchRates()
      setToday({ date: response.date, TL: response.rates.TL, SYP: response.rates.SYP })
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
      TL: formatRateInput(today.TL?.unitsPerUsd ?? ''),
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
        const response = await fetchRates().catch(() => null)
        if (response) {
          setToday({ date: response.date, TL: response.rates.TL, SYP: response.rates.SYP })
        }
        await refreshRates()
      }
      toast.success(s.currencies.ratesSaved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.currencies.errRateSave))
    } finally {
      setSaving(false)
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
      <div className="flex items-start gap-3 rounded-2xl border border-info/20 bg-info-soft px-4 py-3.5 text-[12px] leading-6 text-info">
        <BadgeDollarSign className="mt-0.5 size-5 shrink-0" />
        <div>{s.currencies.info}</div>
      </div>

      {/* Warning banner: missing or >24h stale rate */}
      {staleCodes.length > 0 ? (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-2xl border border-warning/25 bg-warning-soft px-4 py-3.5 text-[12px] leading-6 text-warning"
        >
          <TriangleAlert className="mt-0.5 size-5 shrink-0" />
          <div>
            <p className="font-semibold">{s.currencies.staleTitle}</p>
            <p>{fill(s.currencies.staleBody, { currencies: staleNames })}</p>
          </div>
        </div>
      ) : null}

      {loadError && !today ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-3 text-[12.5px] text-danger"
        >
          <span>{s.currencies.loadError}</span>
          <Button size="sm" variant="secondary" onClick={() => void loadToday()}>
            {s.currencies.retry}
          </Button>
        </div>
      ) : null}

      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.currencies.ratesTitle}
          subtitle={s.currencies.ratesSubtitle}
          icon={<Coins className="size-5" />}
        />

        {!today && loading ? (
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-48 rounded-2xl" />
            ))}
          </div>
        ) : (
          <>
            <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
              {/* USD — fixed base currency */}
              <div className="rounded-2xl border border-brand/25 bg-brand-soft/50 p-4">
                <div className="flex items-center gap-3">
                  <CurrencyBadge code="USD" />
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-semibold text-ink">
                      {CURRENCY_META.USD.name[lang]}
                    </p>
                    <p className="text-[11px] text-muted">USD · {CURRENCY_META.USD.nameEn}</p>
                  </div>
                  <Badge tone="brand">{s.currencies.base}</Badge>
                </div>
                <div className="mt-4 rounded-xl border border-line bg-surface px-3 py-2.5">
                  <p className="text-[10.5px] text-muted">{s.currencies.rateLabel}</p>
                  <p className="num mt-0.5 font-display text-[20px] font-semibold text-ink">
                    1.00
                  </p>
                  <p className="text-[10.5px] text-muted">{s.currencies.baseFixed}</p>
                </div>
              </div>

              {/* TL & SYP — editable today's rate */}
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
                  <div key={code} className="rounded-2xl border border-line bg-surface-2/50 p-4">
                    <div className="flex items-center gap-3">
                      <CurrencyBadge code={code} />
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-semibold text-ink">{meta.name[lang]}</p>
                        <p className="text-[11px] text-muted">
                          {code} · {meta.nameEn}
                        </p>
                      </div>
                      {missing ? (
                        <Badge tone="warning">{s.currencies.noRateToday}</Badge>
                      ) : stale ? (
                        <Badge tone="warning">{s.currencies.staleBadge}</Badge>
                      ) : null}
                    </div>

                    <div className="mt-4 space-y-1.5">
                      <label
                        htmlFor={`rate-${code}`}
                        className="block text-[11.5px] font-medium text-ink"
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
                        className="num pe-12 text-[16px] font-semibold"
                        trailing={
                          focusedRate === code || inputs[code].trim() !== '' ? undefined : (
                            <span className="text-[11px] font-medium text-muted">
                              {meta.symbol}
                            </span>
                          )
                        }
                        invalid={invalidLive || Boolean(error)}
                        aria-invalid={invalidLive || Boolean(error)}
                      />
                      <p className="num text-[11px] leading-5 text-muted">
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
                        <p role="alert" className="text-[11.5px] leading-5 text-danger">
                          {error}
                        </p>
                      ) : null}
                      <p className="text-[10.5px] text-muted">
                        {fill(s.currencies.lastUpdated, { value: lastUpdatedText })}
                      </p>
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="mt-5 grid grid-cols-1 gap-4 border-t border-line pt-5 sm:grid-cols-2 sm:items-end">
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

      <div className="flex items-start gap-2.5 rounded-2xl border border-line bg-surface-2/60 px-4 py-3 text-[11.5px] leading-6 text-muted">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
        <span>{s.currencies.rateTip}</span>
      </div>

      {/* Default unit conversion factors */}
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.currencies.unitsTitle}
          subtitle={s.currencies.unitsSubtitle}
          icon={<Scale className="size-5" />}
        />
        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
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
                <span className="shrink-0 text-[11px] text-muted">
                  {UNIT_LABELS.piece[lang]}
                </span>
              </div>
            </Field>
          ))}
        </div>
        <div className="mt-5 flex justify-end border-t border-line pt-4">
          <Button onClick={() => void handleSaveUnits()} loading={savingUnits}>
            {s.currencies.saveUnits}
          </Button>
        </div>
      </Card>
    </div>
  )
}

/**
 * Settings → Loyalty tab: points earned per $1 (`loyalty_earn_rate`) and the
 * USD value of one point (`loyalty_point_value_usd_cents`, entered as a
 * dollar amount and parsed to cents), with a live program preview.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Star } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import { Button, Card, CardHeader, Field, Input } from '../kit'
import { saveSettings, type ParsedSettingsV2 } from '../../lib/api'
import {
  formatMoney,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { settingsErrorMessage, type SettingsStrings } from './shared'

const MAX_EARN_RATE = 1000
const MAX_POINT_VALUE_CENTS = 100_000

/** Whole number of points per $1 (0..1000), or null when invalid. */
function parseEarnRate(text: string): number | null {
  const raw = normalizeDigits(text ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_EARN_RATE ? value : null
}

/** Dollar input → integer USD cents (0..100000), or null when invalid. */
function parsePointValueCents(text: string): number | null {
  const cents = parseMoneyInput(text ?? '', 'USD')
  if (!Number.isFinite(cents) || cents < 0 || cents > MAX_POINT_VALUE_CENTS) return null
  return cents
}

type LoyaltyField = 'earn' | 'value'
type LoyaltyErrors = Partial<Record<LoyaltyField, string>>

export function LoyaltyTab({
  settings,
  refreshSettings,
}: {
  settings: ParsedSettingsV2
  refreshSettings: () => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [earnStr, setEarnStr] = useState(() => String(settings.loyaltyEarnRate))
  const [valueStr, setValueStr] = useState(() =>
    toMajorInput(settings.loyaltyPointValueUsdCents, 'USD'),
  )
  const [errors, setErrors] = useState<LoyaltyErrors>({})
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setEarnStr(String(settings.loyaltyEarnRate))
    setValueStr(toMajorInput(settings.loyaltyPointValueUsdCents, 'USD'))
    setErrors({})
  }, [settings])

  function clearError(field: LoyaltyField) {
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const earn = parseEarnRate(earnStr)
    const cents = parsePointValueCents(valueStr)
    const nextErrors: LoyaltyErrors = {}
    if (earn === null) nextErrors.earn = s.loyalty.errEarn
    if (cents === null) nextErrors.value = s.loyalty.errValue

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (earn === null || cents === null) return

    setErrors({})
    setSaving(true)
    try {
      await saveSettings({
        loyalty_earn_rate: String(earn),
        loyalty_point_value_usd_cents: String(cents),
      })
      await refreshSettings()
      toast.success(s.loyalty.saved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.loyalty.errGeneric))
    } finally {
      setSaving(false)
    }
  }

  const earnPreview = parseEarnRate(earnStr) ?? 0
  const pointsForTenDollars = Math.floor(10 * earnPreview)
  const valuePreviewCents = parsePointValueCents(valueStr) ?? 0

  return (
    <Card className="p-5 sm:p-6">
      <CardHeader
        title={s.loyalty.title}
        subtitle={s.loyalty.subtitle}
        icon={<Star className="size-5" />}
      />
      <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-5 space-y-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={s.loyalty.earnLabel}
            hint={s.loyalty.earnHint}
            htmlFor="loyalty-earn-rate"
            error={errors.earn}
          >
            <Input
              id="loyalty-earn-rate"
              inputMode="numeric"
              autoComplete="off"
              className="num pe-24"
              value={earnStr}
              onChange={(event) => {
                setEarnStr(event.target.value)
                clearError('earn')
              }}
              trailing={
                <span className="whitespace-nowrap text-[11px] text-muted">
                  {s.loyalty.earnTrailing}
                </span>
              }
              invalid={Boolean(errors.earn)}
            />
          </Field>

          <Field
            label={s.loyalty.valueLabel}
            hint={s.loyalty.valueHint}
            htmlFor="loyalty-point-value"
            error={errors.value}
          >
            <Input
              id="loyalty-point-value"
              inputMode="decimal"
              autoComplete="off"
              className="num"
              value={valueStr}
              onChange={(event) => {
                setValueStr(event.target.value)
                clearError('value')
              }}
              leading={<span className="text-[12px] font-medium text-muted">$</span>}
              invalid={Boolean(errors.value)}
            />
          </Field>

          <div className="rounded-2xl border border-accent/25 bg-accent-soft/60 p-4 text-[12px] leading-6 text-ink sm:col-span-2">
            <p className="font-medium">{s.loyalty.previewTitle}</p>
            <p className="mt-1 text-muted">
              {fill(s.loyalty.previewEarn, {
                amount: formatMoney(1000, 'USD', lang),
                points: pointsForTenDollars,
              })}
            </p>
            <p className="mt-1 text-muted">
              {valuePreviewCents > 0
                ? fill(s.loyalty.previewValue, {
                    value: formatMoney(100 * valuePreviewCents, 'USD', lang),
                  })
                : s.loyalty.previewZero}
            </p>
          </div>
        </div>

        <div className="flex justify-end border-t border-line pt-4">
          <Button type="submit" loading={saving}>
            {s.loyalty.save}
          </Button>
        </div>
      </form>
    </Card>
  )
}

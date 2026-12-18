/**
 * Settings → Tax & Invoicing tab: default tax rate (stored as basis
 * points), tax-inclusive pricing switch, default low-stock threshold, and
 * the receipt footer. Saves only its own keys through `PUT /api/settings`.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Percent } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Button,
  Card,
  CardHeader,
  Field,
  Input,
  Switch,
  Textarea,
} from '../kit'
import { saveSettings, type ParsedSettingsV2 } from '../../lib/api'
import { normalizeDigits } from '../../lib/format'
import { settingsErrorMessage, type SettingsStrings } from './shared'

const PERCENT_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/

/** Parse a percent input (0..100) into basis points, or null when invalid. */
function parseTaxPercentBp(text: string): number | null {
  const raw = normalizeDigits(text ?? '').replace(',', '.').trim()
  if (!PERCENT_PATTERN.test(raw)) return null
  const percent = Number(raw)
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null
  const bp = Math.round(percent * 100)
  return Number.isSafeInteger(bp) && bp >= 0 && bp <= 10000 ? bp : null
}

type TaxField = 'taxRate' | 'lowStock' | 'footer'
type TaxErrors = Partial<Record<TaxField, string>>

export function TaxTab({
  settings,
  refreshSettings,
}: {
  settings: ParsedSettingsV2
  refreshSettings: () => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [taxRateStr, setTaxRateStr] = useState(() => String(settings.taxRateBp / 100))
  const [taxInclusive, setTaxInclusive] = useState(settings.taxInclusive)
  const [lowStockStr, setLowStockStr] = useState(() => String(settings.lowStockThreshold))
  const [receiptFooter, setReceiptFooter] = useState(settings.receiptFooter)
  const [errors, setErrors] = useState<TaxErrors>({})
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setTaxRateStr(String(settings.taxRateBp / 100))
    setTaxInclusive(settings.taxInclusive)
    setLowStockStr(String(settings.lowStockThreshold))
    setReceiptFooter(settings.receiptFooter)
    setErrors({})
  }, [settings])

  function clearError(field: TaxField) {
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const nextErrors: TaxErrors = {}
    const bp = parseTaxPercentBp(taxRateStr)
    if (bp === null) nextErrors.taxRate = s.tax.errRate

    const lowRaw = normalizeDigits(lowStockStr).trim()
    const lowValue = Number(lowRaw)
    const lowValid = /^\d+$/.test(lowRaw) && Number.isSafeInteger(lowValue) && lowValue >= 0
    if (!lowValid) nextErrors.lowStock = s.tax.errLowStock

    if (receiptFooter.length > 500) nextErrors.footer = s.tax.errFooter

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (bp === null) return

    setErrors({})
    setSaving(true)
    try {
      await saveSettings({
        tax_rate_bp: String(bp),
        tax_inclusive: taxInclusive ? '1' : '0',
        low_stock_threshold: String(lowValue),
        receipt_footer: receiptFooter.trim(),
      })
      await refreshSettings()
      toast.success(s.tax.saved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.tax.errGeneric))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="p-5 sm:p-6">
      <CardHeader
        title={s.tax.title}
        subtitle={s.tax.subtitle}
        icon={<Percent className="size-5" />}
      />
      <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-5 space-y-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={s.tax.rateLabel}
            hint={s.tax.rateHint}
            htmlFor="tax-rate-percent"
            error={errors.taxRate}
          >
            <Input
              id="tax-rate-percent"
              inputMode="decimal"
              autoComplete="off"
              className="num"
              value={taxRateStr}
              onChange={(event) => {
                setTaxRateStr(event.target.value)
                clearError('taxRate')
              }}
              invalid={Boolean(errors.taxRate)}
              trailing={<span className="text-[12px] text-muted">%</span>}
            />
          </Field>

          <Field
            label={s.tax.lowStockLabel}
            hint={s.tax.lowStockHint}
            htmlFor="low-stock-threshold"
            error={errors.lowStock}
          >
            <Input
              id="low-stock-threshold"
              inputMode="numeric"
              autoComplete="off"
              className="num"
              value={lowStockStr}
              onChange={(event) => {
                setLowStockStr(event.target.value)
                clearError('lowStock')
              }}
              invalid={Boolean(errors.lowStock)}
            />
          </Field>

          <div className="flex items-center justify-between gap-4 rounded-2xl border border-line bg-surface-2/60 px-4 py-3.5 sm:col-span-2">
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-ink">{s.tax.inclusiveLabel}</p>
              <p className="mt-0.5 text-[11.5px] leading-5 text-muted">{s.tax.inclusiveHint}</p>
            </div>
            <Switch
              checked={taxInclusive}
              onChange={setTaxInclusive}
              disabled={saving}
              label={s.tax.inclusiveLabel}
            />
          </div>

          <Field
            label={s.tax.footerLabel}
            hint={s.tax.footerHint}
            htmlFor="receipt-footer"
            error={errors.footer}
            className="sm:col-span-2"
          >
            <div className="space-y-1">
              <Textarea
                id="receipt-footer"
                rows={2}
                maxLength={500}
                className="min-h-[70px]"
                value={receiptFooter}
                onChange={(event) => {
                  setReceiptFooter(event.target.value)
                  clearError('footer')
                }}
                placeholder={s.tax.footerPlaceholder}
                invalid={Boolean(errors.footer)}
              />
              <p className="num text-end text-[10.5px] text-muted">
                {fill(s.tax.charCount, { count: receiptFooter.length })}
              </p>
            </div>
          </Field>
        </div>

        <div className="flex justify-end border-t border-line pt-4">
          <Button type="submit" loading={saving}>
            {s.tax.save}
          </Button>
        </div>
      </form>
    </Card>
  )
}

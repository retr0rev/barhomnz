/**
 * Settings → Store tab: shop identity fields shown on receipts/invoices,
 * timezone, and the return window. Saves only its own keys via
 * `PUT /api/settings` so other settings are never clobbered.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Store } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import { Button, Card, CardHeader, Field, Input, Select } from '../kit'
import { saveSettings, type ParsedSettingsV2 } from '../../lib/api'
import { normalizeDigits } from '../../lib/format'
import {
  DEFAULT_CASHIER_NAME,
  settingsErrorMessage,
  type SettingsStrings,
} from './shared'

/** Timezones offered in the picker (the stored custom zone is appended if different). */
const TIMEZONES: readonly string[] = [
  'Asia/Damascus',
  'Asia/Riyadh',
  'Asia/Istanbul',
  'Asia/Dubai',
  'Asia/Baghdad',
  'Asia/Amman',
]

interface StoreForm {
  shop_name_ar: string
  shop_name_en: string
  cashier_name: string
  shop_phone: string
  tax_number: string
  shop_address_ar: string
  shop_address_en: string
  timezone: string
  return_window_days: string
}

type StoreField = keyof StoreForm
type StoreErrors = Partial<Record<StoreField, string>>

function formFromSettings(settings: ParsedSettingsV2): StoreForm {
  return {
    shop_name_ar: settings.shopNameAr,
    shop_name_en: settings.shopNameEn,
    cashier_name: settings.cashierName.trim() || DEFAULT_CASHIER_NAME,
    shop_phone: settings.shopPhone,
    tax_number: settings.taxNumber,
    shop_address_ar: settings.shopAddressAr,
    shop_address_en: settings.shopAddressEn,
    timezone: settings.timezone || 'Asia/Damascus',
    return_window_days: String(settings.returnWindowDays),
  }
}

export function StoreTab({
  settings,
  refreshSettings,
}: {
  settings: ParsedSettingsV2
  refreshSettings: () => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [form, setForm] = useState<StoreForm>(() => formFromSettings(settings))
  const [errors, setErrors] = useState<StoreErrors>({})
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setForm(formFromSettings(settings))
    setErrors({})
  }, [settings])

  function setField(field: StoreField, value: string) {
    setForm((prev) => ({ ...prev, [field]: value }))
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const nextErrors: StoreErrors = {}
    const nameAr = form.shop_name_ar.trim()
    const nameEn = form.shop_name_en.trim()
    if (!nameAr) nextErrors.shop_name_ar = s.store.errNameAr
    if (!nameEn) nextErrors.shop_name_en = s.store.errNameEn

    const returnRaw = normalizeDigits(form.return_window_days).trim()
    const returnDays = Number(returnRaw)
    const returnValid =
      /^\d+$/.test(returnRaw) && Number.isSafeInteger(returnDays) && returnDays <= 3650
    if (!returnValid) nextErrors.return_window_days = s.store.errReturnWindow

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }

    setErrors({})
    setSaving(true)
    try {
      await saveSettings({
        shop_name_ar: nameAr,
        shop_name_en: nameEn,
        cashier_name: form.cashier_name.trim() || DEFAULT_CASHIER_NAME,
        shop_phone: form.shop_phone.trim(),
        tax_number: form.tax_number.trim(),
        shop_address_ar: form.shop_address_ar.trim(),
        shop_address_en: form.shop_address_en.trim(),
        timezone: form.timezone,
        return_window_days: String(returnDays),
      })
      await refreshSettings()
      toast.success(s.store.saved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.store.errGeneric))
    } finally {
      setSaving(false)
    }
  }

  const timezoneOptions = TIMEZONES.includes(form.timezone)
    ? TIMEZONES
    : [form.timezone, ...TIMEZONES]

  return (
    <Card className="p-4 sm:p-6">
      <CardHeader
        title={s.store.title}
        subtitle={s.store.subtitle}
        icon={<Store className="size-4" />}
      />
      <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-4 space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={s.store.nameAr}
            required
            htmlFor="store-name-ar"
            error={errors.shop_name_ar}
          >
            <Input
              id="store-name-ar"
              value={form.shop_name_ar}
              onChange={(event) => setField('shop_name_ar', event.target.value)}
              placeholder={s.store.nameArPlaceholder}
              invalid={Boolean(errors.shop_name_ar)}
              aria-required="true"
              autoComplete="off"
            />
          </Field>

          <Field
            label={s.store.nameEn}
            required
            htmlFor="store-name-en"
            error={errors.shop_name_en}
          >
            <Input
              id="store-name-en"
              dir="ltr"
              className="text-start"
              value={form.shop_name_en}
              onChange={(event) => setField('shop_name_en', event.target.value)}
              placeholder={s.store.nameEnPlaceholder}
              invalid={Boolean(errors.shop_name_en)}
              aria-required="true"
              autoComplete="off"
            />
          </Field>

          <Field label={s.store.cashierName} htmlFor="store-cashier">
            <Input
              id="store-cashier"
              value={form.cashier_name}
              maxLength={120}
              onChange={(event) => setField('cashier_name', event.target.value)}
              placeholder={s.store.cashierPlaceholder}
              autoComplete="off"
            />
          </Field>

          <Field label={s.store.phone} htmlFor="store-phone">
            <Input
              id="store-phone"
              type="tel"
              inputMode="tel"
              dir="ltr"
              className="text-start"
              value={form.shop_phone}
              onChange={(event) => setField('shop_phone', event.target.value)}
              placeholder={s.store.phonePlaceholder}
              autoComplete="off"
            />
          </Field>

          <Field label={s.store.taxNumber} htmlFor="store-tax-number">
            <Input
              id="store-tax-number"
              dir="ltr"
              className="num text-start"
              value={form.tax_number}
              maxLength={64}
              onChange={(event) => setField('tax_number', event.target.value)}
              placeholder={s.store.taxNumberPlaceholder}
              autoComplete="off"
            />
          </Field>

          <Field label={s.store.timezone} hint={s.store.timezoneHint} htmlFor="store-timezone">
            <Select
              id="store-timezone"
              value={form.timezone}
              onChange={(event) => setField('timezone', event.target.value)}
            >
              {timezoneOptions.map((timezone) => (
                <option key={timezone} value={timezone}>
                  {timezone}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={s.store.addressAr} htmlFor="store-address-ar">
            <Input
              id="store-address-ar"
              value={form.shop_address_ar}
              onChange={(event) => setField('shop_address_ar', event.target.value)}
              placeholder={s.store.addressPlaceholder}
              autoComplete="off"
            />
          </Field>

          <Field label={s.store.addressEn} htmlFor="store-address-en">
            <Input
              id="store-address-en"
              dir="ltr"
              className="text-start"
              value={form.shop_address_en}
              onChange={(event) => setField('shop_address_en', event.target.value)}
              placeholder={s.store.addressPlaceholder}
              autoComplete="off"
            />
          </Field>

          <Field
            label={s.store.returnWindowDays}
            hint={s.store.returnWindowHint}
            htmlFor="store-return-window"
            error={errors.return_window_days}
          >
            <Input
              id="store-return-window"
              inputMode="numeric"
              className="num"
              value={form.return_window_days}
              onChange={(event) => setField('return_window_days', event.target.value)}
              invalid={Boolean(errors.return_window_days)}
              autoComplete="off"
            />
          </Field>
        </div>

        <div className="flex justify-end border-t border-line pt-4">
          <Button type="submit" loading={saving}>
            {s.store.save}
          </Button>
        </div>
      </form>
    </Card>
  )
}

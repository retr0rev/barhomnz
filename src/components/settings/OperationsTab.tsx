/**
 * Settings → Operations tab: blind shift close, converted-price rounding
 * steps, reorder/dead-stock day settings, and cash denomination lists.
 * Saves only its own keys through `PUT /api/settings`.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import { Button, Card, CardHeader, Field, Input } from '../kit'
import { saveSettings, type ParsedSettingsV2, type SettingsMap } from '../../lib/api'
import { formatMoney, normalizeDigits, parseMoneyInput, toMajorInput } from '../../lib/format'
import { ToggleRow } from './ToggleRow'
import { settingsErrorMessage, type SettingsStrings } from './shared'

interface OperationsForm {
  blindShiftClose: boolean
  roundingStepTl: string
  roundingStepSyp: string
  reorderLeadDays: string
  reorderCoverDays: string
  deadStockDays: string
  cashDenomUsd: string
  cashDenomTl: string
  cashDenomSyp: string
}

type OperationsField = keyof OperationsForm
type OperationsErrors = Partial<Record<OperationsField, string>>

function rawOr(raw: SettingsMap | null, key: string, fallback: string): string {
  const value = raw?.[key]
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

function formFromSettings(settings: ParsedSettingsV2, raw: SettingsMap | null): OperationsForm {
  return {
    blindShiftClose: settings.blindShiftClose,
    roundingStepTl: toMajorInput(settings.roundingStepTl, 'TL'),
    roundingStepSyp: toMajorInput(settings.roundingStepSyp, 'SYP'),
    reorderLeadDays: String(settings.reorderLeadDays),
    reorderCoverDays: String(settings.reorderCoverDays),
    deadStockDays: String(settings.deadStockDays),
    cashDenomUsd: rawOr(raw, 'cash_denom_usd', settings.cashDenoms.USD.join(',')),
    cashDenomTl: rawOr(raw, 'cash_denom_tl', settings.cashDenoms.TL.join(',')),
    cashDenomSyp: rawOr(raw, 'cash_denom_syp', settings.cashDenoms.SYP.join(',')),
  }
}

function parseIntInRange(text: string, min: number, max: number): number | null {
  const raw = normalizeDigits(text ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

/** Parse a major-unit rounding step input into minor units (0 = off). */
function parseRoundingStep(text: string, code: 'TL' | 'SYP'): number | null {
  const raw = normalizeDigits(text ?? '').trim()
  if (raw === '') return null
  const minor = parseMoneyInput(raw, code)
  if (!Number.isFinite(minor) || !Number.isSafeInteger(minor) || minor < 0) return null
  return minor
}

/** Parse a comma-separated denomination list; returns normalized text or null. */
function parseDenomList(text: string): string | null {
  const parts = normalizeDigits(text ?? '')
    .split(',')
    .map((part) => part.trim())
  if (parts.length < 1 || parts.length > 30) return null
  const normalized: string[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const value = Number(part)
    if (!Number.isSafeInteger(value) || value < 1) return null
    normalized.push(String(value))
  }
  return normalized.join(',')
}

export function OperationsTab({
  settings,
  settingsRaw,
  refreshSettings,
}: {
  settings: ParsedSettingsV2
  settingsRaw: SettingsMap | null
  refreshSettings: () => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [form, setForm] = useState<OperationsForm>(() => formFromSettings(settings, settingsRaw))
  const [errors, setErrors] = useState<OperationsErrors>({})
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setForm(formFromSettings(settings, settingsRaw))
    setErrors({})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, settingsRaw])

  function setField<K extends OperationsField>(field: K, value: OperationsForm[K]) {
    setForm((prev) => ({ ...prev, [field]: value }))
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  const tlPreview = parseRoundingStep(form.roundingStepTl, 'TL')
  const sypPreview = parseRoundingStep(form.roundingStepSyp, 'SYP')

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const nextErrors: OperationsErrors = {}

    const stepTl = parseRoundingStep(form.roundingStepTl, 'TL')
    if (stepTl === null) nextErrors.roundingStepTl = s.operations.roundingErr
    const stepSyp = parseRoundingStep(form.roundingStepSyp, 'SYP')
    if (stepSyp === null) nextErrors.roundingStepSyp = s.operations.roundingErr

    const leadDays = parseIntInRange(form.reorderLeadDays, 0, 365)
    if (leadDays === null) nextErrors.reorderLeadDays = s.operations.errLeadDays
    const coverDays = parseIntInRange(form.reorderCoverDays, 0, 365)
    if (coverDays === null) nextErrors.reorderCoverDays = s.operations.errCoverDays
    const deadDays = parseIntInRange(form.deadStockDays, 1, 3650)
    if (deadDays === null) nextErrors.deadStockDays = s.operations.errDeadStockDays

    const denomUsd = parseDenomList(form.cashDenomUsd)
    if (denomUsd === null) nextErrors.cashDenomUsd = s.operations.denomErr
    const denomTl = parseDenomList(form.cashDenomTl)
    if (denomTl === null) nextErrors.cashDenomTl = s.operations.denomErr
    const denomSyp = parseDenomList(form.cashDenomSyp)
    if (denomSyp === null) nextErrors.cashDenomSyp = s.operations.denomErr

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (
      stepTl === null ||
      stepSyp === null ||
      leadDays === null ||
      coverDays === null ||
      deadDays === null ||
      denomUsd === null ||
      denomTl === null ||
      denomSyp === null
    ) {
      return
    }

    setErrors({})
    setSaving(true)
    try {
      await saveSettings({
        blind_shift_close: form.blindShiftClose ? '1' : '0',
        rounding_step_tl: String(stepTl),
        rounding_step_syp: String(stepSyp),
        reorder_lead_days: String(leadDays),
        reorder_cover_days: String(coverDays),
        dead_stock_days: String(deadDays),
        cash_denom_usd: denomUsd,
        cash_denom_tl: denomTl,
        cash_denom_syp: denomSyp,
      })
      await refreshSettings()
      toast.success(s.operations.saved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.operations.errGeneric))
    } finally {
      setSaving(false)
    }
  }

  const tlHint =
    tlPreview !== null && tlPreview > 0
      ? fill(s.operations.roundingPreview, { value: formatMoney(tlPreview, 'TL', lang) })
      : s.operations.roundingTlHint
  const sypHint =
    sypPreview !== null && sypPreview > 0
      ? fill(s.operations.roundingPreview, { value: formatMoney(sypPreview, 'SYP', lang) })
      : s.operations.roundingSypHint

  return (
    <Card className="p-5 sm:p-6">
      <CardHeader
        title={s.operations.title}
        subtitle={s.operations.subtitle}
        icon={<SlidersHorizontal className="size-5" />}
      />
      <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-5 space-y-5">
        <section className="space-y-3">
          <h4 className="text-[12.5px] font-semibold text-ink">{s.operations.shiftTitle}</h4>
          <ToggleRow
            label={s.operations.blindCloseLabel}
            hint={s.operations.blindCloseHint}
            checked={form.blindShiftClose}
            onChange={(next) => setField('blindShiftClose', next)}
            disabled={saving}
          />
        </section>

        <div className="border-t border-line" />

        <section className="space-y-3">
          <div>
            <h4 className="text-[12.5px] font-semibold text-ink">{s.operations.roundingTitle}</h4>
            <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
              {s.operations.roundingSubtitle}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={s.operations.roundingTlLabel}
              hint={tlHint}
              htmlFor="operations-rounding-tl"
              error={errors.roundingStepTl}
            >
              <Input
                id="operations-rounding-tl"
                inputMode="decimal"
                autoComplete="off"
                className="num"
                dir="ltr"
                value={form.roundingStepTl}
                onChange={(event) => setField('roundingStepTl', event.target.value)}
                invalid={Boolean(errors.roundingStepTl)}
                placeholder={s.operations.roundingTlPlaceholder}
                trailing={<span className="text-[12px] text-muted">₺</span>}
              />
            </Field>
            <Field
              label={s.operations.roundingSypLabel}
              hint={sypHint}
              htmlFor="operations-rounding-syp"
              error={errors.roundingStepSyp}
            >
              <Input
                id="operations-rounding-syp"
                inputMode="decimal"
                autoComplete="off"
                className="num"
                dir="ltr"
                value={form.roundingStepSyp}
                onChange={(event) => setField('roundingStepSyp', event.target.value)}
                invalid={Boolean(errors.roundingStepSyp)}
                placeholder={s.operations.roundingSypPlaceholder}
                trailing={<span className="text-[12px] text-muted">ل.س</span>}
              />
            </Field>
          </div>
        </section>

        <div className="border-t border-line" />

        <section className="space-y-3">
          <h4 className="text-[12.5px] font-semibold text-ink">{s.operations.reportsTitle}</h4>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field
              label={s.operations.leadDaysLabel}
              hint={s.operations.leadDaysHint}
              htmlFor="operations-lead-days"
              error={errors.reorderLeadDays}
            >
              <Input
                id="operations-lead-days"
                inputMode="numeric"
                autoComplete="off"
                className="num"
                value={form.reorderLeadDays}
                onChange={(event) => setField('reorderLeadDays', event.target.value)}
                invalid={Boolean(errors.reorderLeadDays)}
              />
            </Field>
            <Field
              label={s.operations.coverDaysLabel}
              hint={s.operations.coverDaysHint}
              htmlFor="operations-cover-days"
              error={errors.reorderCoverDays}
            >
              <Input
                id="operations-cover-days"
                inputMode="numeric"
                autoComplete="off"
                className="num"
                value={form.reorderCoverDays}
                onChange={(event) => setField('reorderCoverDays', event.target.value)}
                invalid={Boolean(errors.reorderCoverDays)}
              />
            </Field>
            <Field
              label={s.operations.deadStockDaysLabel}
              hint={s.operations.deadStockDaysHint}
              htmlFor="operations-dead-stock-days"
              error={errors.deadStockDays}
            >
              <Input
                id="operations-dead-stock-days"
                inputMode="numeric"
                autoComplete="off"
                className="num"
                value={form.deadStockDays}
                onChange={(event) => setField('deadStockDays', event.target.value)}
                invalid={Boolean(errors.deadStockDays)}
              />
            </Field>
          </div>
        </section>

        <div className="border-t border-line" />

        <section className="space-y-3">
          <div>
            <h4 className="text-[12.5px] font-semibold text-ink">{s.operations.denomsTitle}</h4>
            <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
              {s.operations.denomsSubtitle}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4">
            <Field
              label={s.operations.denomUsdLabel}
              hint={s.operations.denomUsdHint}
              htmlFor="operations-denom-usd"
              error={errors.cashDenomUsd}
            >
              <Input
                id="operations-denom-usd"
                dir="ltr"
                className="num text-start font-mono text-[12.5px]"
                autoComplete="off"
                value={form.cashDenomUsd}
                onChange={(event) => setField('cashDenomUsd', event.target.value)}
                invalid={Boolean(errors.cashDenomUsd)}
              />
            </Field>
            <Field
              label={s.operations.denomTlLabel}
              hint={s.operations.denomTlHint}
              htmlFor="operations-denom-tl"
              error={errors.cashDenomTl}
            >
              <Input
                id="operations-denom-tl"
                dir="ltr"
                className="num text-start font-mono text-[12.5px]"
                autoComplete="off"
                value={form.cashDenomTl}
                onChange={(event) => setField('cashDenomTl', event.target.value)}
                invalid={Boolean(errors.cashDenomTl)}
              />
            </Field>
            <Field
              label={s.operations.denomSypLabel}
              hint={s.operations.denomSypHint}
              htmlFor="operations-denom-syp"
              error={errors.cashDenomSyp}
            >
              <Input
                id="operations-denom-syp"
                dir="ltr"
                className="num text-start font-mono text-[12.5px]"
                autoComplete="off"
                value={form.cashDenomSyp}
                onChange={(event) => setField('cashDenomSyp', event.target.value)}
                invalid={Boolean(errors.cashDenomSyp)}
              />
            </Field>
          </div>
        </section>

        <div className="flex justify-end border-t border-line pt-4">
          <Button type="submit" loading={saving}>
            {s.operations.save}
          </Button>
        </div>
      </form>
    </Card>
  )
}

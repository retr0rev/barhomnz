/**
 * Shift chip + open/close dialogs (Task 9 UI half).
 *
 * This component is self-contained: it fetches `GET /api/shifts/current` and
 * `GET /api/rates` on mount, re-fetches after opening a shift, and applies
 * the close response directly (closing is immutable). Rendered in the top
 * bar via `<ShiftBar onShiftChange={…} />`.
 *
 * Refresh contract: the component does not expose an imperative refresh
 * method (no `useOpenShift()` hook). If the surrounding POS flow needs to
 * force a refresh (e.g. after a sale changes the shift), remount it with a
 * new React `key`; that re-runs the mount fetch.
 *
 * Builder note (expected-at-close limitation): while a shift is open,
 * `GET /api/shifts/current` carries `null` expected/variance buckets — the
 * real expectation is only computed server-side by the close handler over
 * posted sales/refunds (`spec §8.2`). The close dialog therefore shows the
 * `closeShiftNote` explainer, and expected/counted/variance appear only in
 * the result panel of the `POST /api/shifts/:id/close` response.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  MINOR_DIGITS,
  type CurrencyCode,
  type ShiftDto,
} from '../../shared/types'
import { useI18n } from '../i18n'
import { formatBusinessDate, formatMoneyMinor } from '../lib/format'
import { CLOSE_SHIFT_EVENT, setShiftOpen } from '../lib/shiftStatus'
import { Button, Icon, IconButton } from './ui'
import {
  ApiRequestError,
  closeShift as apiCloseShift,
  fetchCurrentShift,
  fetchRates,
  openShift as apiOpenShift,
  type RatesResponse,
} from '../lib/api'
import type { Messages } from '../i18n/en'

const CURRENCIES: readonly CurrencyCode[] = ['USD', 'TL', 'SYP']

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm tabular-nums text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

const FLOAT_LABEL_KEYS: Record<CurrencyCode, keyof Messages['shift']> = {
  USD: 'floatUsd',
  TL: 'floatTl',
  SYP: 'floatSyp',
}

type AmountTexts = Record<CurrencyCode, string>

/* ------------------------------------------------------------------ */
/* Exact decimal ↔ minor-unit helpers (shared with Settings)           */
/* ------------------------------------------------------------------ */
/*
 * These live here rather than in `shared/` or the i18n module because the
 * Task 9 plan keeps the shift/count inputs and the Settings rate inputs as
 * the only consumers; `SettingsPage` imports `isPositiveDecimalString`
 * from this module. All math is exact string/BigInt — no floats.
 */

export type DecimalParseReason = 'invalid' | 'digits' | 'range'

/** Raised by {@link parseDecimalToMinor}; `reason` picks the UI message. */
export class DecimalParseError extends Error {
  readonly reason: DecimalParseReason

  constructor(reason: DecimalParseReason, message: string) {
    super(message)
    this.name = 'DecimalParseError'
    this.reason = reason
  }
}

/** Same grammar as `shared/money.ts` / `shared/validation.ts` (non-negative). */
const DECIMAL_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/

/**
 * Parse a decimal text amount into integer minor units without floats.
 * `parseDecimalToMinor('123.4', 2)` → `12340`; SYP (`minorDigits` 0)
 * rejects any fractional part. Throws {@link DecimalParseError} on bad input.
 */
export function parseDecimalToMinor(text: string, minorDigits: number): number {
  const trimmed = text.trim()
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new DecimalParseError('invalid', `Invalid decimal amount: "${text}"`)
  }

  const dot = trimmed.indexOf('.')
  const whole = dot === -1 ? trimmed : trimmed.slice(0, dot)
  const fraction = dot === -1 ? '' : trimmed.slice(dot + 1)
  if (fraction.length > minorDigits) {
    throw new DecimalParseError(
      'digits',
      `At most ${minorDigits} decimal places are allowed: "${text}"`,
    )
  }

  const digits = `${whole || '0'}${fraction.padEnd(minorDigits, '0')}`
  const minor = BigInt(digits)
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DecimalParseError('range', `Amount is too large: "${text}"`)
  }
  return Number(minor)
}

/** Render integer minor units as canonical decimal text (no grouping). */
export function minorToDecimalText(minor: number, minorDigits: number): string {
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError(`minor must be a safe integer, got ${minor}`)
  }
  const negative = minor < 0
  const absolute = BigInt(Math.abs(minor))
  const scale = 10n ** BigInt(minorDigits)
  const whole = absolute / scale
  const remainder = absolute % scale
  const fraction =
    minorDigits > 0 ? `.${remainder.toString().padStart(minorDigits, '0')}` : ''
  return `${negative ? '-' : ''}${whole.toString()}${fraction}`
}

/** Positive canonical decimal string (used for FX rates, not minor money). */
export function isPositiveDecimalString(text: string): boolean {
  const trimmed = text.trim()
  return DECIMAL_PATTERN.test(trimmed) && /[1-9]/.test(trimmed)
}

function zeroTexts(): AmountTexts {
  return {
    USD: minorToDecimalText(0, MINOR_DIGITS.USD),
    TL: minorToDecimalText(0, MINOR_DIGITS.TL),
    SYP: minorToDecimalText(0, MINOR_DIGITS.SYP),
  }
}

export interface ShiftBarProps {
  /** Fired after an open (`true`) or close (`false`) succeeds. */
  onShiftChange?: (open: boolean) => void
}

type DialogMode = 'open' | 'close'

export function ShiftBar({ onShiftChange }: ShiftBarProps) {
  const { t, lang } = useI18n()
  // NOTE: do NOT spread t.settings/t.shift into a fresh object here and
  // list it as a useCallback dep — a new identity every render re-fires
  // the mount effect, whose setLoading() re-render loops forever
  // (fetch /api/shifts/current + /api/rates per iteration). Depend on
  // the stable catalog object `t` (memoized by the i18n provider)
  // instead; `strings` below is render-only convenience.
  const strings = { ...t.settings, ...t.shift }

  const [shift, setShift] = useState<ShiftDto | null>(null)
  const [rates, setRates] = useState<RatesResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [dialog, setDialog] = useState<DialogMode | null>(null)
  const [floats, setFloats] = useState<AmountTexts>(zeroTexts)
  const [countedCash, setCountedCash] = useState<AmountTexts>(zeroTexts)
  const [countedShamCash, setCountedShamCash] = useState<AmountTexts>(zeroTexts)
  const [notes, setNotes] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [closeResult, setCloseResult] = useState<ShiftDto | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const [current, rateResponse] = await Promise.all([
        fetchCurrentShift(),
        fetchRates(),
      ])
      setShift(current.open)
      // Publish to the shell-wide store so the exit guard sees the same fact.
      setShiftOpen(current.open !== null && current.open !== undefined)
      setRates(rateResponse)
    } catch {
      setLoadError(strings.errLoad)
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  // External "close the shift" requests (exit guard, keyboard shortcuts):
  // surface the same dialog the chip opens instead of silently ignoring it.
  const shiftRef = useRef(shift)
  useEffect(() => {
    shiftRef.current = shift
  }, [shift])
  useEffect(() => {
    const onCloseShiftRequest = () => {
      if (shiftRef.current) openDialog('close')
      else openDialog('open')
    }
    window.addEventListener(CLOSE_SHIFT_EVENT, onCloseShiftRequest)
    return () => window.removeEventListener(CLOSE_SHIFT_EVENT, onCloseShiftRequest)
  }, [])

  function openDialog(mode: DialogMode) {
    setDialog(mode)
    setFormError(null)
    setCloseResult(null)
    setNotes('')
    setFloats(zeroTexts())
    setCountedCash(zeroTexts())
    setCountedShamCash(zeroTexts())
  }

  function closeDialog() {
    if (submitting) return
    setDialog(null)
    setCloseResult(null)
    setFormError(null)
  }

  /** Parse a three-currency text form, surfacing the first failure inline. */
  function parseAmounts(texts: AmountTexts): Record<CurrencyCode, number> | null {
    const parsed: Record<CurrencyCode, number> = { USD: 0, TL: 0, SYP: 0 }
    try {
      for (const currency of CURRENCIES) {
        parsed[currency] = parseDecimalToMinor(texts[currency], MINOR_DIGITS[currency])
      }
      return parsed
    } catch (error) {
      if (error instanceof DecimalParseError && error.reason === 'digits') {
        setFormError(strings.errDecimals)
      } else {
        setFormError(strings.errNumber)
      }
      return null
    }
  }

  async function handleOpenSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return

    const floatMinor = parseAmounts(floats)
    if (!floatMinor) return

    setSubmitting(true)
    setFormError(null)
    try {
      await apiOpenShift(floatMinor)
      setShiftOpen(true)
      setDialog(null)
      onShiftChange?.(true)
      await load()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'SHIFT_ALREADY_OPEN') {
        setFormError(strings.errAlreadyOpen)
        await load()
      } else {
        setFormError(strings.errOpen)
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleCloseSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || !shift) return

    const cash = parseAmounts(countedCash)
    if (!cash) return
    const shamCash = parseAmounts(countedShamCash)
    if (!shamCash) return

    setSubmitting(true)
    setFormError(null)
    try {
      const result = await apiCloseShift(shift.id, {
        countedCash: cash,
        countedShamCash: shamCash,
        notes: notes.trim() || undefined,
      })
      // Close is immutable and the response is authoritative; reflect the
      // closed chip locally instead of re-fetching (a refetch would flicker
      // the dialog behind a loading chip, or hide the summary on failure).
      setCloseResult(result)
      setShift(null)
      setShiftOpen(false)
      onShiftChange?.(false)
    } catch {
      setFormError(strings.errClose)
    } finally {
      setSubmitting(false)
    }
  }

  function ratesLine() {
    const parts: string[] = []
    if (rates?.rates.TL) parts.push(`TL ${rates.rates.TL.unitsPerUsd}`)
    if (rates?.rates.SYP) parts.push(`SYP ${rates.rates.SYP.unitsPerUsd}`)
    return (
      <p className="text-xs tabular-nums text-slate-500">
        {strings.currentRate}: {parts.length > 0 ? parts.join(', ') : strings.noRate}
      </p>
    )
  }

  function currencyFields(
    idPrefix: string,
    texts: AmountTexts,
    onChange: (next: AmountTexts) => void,
    labelFor: (currency: CurrencyCode) => string,
  ) {
    return (
      <div className="space-y-2">
        {CURRENCIES.map((currency) => (
          <label key={currency} className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-600">{labelFor(currency)}</span>
            <input
              id={`${idPrefix}-${currency}`}
              inputMode="decimal"
              autoComplete="off"
              value={texts[currency]}
              onChange={(event) => onChange({ ...texts, [currency]: event.target.value })}
              className={INPUT_CLASS}
            />
          </label>
        ))}
      </div>
    )
  }

  function renderResult(result: ShiftDto) {
    return (
      <div className="space-y-4">
        <p className="text-sm font-semibold text-ink">{strings.closedSummary}</p>
        <div className="space-y-3">
          {result.currencyTotals.map((total) => (
            <div key={total.currency} className="rounded-lg border border-border p-3">
              <p className="text-xs font-semibold text-slate-600">{total.currency}</p>
              <dl className="mt-2 space-y-1 text-xs">
                {(
                  [
                    {
                      label: strings.cashLabel,
                      expected: total.expectedCashMinor,
                      counted: total.countedCashMinor,
                      variance: total.varianceCashMinor,
                    },
                    {
                      label: strings.shamcashLabel,
                      expected: total.expectedShamCashMinor,
                      counted: total.countedShamCashMinor,
                      variance: total.varianceShamCashMinor,
                    },
                  ] as const
                ).map((row) => (
                  <div key={row.label} className="grid grid-cols-2 gap-x-3 sm:grid-cols-4">
                    <dt className="font-medium text-slate-500">{row.label}</dt>
                    <dd className="tabular-nums text-slate-600">
                      {strings.expected}: {formatMoneyMinor(row.expected ?? 0, total.currency, lang)}
                    </dd>
                    <dd className="tabular-nums text-slate-600">
                      {strings.counted}: {formatMoneyMinor(row.counted ?? 0, total.currency, lang)}
                    </dd>
                    <dd
                      className={`tabular-nums font-medium ${
                        (row.variance ?? 0) < 0 ? 'text-rose-600' : 'text-emerald-700'
                      }`}
                    >
                      {strings.variance}: {formatMoneyMinor(row.variance ?? 0, total.currency, lang)}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        <div className="flex justify-end border-t border-border pt-3">
          <Button onClick={closeDialog}>{strings.done}</Button>
        </div>
      </div>
    )
  }

  function renderDialog() {
    const title = dialog === 'open' ? strings.openTitle : strings.closeTitle
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[2px]"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeDialog()
        }}
      >
        <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop animate-dialog-in">
          <div className="flex items-start justify-between gap-3">
            <h2 className="text-base font-semibold text-ink">{title}</h2>
            <IconButton aria-label={strings.cancel} onClick={closeDialog} disabled={submitting}>
              <Icon name="close" className="h-4 w-4" />
            </IconButton>
          </div>

          {dialog === 'open' ? (
            <form onSubmit={(event) => void handleOpenSubmit(event)} className="space-y-4">
              {ratesLine()}
              {currencyFields(
                'shift-float',
                floats,
                setFloats,
                (currency) => strings[FLOAT_LABEL_KEYS[currency]],
              )}
              {formError ? (
                <p role="alert" className="text-sm text-rose-600">
                  {formError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
                <Button variant="secondary" onClick={closeDialog} disabled={submitting}>
                  {strings.cancel}
                </Button>
                <Button type="submit" disabled={submitting}>
                  {strings.submitOpen}
                </Button>
              </div>
            </form>
          ) : closeResult ? (
            renderResult(closeResult)
          ) : (
            <form onSubmit={(event) => void handleCloseSubmit(event)} className="space-y-4">
              {ratesLine()}
              {currencyFields(
                'shift-cash',
                countedCash,
                setCountedCash,
                (currency) => `${strings.countedCash} — ${currency}`,
              )}
              {currencyFields(
                'shift-sham',
                countedShamCash,
                setCountedShamCash,
                (currency) => `${strings.countedShamCash} — ${currency}`,
              )}
              <div className="space-y-1.5">
                <label htmlFor="shift-notes" className="text-xs font-medium text-slate-600">
                  {strings.notes}
                </label>
                <textarea
                  id="shift-notes"
                  rows={2}
                  maxLength={1000}
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder={strings.notesPlaceholder}
                  className={INPUT_CLASS}
                />
              </div>
              <p className="text-xs text-slate-500">{strings.closeShiftNote}</p>
              <p className="text-xs text-slate-500">{strings.expensesNote}</p>
              {formError ? (
                <p role="alert" className="text-sm text-rose-600">
                  {formError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
                <Button variant="secondary" onClick={closeDialog} disabled={submitting}>
                  {strings.cancel}
                </Button>
                <Button type="submit" disabled={submitting}>
                  {strings.submitClose}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <span className="inline-flex items-center rounded-full border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-slate-400">
        …
      </span>
    )
  }

  if (loadError) {
    return (
      <span
        role="alert"
        className="inline-flex items-center gap-2 rounded-full border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700"
      >
        {loadError}
        <button
          type="button"
          onClick={() => void load()}
          className="font-semibold underline underline-offset-2"
        >
          {strings.retry}
        </button>
      </span>
    )
  }

  return (
    <>
      {shift ? (
        <span className="inline-flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-600/20">
            <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
            {t.topbar.shiftOpen}
            <span className="font-normal opacity-75">
              ({formatBusinessDate(shift.businessDate, lang)})
            </span>
          </span>
          <Button
            variant="secondary"
            className="min-h-9 px-2.5 py-2 text-xs"
            onClick={() => openDialog('close')}
          >
            {t.topbar.closeShift}
          </Button>
        </span>
      ) : (
        <span className="inline-flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-600/20">
            <span className="h-2 w-2 rounded-full bg-amber-400" aria-hidden="true" />
            {t.topbar.shiftClosed}
          </span>
          <Button
            variant="secondary"
            className="min-h-9 px-2.5 py-2 text-xs"
            onClick={() => openDialog('open')}
          >
            {t.topbar.openShift}
          </Button>
        </span>
      )}
      {dialog ? renderDialog() : null}
    </>
  )
}

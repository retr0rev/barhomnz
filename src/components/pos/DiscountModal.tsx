/**
 * Invoice discount modal (Barhomnz 2.0 POS).
 *
 * Supports a percentage or a fixed amount in the payment currency with a
 * live preview computed by `saleCalc` (the same pricing rules the server
 * applies). The stored `DiscountState` is `{kind:'percent',percent}`,
 * `{kind:'amount',minor}` or `null` (no discount).
 */
import { useEffect, useMemo, useState } from 'react'
import { BadgePercent, Trash2 } from 'lucide-react'
import type { CurrencyCode } from '../../../shared/types'
import type { PromotionRule } from '../../../shared/promotions'
import type { RateInput } from '../../lib/rates'
import type { SaleCalcLineInput } from '../../lib/saleCalc'
import {
  calcTotalsSafe,
  computeDiscountTotalMinor,
  type DiscountState,
} from '../../lib/cartV2'
import { CURRENCY_META } from '../../lib/constants'
import { cn } from '../../lib/cn'
import {
  formatMoney,
  formatPercentBp,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import posStrings from '../../i18n/v2/pos'
import { Button } from '../kit/Button'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Segmented } from '../kit/Segmented'

type DiscountKind = 'percent' | 'amount'

export interface DiscountModalProps {
  open: boolean
  onClose: () => void
  /** Priced cart lines for the live preview (unpriced lines count as 0). */
  calcLines: SaleCalcLineInput[]
  currency: CurrencyCode
  rate: RateInput
  taxRateBp: number
  taxInclusive: boolean
  grossTotalMinor: number
  discount: DiscountState
  onApply: (next: DiscountState) => void
  /** Active promotion rules so the preview includes automatic promo discounts. */
  promotions?: PromotionRule[]
}

export function DiscountModal({
  open,
  onClose,
  calcLines,
  currency,
  rate,
  taxRateBp,
  taxInclusive,
  grossTotalMinor,
  discount,
  onApply,
  promotions = [],
}: DiscountModalProps) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const [kind, setKind] = useState<DiscountKind>('percent')
  const [percentStr, setPercentStr] = useState('')
  const [amountStr, setAmountStr] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setKind(discount?.kind ?? 'percent')
    setPercentStr(
      discount?.kind === 'percent' && discount.percent > 0 ? String(discount.percent) : '',
    )
    setAmountStr(
      discount?.kind === 'amount' && discount.minor > 0
        ? toMajorInput(discount.minor, currency)
        : '',
    )
    setError(null)
  }, [open, discount, currency])

  const parsedPercent = (() => {
    const raw = normalizeDigits(percentStr).replace(',', '.').trim()
    if (!raw) return 0
    const value = Number(raw)
    return Number.isFinite(value) ? value : Number.NaN
  })()
  const percentValue = Number.isFinite(parsedPercent)
    ? Math.min(100, Math.max(0, parsedPercent))
    : 0
  const amountMinor = parseMoneyInput(amountStr, currency)

  const previewDiscount =
    kind === 'percent'
      ? computeDiscountTotalMinor({ kind: 'percent', percent: percentValue }, grossTotalMinor)
      : Number.isFinite(amountMinor)
        ? computeDiscountTotalMinor({ kind: 'amount', minor: amountMinor }, grossTotalMinor)
        : 0

  const previewTotals = useMemo(
    () =>
      calcTotalsSafe(calcLines, {
        currency,
        rate,
        discountTotalMinor: previewDiscount,
        promotions,
        taxRateBp,
        taxInclusive,
      }),
    [calcLines, currency, rate, previewDiscount, promotions, taxRateBp, taxInclusive],
  )
  const previewPromoDiscount = previewTotals.promoDiscountPaymentMinor ?? 0
  const previewTotalDiscount = previewTotals.discountPaymentMinor

  const symbol = CURRENCY_META[currency].symbol

  const apply = () => {
    if (kind === 'percent') {
      const raw = normalizeDigits(percentStr).replace(',', '.').trim()
      const value = Number(raw)
      if (!raw || !Number.isFinite(value) || value < 0 || value >= 100) {
        setError(s.discount.percentError)
        return
      }
      onApply(value > 0 ? { kind: 'percent', percent: value } : null)
      onClose()
      return
    }
    if (amountStr.trim() === '') {
      onApply(null)
      onClose()
      return
    }
    if (!Number.isFinite(amountMinor) || amountMinor < 0) {
      setError(s.discount.amountError)
      return
    }
    if (amountMinor > grossTotalMinor) {
      setError(s.discount.amountExceedsError)
      return
    }
    onApply(amountMinor > 0 ? { kind: 'amount', minor: amountMinor } : null)
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={s.discount.title}
      description={s.discount.description}
      icon={<BadgePercent className="size-4" />}
      size="sm"
      footer={
        <>
          {discount !== null ? (
            <Button
              variant="secondary"
              icon={<Trash2 className="size-4" />}
              onClick={() => {
                onApply(null)
                onClose()
              }}
              className="me-auto text-danger hover:border-danger/30 hover:bg-danger-soft"
            >
              {s.discount.remove}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={onClose}>
            {s.common.cancel}
          </Button>
          <Button onClick={apply}>{s.discount.apply}</Button>
        </>
      }
    >
      <div className="space-y-4">
        <Segmented
          fullWidth
          options={[
            { value: 'percent', label: s.discount.percentOption },
            { value: 'amount', label: s.discount.amountOption },
          ]}
          value={kind}
          onChange={(value) => {
            setKind(value as DiscountKind)
            setError(null)
          }}
        />
        {kind === 'percent' ? (
          <div className="space-y-3">
            <Field label={s.discount.percentLabel} error={error}>
              <Input
                autoFocus
                data-autofocus
                inputMode="decimal"
                value={percentStr}
                onChange={(e) => {
                  setPercentStr(e.target.value)
                  setError(null)
                }}
                placeholder={s.discount.percentPlaceholder}
                trailing={
                  <span className="text-xs font-medium text-muted">
                    {s.discount.percentSuffix}
                  </span>
                }
                className="num h-12 text-base font-semibold"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') apply()
                }}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              {[5, 10, 15, 20].map((p) => (
                <Button
                  key={p}
                  size="sm"
                  variant={kind === 'percent' && percentStr.trim() !== '' && percentValue === p ? 'primary' : 'secondary'}
                  onClick={() => {
                    setPercentStr(String(p))
                    setError(null)
                  }}
                >
                  {p}%
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <Field
            label={s.discount.amountLabel}
            hint={fill(s.discount.amountMaxHint, {
              amount: formatMoney(grossTotalMinor, currency, lang),
            })}
            error={error}
          >
            <Input
              autoFocus
              data-autofocus
              inputMode="decimal"
              value={amountStr}
              onChange={(e) => {
                setAmountStr(e.target.value)
                setError(null)
              }}
              placeholder={s.discount.amountPlaceholder}
              trailing={<span className="text-xs font-medium text-muted">{symbol}</span>}
              className="num h-12 text-base font-semibold"
              onKeyDown={(e) => {
                if (e.key === 'Enter') apply()
              }}
            />
          </Field>
        )}

        <div className="space-y-2 rounded-control border border-line bg-surface-2 p-4 text-xs">
          <div className="flex items-center justify-between text-muted">
            <span>{s.discount.itemsTotal}</span>
            <span className="num">{formatMoney(grossTotalMinor, currency, lang)}</span>
          </div>
          <div
            className={cn(
              'flex items-center justify-between',
              previewTotalDiscount > 0 ? 'text-danger' : 'text-muted',
            )}
          >
            <span>
              {s.discount.discountLabel}{' '}
              {kind === 'percent' && percentValue > 0
                ? `(${formatPercentBp(Math.round(percentValue * 100), 1, lang)})`
                : ''}
            </span>
            <span className="num">{formatMoney(-previewTotalDiscount, currency, lang)}</span>
          </div>
          {previewPromoDiscount > 0 ? (
            <div className="flex items-center justify-between ps-4 text-accent">
              <span>{s.cart.promoDiscountRow}</span>
              <span className="num">{formatMoney(-previewPromoDiscount, currency, lang)}</span>
            </div>
          ) : null}
          {previewTotals.taxPaymentMinor > 0 ? (
            <div className="flex items-center justify-between text-muted">
              <span>
                {s.discount.taxLabel}
                {taxInclusive ? (
                  <span className="ms-1 text-muted">
                    {s.cart.taxInclusiveTag}
                  </span>
                ) : null}
              </span>
              <span className="num">
                {formatMoney(previewTotals.taxPaymentMinor, currency, lang)}
              </span>
            </div>
          ) : null}
          <div className="flex items-center justify-between border-t border-line pt-2 font-semibold text-ink">
            <span>{s.discount.afterDiscount}</span>
            <span className="num font-display text-base">
              {formatMoney(previewTotals.totalDueMinor, currency, lang)}
            </span>
          </div>
          {currency !== 'USD' &&
          previewTotals.currency === currency &&
          previewTotalDiscount > 0 ? (
            <p className="text-end text-xs text-muted">
              {fill(s.discount.usdEquivDiscount, {
                amount: formatMoney(previewTotals.discountUsdCents, 'USD', lang),
              })}
            </p>
          ) : null}
        </div>
      </div>
    </Modal>
  )
}

export default DiscountModal

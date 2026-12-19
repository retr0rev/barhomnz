/**
 * Sales page (Barhomnz 2.0) — invoice history, detail drawer and
 * return flow.
 *
 * Layout/UX follows Raseed's SalesPage, adapted to Barhomnz's v2 API:
 *  - list filters via `salesApi.list({ query, status, days })`
 *  - detail = `salesApi.get(id)` + `refundsApi.list({ saleId })`
 *  - returns are entered in BASE units (piece / kg) and previewed with the
 *    exact backend allocation rule (`src/lib/returnsPreview.ts`)
 *  - refund submission via `refundsApi.create` with v2 fields
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  Check,
  CircleCheck,
  Download,
  Eye,
  History,
  MessageSquare,
  Printer,
  ReceiptText,
  RotateCcw,
  Search,
  TriangleAlert,
  Wallet,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ReturnReason, SaleLineDto } from '../../shared/types'
import {
  ApiRequestError,
  exportCsvUrl,
  newClientRequestId,
  refundsApi,
  salesApi,
  type RefundCreateInput,
  type RefundDtoV2,
  type RefundMethod,
  type SaleDtoV2,
  type SalePaymentDto,
  type SaleState,
} from '../lib/api'
import {
  CURRENCY_META,
  PAYMENT_ICONS,
  PAYMENT_METHOD_SHORT_LABELS,
  REFUND_METHODS,
  REFUND_METHOD_LABELS,
  SALE_PAYMENT_METHOD_LABELS,
  SALE_STATE_LABELS,
  SALE_STATE_TONES,
  UNIT_LABELS,
  type Bi,
} from '../lib/constants'
import {
  formatDateTime,
  formatItemCount,
  formatMoney,
  formatNumber,
  formatPercentBp,
  formatQty,
  normalizeDigits,
} from '../lib/format'
import { useDebouncedValue, useLoad } from '../lib/hooks'
import { navigate } from '../lib/router'
import { cn } from '../lib/cn'
import { saveUrl } from '../lib/download'
import { computeReturnPreview, computeReturnableLines } from '../lib/returnsPreview'
import { hasPermission } from '../lib/permissions'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { fill, tr } from '../i18n/v2/tr'
import salesStrings, { type SalesStrings } from '../i18n/v2/sales'
import { useAppStore } from '../store/useAppStore'
import { Badge } from '../components/kit/Badge'
import { Button } from '../components/kit/Button'
import { Card } from '../components/kit/Card'
import { Drawer } from '../components/kit/Drawer'
import { EmptyState } from '../components/kit/EmptyState'
import { Field } from '../components/kit/Field'
import { Input } from '../components/kit/Input'
import { Modal } from '../components/kit/Modal'
import { PageHeader } from '../components/kit/PageHeader'
import { Segmented, type SegmentOption } from '../components/kit/Segmented'
import { Select } from '../components/kit/Select'
import { Skeleton } from '../components/kit/Skeleton'
import { Switch } from '../components/kit/Switch'
import { Textarea } from '../components/kit/Textarea'
import { ReceiptModal } from '../components/ReceiptView'
import {
  ManagerApprovalModal,
  type ManagerApprovalValue,
} from '../components/ManagerApprovalModal'

type PeriodValue = '1' | '7' | '30' | '0'
type StatusFilter = 'all' | SaleState

interface SaleDetailState {
  sale: SaleDtoV2
  refunds: RefundDtoV2[]
}

const PERIOD_DAYS: Record<PeriodValue, number> = {
  '1': 1,
  '7': 7,
  '30': 30,
  '0': 0,
}

const RETURN_FORM_ID = 'return-sale-form'

/** Refund methods offered in the return modal (store credit is not supported). */
const RETURN_REFUND_METHODS = REFUND_METHODS.filter((method) => method !== 'credit')

/* ------------------------------------------------------------------ */
/* Small pure helpers                                                  */
/* ------------------------------------------------------------------ */

function errorMessage(err: unknown, fallback = ''): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return fallback
}

function returnErrorMessage(err: unknown, s: SalesStrings): string {
  if (err instanceof ApiRequestError) {
    switch (err.code) {
      case 'ALREADY_REFUNDED':
        return s.errAlreadyRefunded
      case 'RETURN_QTY_EXCEEDS':
        return s.errQtyExceeds
      case 'RETURN_WINDOW_EXPIRED':
        return s.errWindowExpired
      case 'NO_OPEN_SHIFT':
        return s.errNoOpenShift
      case 'SHAMCASH_REFUND_NOT_CONFIRMED':
        return s.shamcashRequired
      case 'INVALID_RETURN_LINES':
        return s.errInvalidLines
      case 'APPROVAL_REQUIRED':
        return s.approvalRequired
      case 'APPROVAL_INVALID':
        return s.approvalInvalid
      case 'NETWORK_ERROR':
        return s.errNetwork
      default:
        return err.message || s.errGeneric
    }
  }
  return errorMessage(err, s.errGeneric)
}

function localizedName(
  nameAr: string | null | undefined,
  nameEn: string | null | undefined,
  sku: string | null | undefined,
  lang: Lang,
): string {
  const ar = nameAr?.trim()
  const en = nameEn?.trim()
  const primary = lang === 'ar' ? ar || en : en || ar
  return primary || sku?.trim() || '—'
}

function localizedBi(pair: Bi | undefined, fallback: string, lang: Lang): string {
  return pair ? tr(pair, lang) : fallback
}

function saleRefundState(sale: SaleDtoV2): SaleState {
  return sale.refundState ?? (sale.status === 'refunded' ? 'refunded' : 'completed')
}

function saleCashierName(sale: SaleDtoV2, fallback: string): string {
  const actor = (sale as unknown as { actor?: unknown }).actor
  const actorText = typeof actor === 'string' ? actor.trim() : ''
  const cashierText = sale.cashier?.trim() ?? ''
  return cashierText || actorText || fallback.trim() || '—'
}

function refundMethodOf(refund: RefundDtoV2): RefundMethod {
  return refund.refundMethod ?? refund.paymentMethod
}

function reasonEnumLabel(reason: string | null | undefined, s: SalesStrings): string | null {
  switch (reason) {
    case 'defective':
      return s.reasonDefective
    case 'wrong_item':
      return s.reasonWrongItem
    case 'changed_mind':
      return s.reasonChangedMind
    case 'other':
      return s.reasonOther
    default: {
      const text = reason?.trim()
      return text ? text : null
    }
  }
}

function baseUnitLabelFor(unit: string | null | undefined, s: SalesStrings): string {
  return unit === 'kg' ? s.baseUnitKg : s.baseUnitPiece
}

/** Parse a base-unit return quantity input: integer ≥ 0; invalid → null. */
function parseBaseQtyInput(raw: string): number | null {
  const normalized = normalizeDigits(raw ?? '').trim()
  if (normalized === '') return 0
  if (!/^\d+$/.test(normalized)) return null
  const value = Number(normalized)
  return Number.isSafeInteger(value) ? value : null
}

/** Render a `{no}` template with the invoice number isolated LTR. */
function InvoiceNoText({ template, value }: { template: string; value: string }) {
  const parts = template.split('{no}')
  return (
    <>
      {parts[0]}
      <span className="bidi-ltr num font-medium text-ink">{value}</span>
      {parts.slice(1).join('{no}')}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Presentational helpers                                              */
/* ------------------------------------------------------------------ */

function TotalRow({
  label,
  value,
  mutedValue = false,
}: {
  label: ReactNode
  value: string
  mutedValue?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted">{label}</span>
      <span className={cn('num font-medium', mutedValue ? 'text-muted' : 'text-ink')}>{value}</span>
    </div>
  )
}

function MetaItem({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] leading-4 text-muted">{label}</p>
      <div className="mt-0.5 break-words text-[12.5px] font-medium leading-5 text-ink">
        {value}
      </div>
    </div>
  )
}

function SectionTitle({
  icon,
  title,
  count,
}: {
  icon: ReactNode
  title: string
  count?: string
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-1">
      <h3 className="flex items-center gap-2 font-display text-[13.5px] font-semibold text-ink">
        <span className="text-brand" aria-hidden="true">
          {icon}
        </span>
        {title}
      </h3>
      {count ? (
        <span className="num rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[10.5px] font-medium leading-5 text-muted">
          {count}
        </span>
      ) : null}
    </div>
  )
}

function SummaryCount({
  label,
  value,
  icon,
  tone,
  title,
  lang,
}: {
  label: string
  value: number
  icon: ReactNode
  tone: 'brand' | 'success' | 'warning'
  title?: string
  lang: Lang
}) {
  const toneClass =
    tone === 'brand'
      ? 'bg-brand-soft text-brand'
      : tone === 'success'
        ? 'bg-success-soft text-success'
        : 'bg-warning-soft text-warning'
  return (
    <div
      title={title}
      className="flex items-center gap-3 rounded-[18px] border border-line bg-surface px-4 py-3.5 shadow-soft"
    >
      <span
        className={cn('flex size-10 shrink-0 items-center justify-center rounded-2xl', toneClass)}
        aria-hidden="true"
      >
        {icon}
      </span>
      <div className="min-w-0">
        <p className="text-[11.5px] font-medium leading-4 text-muted">{label}</p>
        <p className="num font-display text-[20px] font-semibold leading-7 text-ink">
          {formatNumber(value, 0, 0, lang)}
        </p>
      </div>
    </div>
  )
}

function SalesTableSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="divide-y divide-line">
      {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
        <div key={i} className="flex items-center gap-5 px-5 py-4">
          <Skeleton className="h-3.5 w-24 shrink-0" />
          <Skeleton className="hidden h-3.5 w-28 shrink-0 sm:block" />
          <Skeleton className="hidden h-3.5 w-16 shrink-0 lg:block" />
          <Skeleton className="hidden h-6 w-24 shrink-0 rounded-full xl:block" />
          <Skeleton className="hidden h-6 w-20 shrink-0 rounded-full sm:block" />
          <Skeleton className="ms-auto h-3.5 w-16 shrink-0" />
          <Skeleton className="h-8 w-24 shrink-0" />
        </div>
      ))}
    </div>
  )
}

function DetailSkeleton({ label }: { label: string }) {
  return (
    <div className="space-y-4" role="status" aria-label={label}>
      <Skeleton className="h-[148px] rounded-[20px]" />
      <div className="space-y-2">
        <Skeleton className="h-3.5 w-24" />
        <Skeleton className="h-[76px] rounded-[18px]" />
        <Skeleton className="h-[76px] rounded-[18px]" />
      </div>
      <Skeleton className="h-[190px] rounded-[20px]" />
      <div className="space-y-2">
        <Skeleton className="h-3.5 w-24" />
        <Skeleton className="h-[58px] rounded-[18px]" />
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Detail drawer content                                               */
/* ------------------------------------------------------------------ */

function SaleDetailContent({
  sale,
  refunds,
  lang,
  s,
  cashierFallback,
}: {
  sale: SaleDtoV2
  refunds: RefundDtoV2[]
  lang: Lang
  s: SalesStrings
  cashierFallback: string
}) {
  const code = sale.paymentCurrency
  const currencyMeta = CURRENCY_META[code] ?? CURRENCY_META.USD
  const state = saleRefundState(sale)
  const cashier = saleCashierName(sale, cashierFallback)
  const lines = sale.lines ?? []
  // `SaleDtoV2` intersects the shared and client payment shapes; read the
  // client shape so the v3 optional row fields (currency, *InvoiceMinor) type.
  const payments = (sale.payments ?? []) as SalePaymentDto[]
  const taxPaymentMinor = sale.taxPaymentMinor ?? 0
  const discountPaymentMinor = sale.discountPaymentMinor
  const subtotalExTaxMinor = Math.max(taxPaymentMinor > 0 ? sale.convertedSubtotalMinor - taxPaymentMinor : sale.totalDueMinor + discountPaymentMinor, 0)
  const promoDiscountMinor = sale.promoDiscountPaymentMinor ?? 0
  const promoDiscountUsdCents = sale.promoDiscountUsdCents ?? 0
  const appliedPromotions = sale.appliedPromotions ?? []
  const hasPromoDiscount = promoDiscountMinor > 0 || promoDiscountUsdCents > 0
  const hasMixedPaymentCurrencies = payments.some((payment) => (payment.currency ?? code) !== code)

  let paidTotalMinor = 0
  let changeDueMinor = 0
  if (payments.length > 0) {
    for (const payment of payments) {
      const rowCurrency = payment.currency ?? code
      if (rowCurrency !== code) {
        // Cross-currency row: invoice-currency values live on the *InvoiceMinor fields.
        const appliedInvoice = payment.appliedInvoiceMinor ?? payment.amountMinor
        if (payment.method === 'cash') {
          const tenderedInvoice = payment.tenderedInvoiceMinor ?? appliedInvoice
          const changeInvoice =
            payment.changeInvoiceMinor ?? Math.max(0, tenderedInvoice - appliedInvoice)
          paidTotalMinor += tenderedInvoice
          changeDueMinor += changeInvoice
        } else {
          paidTotalMinor += appliedInvoice
        }
      } else if (payment.method === 'cash') {
        const tendered = payment.tenderedMinor ?? payment.amountMinor
        paidTotalMinor += tendered
        changeDueMinor += payment.changeMinor ?? Math.max(0, tendered - payment.amountMinor)
      } else {
        paidTotalMinor += payment.amountMinor
      }
    }
  } else {
    paidTotalMinor = sale.tenderedMinor ?? sale.totalDueMinor
    changeDueMinor = sale.changeMinor ?? 0
  }

  const returnedQtyByItem = useMemo(() => {
    const map = new Map<number, number>()
    for (const refund of refunds) {
      for (const item of refund.items) {
        map.set(item.saleItemId, (map.get(item.saleItemId) ?? 0) + item.qty)
      }
    }
    return map
  }, [refunds])

  return (
    <div className="space-y-5">
      {/* Invoice meta & status */}
      <div className="rounded-[20px] border border-line bg-surface-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge tone={SALE_STATE_TONES[state]} dot>
            {localizedBi(SALE_STATE_LABELS[state], state, lang)}
          </Badge>
          {state !== 'completed' ? (
            <span className="text-[11px] leading-5 text-muted">
              {state === 'refunded' ? s.fullRefundNote : s.partialRefundNote}
            </span>
          ) : null}
        </div>

        <div className="mt-3.5 grid grid-cols-1 gap-x-4 gap-y-3 border-t border-line pt-3.5 sm:grid-cols-2">
          <MetaItem
            label={s.metaDate}
            value={<span className="num">{formatDateTime(sale.createdAt, lang)}</span>}
          />
          <MetaItem label={s.metaCashier} value={cashier} />
          <MetaItem
            label={s.metaCurrency}
            value={
              <span>
                {tr(currencyMeta.name, lang)}{' '}
                <span className="font-normal text-muted">({code})</span>
              </span>
            }
          />
          {code !== 'USD' && sale.rateUnitsPerUsd ? (
            <MetaItem
              label={s.metaRate}
              value={
                <span className="bidi-ltr num">
                  1 USD = {sale.rateUnitsPerUsd} {code}
                </span>
              }
            />
          ) : null}
          {sale.shiftId > 0 ? (
            <MetaItem
              label={s.metaShift}
              value={<span className="bidi-ltr num">#{sale.shiftId}</span>}
            />
          ) : null}
        </div>
      </div>

      {/* Items */}
      <section>
        <SectionTitle
          icon={<ReceiptText className="size-4" />}
          title={s.sectionItems}
          count={formatItemCount(lines.length, lang)}
        />
        {lines.length === 0 ? (
          <p className="mt-2 rounded-2xl border border-dashed border-line bg-surface-2 px-4 py-4 text-center text-[12px] text-muted">
            {s.noItems}
          </p>
        ) : (
          <div className="mt-2 divide-y divide-line overflow-hidden rounded-[18px] border border-line bg-surface">
            {lines.map((line) => {
              const returnedQty = returnedQtyByItem.get(line.id) ?? 0
              const remaining = Math.max(line.baseQty - returnedQty, 0)
              const unitText = tr(UNIT_LABELS[line.unit], lang)
              const baseUnitText = baseUnitLabelFor(line.unit, s)
              const lineTaxRate = line.taxRateBp ?? 0
              const lineTaxMinor = line.taxPaymentMinor ?? 0
              return (
                <div key={line.id} className="px-4 py-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-[13px] font-medium leading-6 text-ink">
                          {localizedName(line.nameAr, line.nameEn, line.sku, lang)}
                        </p>
                        {returnedQty > 0 ? (
                          <Badge tone="danger">
                            {fill(s.returnedBadge, { qty: formatQty(returnedQty, lang) })}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="num mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11.5px] leading-5 text-muted">
                        <span>{formatMoney(line.unitPriceMinor, code, lang)}</span>
                        <span aria-hidden="true">×</span>
                        <span>
                          {formatQty(line.qty, lang)} {unitText}
                          {line.unitFactor > 1 ? (
                            <span className="text-muted">
                              {' '}
                              ({formatQty(line.unitFactor, lang)} {baseUnitText})
                            </span>
                          ) : null}
                        </span>
                        {line.allocatedDiscountPaymentMinor > 0 ? (
                          <span>
                            · {s.discountLabel}{' '}
                            {formatMoney(line.allocatedDiscountPaymentMinor, code, lang)}
                          </span>
                        ) : null}
                        {(line.promoDiscountMinor ?? 0) > 0 ? (
                          <span className="font-medium text-brand">
                            · {s.promoDiscountLabel}{' '}
                            {formatMoney(-(line.promoDiscountMinor ?? 0), code, lang)}
                          </span>
                        ) : null}
                        {lineTaxRate > 0 || lineTaxMinor > 0 ? (
                          <span>
                            · {s.taxLabel}{' '}
                            {lineTaxRate > 0 ? formatPercentBp(lineTaxRate, 1, lang) : ''}
                            {lineTaxMinor > 0
                              ? ` ${formatMoney(lineTaxMinor, code, lang)}`
                              : ''}
                          </span>
                        ) : null}
                      </p>
                      {returnedQty > 0 ? (
                        <p className="mt-0.5 text-[11px] leading-5 text-danger">
                          {remaining > 0 ? (
                            fill(s.remainingReturnable, {
                              qty: formatQty(remaining, lang),
                              unit: baseUnitText,
                            })
                          ) : (
                            s.fullyReturnedLine
                          )}
                        </p>
                      ) : null}
                    </div>
                    <span className="num shrink-0 text-[13px] font-semibold leading-6 text-ink">
                      {formatMoney(line.netLineTotalMinor, code, lang)}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Totals */}
      <section className="rounded-[20px] border border-line bg-surface-2 p-4">
        <div className="space-y-1.5 text-[12.5px]">
          <TotalRow
            label={s.totalsSubtotalExTax}
            value={formatMoney(subtotalExTaxMinor, code, lang)}
          />
          <TotalRow
            label={s.discountLabel}
            value={
              discountPaymentMinor > 0
                ? formatMoney(-discountPaymentMinor, code, lang)
                : formatMoney(0, code, lang)
            }
            mutedValue={discountPaymentMinor === 0}
          />
          {hasPromoDiscount ? (
            <div className="space-y-1 rounded-xl bg-brand-soft px-2.5 py-1.5 text-[11.5px] leading-5">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-brand">{s.promoDiscountLabel}</span>
                <span className="num font-medium text-brand">
                  {promoDiscountMinor > 0
                    ? formatMoney(-promoDiscountMinor, code, lang)
                    : formatMoney(-promoDiscountUsdCents, 'USD', lang)}
                </span>
              </div>
              {appliedPromotions.length > 0 ? (
                <ul className="space-y-0.5 text-[10.5px] leading-4 text-muted">
                  {appliedPromotions.map((promo, index) => (
                    <li
                      key={`${promo.promotionId}-${index}`}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="min-w-0 truncate">
                        {promo.name || s.promoDiscountLabel}
                      </span>
                      {promoDiscountMinor > 0 ? (
                        <span className="num shrink-0">
                          {formatMoney(-promo.discountMinor, code, lang)}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          <TotalRow
            label={
              sale.taxInclusive ? `${s.taxLabel} (${s.taxInclusiveTag})` : s.taxLabel
            }
            value={formatMoney(taxPaymentMinor, code, lang)}
          />
        </div>
        <div className="mt-2.5 flex items-end justify-between gap-3 border-t border-line pt-3">
          <span className="font-display text-[14px] font-semibold text-ink">{s.totalsTotal}</span>
          <span className="num font-display text-[22px] font-semibold leading-8 text-ink">
            {formatMoney(sale.totalDueMinor, code, lang)}
          </span>
        </div>
        {code !== 'USD' ? (
          <p className="mt-1 flex items-center justify-between gap-3 text-[11.5px] text-muted">
            <span>{s.usdEquivalent}</span>
            <span className="num">{formatMoney(sale.netUsdCents, 'USD', lang)}</span>
          </p>
        ) : null}
        <div className="mt-3 space-y-1.5 border-t border-dashed border-line pt-3 text-[12.5px]">
          <TotalRow label={s.paid} value={formatMoney(paidTotalMinor, code, lang)} />
          <TotalRow
            label={s.changeDue}
            value={formatMoney(changeDueMinor, code, lang)}
            mutedValue={changeDueMinor === 0}
          />
        </div>
      </section>

      {/* Payments */}
      <section>
        <SectionTitle
          icon={<Wallet className="size-4" />}
          title={s.sectionPayments}
          count={payments.length > 0 ? formatNumber(payments.length, 0, 0, lang) : undefined}
        />
        {payments.length === 0 ? (
          <p className="mt-2 rounded-2xl border border-dashed border-line bg-surface-2 px-4 py-4 text-center text-[12px] text-muted">
            {s.noPayments}
          </p>
        ) : (
          <div className="mt-2 divide-y divide-line overflow-hidden rounded-[18px] border border-line bg-surface">
            {payments.map((payment, index) => {
              const Icon = PAYMENT_ICONS[payment.method]
              const rowCurrency = payment.currency ?? code
              const isCrossCurrency = rowCurrency !== code
              const showCurrencyChip = hasMixedPaymentCurrencies || isCrossCurrency
              const reference =
                payment.reference?.trim() ||
                (payment.shamcashReceiptNo?.trim()
                  ? `${s.shamcashReceipt}: ${payment.shamcashReceiptNo.trim()}`
                  : '')
              const tenderedMinor = payment.tenderedMinor
              const showTendered =
                payment.method === 'cash' &&
                tenderedMinor !== null &&
                tenderedMinor !== undefined &&
                tenderedMinor > 0
              const rowChangeMinor = payment.changeMinor ?? 0
              const invoiceFallbackChange =
                isCrossCurrency ? (payment.changeInvoiceMinor ?? 0) : 0
              const changeMinor = rowChangeMinor > 0 ? rowChangeMinor : invoiceFallbackChange
              const changeCurrency = rowChangeMinor > 0 ? rowCurrency : code
              const appliedInvoiceMinor = payment.appliedInvoiceMinor
              const showApprox = isCrossCurrency && appliedInvoiceMinor !== undefined
              return (
                <div key={`${payment.id}-${index}`} className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <span
                      className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand"
                      aria-hidden="true"
                    >
                      <Icon className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-[12.5px] font-medium leading-5 text-ink">
                          {localizedBi(
                            SALE_PAYMENT_METHOD_LABELS[payment.method],
                            payment.method,
                            lang,
                          )}
                        </p>
                        {showCurrencyChip ? (
                          <span
                            title={tr(
                              (CURRENCY_META[rowCurrency] ?? CURRENCY_META.USD).name,
                              lang,
                            )}
                            className="bidi-ltr num inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 text-[10px] font-medium leading-4 text-muted"
                          >
                            {rowCurrency}
                          </span>
                        ) : null}
                      </div>
                      {reference ? (
                        <p className="mt-0.5 truncate text-[11px] text-muted">
                          {reference.startsWith(s.shamcashReceipt) ? (
                            <span className="bidi-ltr num">{reference}</span>
                          ) : (
                            <>
                              {s.reference}: <span className="bidi-ltr num">{reference}</span>
                            </>
                          )}
                        </p>
                      ) : null}
                    </div>
                    <span className="num shrink-0 text-[13px] font-semibold text-ink">
                      {formatMoney(payment.amountMinor, rowCurrency, lang)}
                    </span>
                  </div>
                  {showApprox || showTendered || changeMinor > 0 ? (
                    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 ps-11 text-[10.5px] leading-4 text-muted">
                      {showApprox ? (
                        <span>
                          {s.equivalentLabel}:{' '}
                          <span className="num">
                            ≈ {formatMoney(appliedInvoiceMinor ?? 0, code, lang)}
                          </span>
                        </span>
                      ) : null}
                      {showTendered ? (
                        <span>
                          {s.tendered}:{' '}
                          <span className="num">
                            {formatMoney(tenderedMinor ?? 0, rowCurrency, lang)}
                          </span>
                        </span>
                      ) : null}
                      {changeMinor > 0 ? (
                        <span>
                          {s.changeShort}:{' '}
                          <span className="num">
                            {formatMoney(changeMinor, changeCurrency, lang)}
                          </span>
                        </span>
                      ) : null}
                    </p>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Returns history */}
      {refunds.length > 0 ? (
        <section>
          <SectionTitle
            icon={<History className="size-4" />}
            title={s.sectionReturns}
            count={formatNumber(refunds.length, 0, 0, lang)}
          />
          <div className="mt-2 space-y-2.5">
            {refunds.map((refund) => {
              const method = refundMethodOf(refund)
              const methodLabel = localizedBi(REFUND_METHOD_LABELS[method], method, lang)
              const reasonText =
                refund.reasonText?.trim() || reasonEnumLabel(refund.reason, s)
              const restockedCount = refund.items.filter((item) => item.restock !== false).length
              const restockState =
                refund.items.length === 0
                  ? 'none'
                  : restockedCount === refund.items.length
                    ? 'all'
                    : restockedCount === 0
                      ? 'none'
                      : 'partial'
              const restockLabel =
                restockState === 'all'
                  ? s.restocked
                  : restockState === 'partial'
                    ? s.partiallyRestocked
                    : s.notRestocked
              const restockDot =
                restockState === 'all'
                  ? 'bg-success'
                  : restockState === 'partial'
                    ? 'bg-warning'
                    : 'bg-muted'
              const refundCode = refund.paymentCurrency
              return (
                <div key={refund.id} className="rounded-[18px] border border-line bg-surface p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="num text-[12px] font-medium leading-5 text-ink">
                          {formatDateTime(refund.createdAt, lang)}
                        </span>
                        <Badge tone="neutral">{methodLabel}</Badge>
                      </div>
                      {reasonText ? (
                        <p className="mt-1 text-[12px] leading-5 text-muted">
                          {s.reasonLine}: <span className="text-ink">{reasonText}</span>
                        </p>
                      ) : null}
                    </div>
                    <span className="num shrink-0 text-[13.5px] font-semibold text-danger">
                      {formatMoney(-refund.totalDueMinor, refundCode, lang)}
                    </span>
                  </div>

                  {refund.items.length > 0 ? (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {refund.items.map((item, index) => {
                        const saleLine = lines.find((line) => line.id === item.saleItemId)
                        return (
                          <span
                            key={`${item.saleItemId}-${index}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface-2 px-2 py-0.5 text-[11px] leading-5 text-muted"
                          >
                            {localizedName(item.nameAr, item.nameEn, item.sku, lang)}
                            <span className="num text-ink">
                              × {formatQty(item.qty, lang)}{' '}
                              {saleLine ? baseUnitLabelFor(saleLine.unit, s) : s.baseUnitPiece}
                            </span>
                          </span>
                        )
                      })}
                    </div>
                  ) : null}

                  <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={cn('size-1.5 rounded-full', restockDot)} aria-hidden="true" />
                      {restockLabel}
                    </span>
                    {refund.actor ? (
                      <span>
                        {s.metaCashier}: {refund.actor}
                      </span>
                    ) : null}
                  </div>

                  {refund.note ? (
                    <p className="mt-2 rounded-lg bg-surface-2 px-2.5 py-1.5 text-[11.5px] leading-5 text-muted">
                      {s.noteLabel}: {refund.note}
                    </p>
                  ) : null}
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      {sale.note ? (
        <div className="flex items-start gap-2.5 rounded-2xl border border-line bg-surface-2 px-4 py-3">
          <MessageSquare className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-[11px] leading-4 text-muted">{s.invoiceNote}</p>
            <p className="mt-0.5 whitespace-pre-line text-[12.5px] leading-6 text-ink">
              {sale.note}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Return modal                                                        */
/* ------------------------------------------------------------------ */

function ReturnSaleModal({
  sale,
  refunds,
  lang,
  s,
  onClose,
  onReturned,
}: {
  sale: SaleDtoV2
  refunds: RefundDtoV2[]
  lang: Lang
  s: SalesStrings
  onClose: () => void
  onReturned: (saleId: number) => void
}) {
  const code = sale.paymentCurrency
  const taxInclusive = sale.taxInclusive === true
  const sessionUser = useAppStore((state) => state.sessionUser)
  const needsApproval =
    sessionUser !== null && !hasPermission(sessionUser, 'refunds_manage')

  const returnable = useMemo(
    () =>
      computeReturnableLines(sale.lines, refunds, { taxInclusive }).filter(
        (entry) => entry.remainingQty > 0,
      ),
    [sale.lines, refunds, taxInclusive],
  )

  const [qtyInputs, setQtyInputs] = useState<Record<number, string>>({})
  const [reasonChip, setReasonChip] = useState<ReturnReason | null>(null)
  const [reasonText, setReasonText] = useState('')
  const [refundMethod, setRefundMethod] = useState<RefundMethod>('cash')
  const [shamcashConfirmed, setShamcashConfirmed] = useState(false)
  const [restock, setRestock] = useState(true)
  const [note, setNote] = useState('')
  const [showErrors, setShowErrors] = useState(false)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [approvalOpen, setApprovalOpen] = useState(false)
  const [approvalLoading, setApprovalLoading] = useState(false)
  const [pendingPayload, setPendingPayload] = useState<RefundCreateInput | null>(null)

  const resetApproval = () => {
    if (approvalLoading) return
    setApprovalOpen(false)
    setApprovalLoading(false)
    setPendingPayload(null)
  }

  const reasonChips: Array<{ value: ReturnReason; label: string }> = [
    { value: 'defective', label: s.reasonDefective },
    { value: 'wrong_item', label: s.reasonWrongItem },
    { value: 'changed_mind', label: s.reasonChangedMind },
    { value: 'other', label: s.reasonOther },
  ]

  const parsed: Record<number, number> = {}
  const lineErrors: Record<number, string> = {}
  const requestedMap: Record<number, number> = {}

  for (const entry of returnable) {
    const id = entry.line.id
    const raw = (qtyInputs[id] ?? '0').trim()
    const qty = parseBaseQtyInput(raw)
    if (qty === null) {
      parsed[id] = 0
      lineErrors[id] = s.errorInvalidQty
      continue
    }
    if (qty > entry.remainingQty) {
      parsed[id] = qty
      lineErrors[id] = fill(s.errorMaxQty, {
        max: formatQty(entry.remainingQty, lang),
        unit: baseUnitLabelFor(entry.line.unit, s),
      })
      continue
    }
    parsed[id] = qty
    if (qty > 0) requestedMap[id] = qty
  }

  const preview = computeReturnPreview(sale.lines, refunds, requestedMap, { taxInclusive })
  const previewByItem = new Map(preview.lines.map((line) => [line.saleItemId, line]))
  const hasSelected = Object.keys(requestedMap).length > 0

  const trimmedReasonText = reasonText.trim()
  const reasonError =
    reasonChip !== null || trimmedReasonText !== '' ? null : s.reasonRequired
  const shamcashError =
    refundMethod === 'shamcash' && !shamcashConfirmed ? s.shamcashRequired : null
  const hasLineErrors = Object.keys(lineErrors).length > 0
  const itemsError = hasSelected || hasLineErrors ? null : s.errorNoItems

  const fillAll = () => {
    const next: Record<number, string> = {}
    for (const entry of returnable) next[entry.line.id] = String(entry.remainingQty)
    setQtyInputs(next)
    setFormError(null)
    resetApproval()
  }

  const submitPayload = async (payload: RefundCreateInput) => {
    setSaving(true)
    setFormError(null)
    try {
      await refundsApi.create(sale.id, payload)
      setApprovalOpen(false)
      setApprovalLoading(false)
      setPendingPayload(null)
      onReturned(sale.id)
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        (err.code === 'APPROVAL_REQUIRED' || err.code === 'APPROVAL_INVALID')
      ) {
        const message = err.code === 'APPROVAL_REQUIRED' ? s.approvalRequired : s.approvalInvalid
        setPendingPayload(payload)
        setApprovalOpen(true)
        toast.error(message)
        return
      }
      const message = returnErrorMessage(err, s)
      setFormError(message)
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  const submit = async () => {
    if (saving || approvalLoading) return
    setShowErrors(true)
    setFormError(null)

    const selected = returnable
      .filter((entry) => !lineErrors[entry.line.id] && (parsed[entry.line.id] ?? 0) > 0)
      .map((entry) => ({
        saleItemId: entry.line.id,
        qty: parsed[entry.line.id] ?? 0,
        restock,
      }))

    const firstLineError = returnable.find((entry) => Boolean(lineErrors[entry.line.id]))
    if (
      hasLineErrors ||
      selected.length === 0 ||
      reasonError !== null ||
      shamcashError !== null
    ) {
      const focusId = firstLineError
        ? `return-qty-${firstLineError.line.id}`
        : selected.length === 0
          ? `return-qty-${returnable[0]?.line.id ?? ''}`
          : reasonError !== null
            ? 'return-reason-text'
            : 'return-shamcash-confirm'
      window.setTimeout(() => {
        const el = document.getElementById(focusId)
        if (el) {
          el.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
          if (typeof (el as HTMLElement).focus === 'function') {
            ;(el as HTMLElement).focus({ preventScroll: true })
          }
        }
      }, 30)
      return
    }

    const payload: RefundCreateInput = {
      clientRequestId: newClientRequestId(),
      lines: selected,
      reason: reasonChip ?? undefined,
      reasonText: trimmedReasonText || null,
      refundMethod,
      shamcashSentConfirmed: refundMethod === 'shamcash' ? shamcashConfirmed : false,
      note: note.trim() || null,
    }

    if (needsApproval) {
      setPendingPayload(payload)
      setApprovalOpen(true)
      return
    }

    await submitPayload(payload)
  }

  const handleApprovalClose = () => {
    if (approvalLoading) return
    setApprovalOpen(false)
    setPendingPayload(null)
  }

  const handleApproved = async (approval: ManagerApprovalValue) => {
    if (approvalLoading || saving) return
    const payload = pendingPayload
    if (!payload) return
    setApprovalLoading(true)
    setFormError(null)
    try {
      await refundsApi.create(sale.id, { ...payload, managerApproval: approval })
      setApprovalOpen(false)
      setApprovalLoading(false)
      setPendingPayload(null)
      onReturned(sale.id)
    } catch (err) {
      setApprovalLoading(false)
      if (
        err instanceof ApiRequestError &&
        (err.code === 'APPROVAL_REQUIRED' || err.code === 'APPROVAL_INVALID')
      ) {
        const message = err.code === 'APPROVAL_REQUIRED' ? s.approvalRequired : s.approvalInvalid
        setApprovalOpen(true)
        toast.error(message)
        return
      }
      const message = returnErrorMessage(err, s)
      setApprovalOpen(false)
      setPendingPayload(null)
      setFormError(message)
      toast.error(message)
    }
  }

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    void submit()
  }

  const summarySubtotalMinor = Math.max(
    preview.refundPaymentMinor - preview.taxPaymentMinor,
    0,
  )

  return (
    <>
      <Modal
        open
        onClose={onClose}
        size="lg"
        title={s.returnTitleShort}
        description={
          <span>
            <InvoiceNoText template={s.returnDescription} value={sale.receiptNo} />
          </span>
        }
        icon={<RotateCcw className="size-5" />}
        dismissible={!saving && !approvalOpen}
        closeLabel={s.cancel}
        footer={
          <>
            <div className="me-auto flex items-baseline gap-2 text-[11.5px] text-muted">
              <span>{s.summaryTotal}</span>
              <span className="num font-display text-[17px] font-semibold text-ink">
                {formatMoney(preview.refundPaymentMinor, code, lang)}
              </span>
            </div>
            <Button
              variant="secondary"
              onClick={onClose}
              disabled={saving || approvalOpen || approvalLoading}
            >
              {s.cancel}
            </Button>
            <Button
              type="submit"
              form={RETURN_FORM_ID}
              icon={<Check className="size-4" />}
              loading={saving}
              disabled={returnable.length === 0 || approvalOpen || approvalLoading}
            >
              {s.submitReturn}
            </Button>
          </>
        }
      >
      <form id={RETURN_FORM_ID} noValidate onSubmit={handleSubmit} className="space-y-5">
        {/* Returnable items */}
        <section>
          <div className="mb-2.5 flex flex-wrap items-end justify-between gap-2">
            <div>
              <h3 className="font-display text-[14px] font-semibold text-ink">
                {s.returnableTitle}
              </h3>
              <p className="mt-0.5 text-[11.5px] leading-5 text-muted">{s.returnableHint}</p>
            </div>
            {returnable.length > 0 ? (
              <Button
                type="button"
                variant="soft"
                size="sm"
                icon={<Check className="size-3.5" />}
                onClick={fillAll}
              >
                {s.returnAll}
              </Button>
            ) : null}
          </div>

          {returnable.length === 0 ? (
            <div className="rounded-[18px] border border-dashed border-line bg-surface-2 px-4 py-8 text-center text-[12.5px] text-muted">
              {s.nothingReturnable}
            </div>
          ) : (
            <>
              <div className="space-y-2.5">
                {returnable.map((entry, index) => {
                  const line: SaleLineDto = entry.line
                  const remaining = entry.remainingQty
                  const unitText = baseUnitLabelFor(line.unit, s)
                  const lineError = lineErrors[line.id] ?? null
                  const lineAmount = previewByItem.get(line.id)?.refundPaymentMinor ?? 0
                  const name = localizedName(line.nameAr, line.nameEn, line.sku, lang)
                  return (
                    <div key={line.id} className="rounded-[18px] border border-line bg-surface p-3.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-[13px] font-medium leading-6 text-ink">{name}</p>
                          <p className="num mt-0.5 text-[11px] leading-5 text-muted">
                            {formatMoney(line.unitPriceMinor, code, lang)} ×{' '}
                            {formatQty(line.qty, lang)} {tr(UNIT_LABELS[line.unit], lang)}
                          </p>
                        </div>
                        <div className="shrink-0 text-end">
                          <p className="text-[10.5px] leading-4 text-muted">{s.remainingLabel}</p>
                          <p className="num font-display text-[16px] font-semibold leading-6 text-brand">
                            {formatQty(remaining, lang)}{' '}
                            <span className="font-sans text-[11px] font-medium">{unitText}</span>
                          </p>
                        </div>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-5 text-muted">
                        <span>
                          {s.soldLabel}:{' '}
                          <span className="num font-medium text-ink">
                            {formatQty(line.baseQty, lang)}
                          </span>{' '}
                          {unitText}
                        </span>
                        <span>
                          {s.previouslyReturned}:{' '}
                          <span className="num font-medium text-ink">
                            {formatQty(entry.prior.qty, lang)}
                          </span>{' '}
                          {unitText}
                        </span>
                      </div>

                      <div className="mt-3 flex flex-wrap items-start gap-3">
                        <Field
                          className="w-[170px] shrink-0"
                          label={`${s.returnQtyLabel} (${unitText})`}
                          htmlFor={`return-qty-${line.id}`}
                          error={lineError}
                        >
                          <Input
                            id={`return-qty-${line.id}`}
                            data-autofocus={index === 0 ? true : undefined}
                            value={qtyInputs[line.id] ?? '0'}
                            onChange={(e) => {
                              const value = e.target.value
                              setQtyInputs((prev) => ({ ...prev, [line.id]: value }))
                              setFormError(null)
                              resetApproval()
                            }}
                            onFocus={(e) => e.currentTarget.select()}
                            inputMode="numeric"
                            dir="ltr"
                            className="num text-start"
                            invalid={Boolean(lineError)}
                            autoComplete="off"
                            aria-label={fill(s.returnQtyAria, { name })}
                          />
                        </Field>
                        <div className="flex min-w-0 flex-1 items-center justify-end pt-7 text-[11.5px] leading-5 text-muted">
                          {lineAmount > 0 ? (
                            <span>
                              {s.lineRefundPreview}:{' '}
                              <span className="num font-medium text-ink">
                                {formatMoney(lineAmount, code, lang)}
                              </span>
                            </span>
                          ) : (
                            <span className="text-muted">—</span>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
              {showErrors && itemsError ? (
                <p role="alert" className="mt-2 text-[11.5px] leading-5 text-danger">
                  {itemsError}
                </p>
              ) : null}
            </>
          )}
        </section>

        {/* Reason + quick chips */}
        <section className="space-y-3">
          <div>
            <Field
              label={s.reasonLabel}
              required
              htmlFor="return-reason-text"
              error={showErrors ? reasonError : null}
              hint={s.reasonHint}
            >
              <Input
                id="return-reason-text"
                value={reasonText}
                onChange={(e) => {
                  setReasonText(e.target.value)
                  setFormError(null)
                  resetApproval()
                }}
                placeholder={s.reasonTextPlaceholder}
                invalid={showErrors && reasonError !== null}
                maxLength={200}
              />
            </Field>
            <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={s.reasonLabel}>
              {reasonChips.map((chip) => {
                const active = reasonChip === chip.value
                return (
                  <button
                    key={chip.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setReasonChip(active ? null : chip.value)
                      setFormError(null)
                      resetApproval()
                    }}
                    className={cn(
                      'rounded-full border px-3 py-1 text-[11.5px] font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      active
                        ? 'border-brand bg-brand-soft text-brand'
                        : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink',
                    )}
                  >
                    {chip.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={s.refundMethodLabel}
              required
              htmlFor="return-method"
            >
              <Select
                id="return-method"
                value={refundMethod}
                onChange={(e) => {
                  setRefundMethod(e.target.value as RefundMethod)
                  setFormError(null)
                  resetApproval()
                }}
              >
                {RETURN_REFUND_METHODS.map((method) => (
                  <option key={method} value={method}>
                    {tr(REFUND_METHOD_LABELS[method], lang)}
                  </option>
                ))}
              </Select>
            </Field>

            <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium leading-5 text-ink">{s.restockTitle}</p>
                <p className="mt-0.5 text-[11px] leading-5 text-muted">{s.restockHint}</p>
              </div>
              <Switch
                checked={restock}
                onChange={(next) => {
                  setRestock(next)
                  resetApproval()
                }}
                label={s.restockTitle}
                id="return-restock"
              />
            </div>
          </div>

          {refundMethod === 'shamcash' ? (
            <div
              className={cn(
                'rounded-xl border px-3.5 py-2.5',
                showErrors && shamcashError !== null && !shamcashConfirmed
                  ? 'border-danger/40 bg-danger-soft'
                  : 'border-line bg-surface',
              )}
            >
              <label
                htmlFor="return-shamcash-confirm"
                className="flex cursor-pointer items-start gap-2.5 text-[12.5px] leading-5 text-ink"
              >
                <input
                  id="return-shamcash-confirm"
                  type="checkbox"
                  checked={shamcashConfirmed}
                  onChange={(e) => {
                    setShamcashConfirmed(e.target.checked)
                    setFormError(null)
                    resetApproval()
                  }}
                  className="mt-1 size-4 shrink-0 accent-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <span>{s.shamcashConfirm}</span>
              </label>
              {showErrors && shamcashError !== null ? (
                <p role="alert" className="mt-1.5 text-[11.5px] leading-5 text-danger">
                  {shamcashError}
                </p>
              ) : null}
            </div>
          ) : null}

          <Field label={s.noteOptional} htmlFor="return-note">
            <Textarea
              id="return-note"
              value={note}
              onChange={(e) => {
                setNote(e.target.value)
                resetApproval()
              }}
              placeholder={s.notePlaceholder}
              rows={2}
              maxLength={300}
            />
          </Field>
        </section>

        {/* Live refund preview */}
        <div className="rounded-[20px] border border-line bg-surface-2 p-4">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <h3 className="font-display text-[13.5px] font-semibold text-ink">{s.summaryTitle}</h3>
            <span className="text-[11px] text-muted">{s.summaryHint}</span>
          </div>
          {!hasSelected && !hasLineErrors ? (
            <p className="mt-1.5 text-[11.5px] leading-5 text-muted">{s.summaryEmptyHint}</p>
          ) : null}
          <div className="mt-3 space-y-1.5 text-[12.5px]">
            <TotalRow
              label={s.totalsSubtotalExTax}
              value={formatMoney(summarySubtotalMinor, code, lang)}
            />
            <TotalRow label={s.taxLabel} value={formatMoney(preview.taxPaymentMinor, code, lang)} />
          </div>
          <div className="mt-2 flex items-end justify-between gap-3 border-t border-line pt-2.5">
            <span className="text-[13px] font-semibold text-ink">{s.summaryTotal}</span>
            <span className="num font-display text-[21px] font-semibold leading-8 text-ink">
              {formatMoney(preview.refundPaymentMinor, code, lang)}
            </span>
          </div>
          {code !== 'USD' ? (
            <p className="mt-1 flex items-center justify-between gap-3 text-[11.5px] text-muted">
              <span>{s.usdEquivalent}</span>
              <span className="num">{formatMoney(preview.refundUsdCents, 'USD', lang)}</span>
            </p>
          ) : null}
        </div>

        {formError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger-soft px-3.5 py-2.5 text-[12px] leading-5 text-danger"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{formError}</span>
          </div>
        ) : null}
      </form>
      </Modal>
      <ManagerApprovalModal
        open={approvalOpen}
        onClose={handleApprovalClose}
        title={s.approvalTitle}
        description={s.approvalDescription}
        onApproved={(approval) => void handleApproved(approval)}
        loading={approvalLoading}
      />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export default function SalesPage({ params }: { params?: Record<string, string> }) {
  const { lang } = useI18n()
  const s = tr(salesStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const bumpData = useAppStore((state) => state.bumpData)
  const cashierFallback = settings?.cashierName ?? ''

  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 300)
  const [status, setStatus] = useState<StatusFilter>('all')
  const [period, setPeriod] = useState<PeriodValue>('7')
  const days = PERIOD_DAYS[period]

  const salesState = useLoad<SaleDtoV2[]>(
    () =>
      salesApi.list({
        query: debouncedQuery.trim() || undefined,
        status,
        days,
      }),
    [debouncedQuery, status, days],
  )
  const { data: salesData, loading, error, reload: reloadSales } = salesState
  const sales = useMemo(() => salesData ?? [], [salesData])

  const [detailSaleId, setDetailSaleId] = useState<number | null>(null)
  const [detail, setDetail] = useState<SaleDetailState | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const detailReq = useRef(0)

  const [returnOpen, setReturnOpen] = useState(false)
  const [receiptOpen, setReceiptOpen] = useState(false)
  const [receiptSale, setReceiptSale] = useState<SaleDtoV2 | null>(null)
  const [receiptReturns, setReceiptReturns] = useState<RefundDtoV2[]>([])
  const [printingId, setPrintingId] = useState<number | null>(null)
  const [rowReturnId, setRowReturnId] = useState<number | null>(null)
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    return () => {
      detailReq.current += 1
    }
  }, [])

  const loadDetail = useCallback(async (id: number): Promise<SaleDetailState | null> => {
    const req = ++detailReq.current
    setDetailSaleId(id)
    setDetail((prev) => (prev && prev.sale.id === id ? prev : null))
    setDetailLoading(true)
    setDetailError(null)
    try {
      const [sale, refunds] = await Promise.all([
        salesApi.get(id),
        refundsApi.list({ saleId: id }),
      ])
      if (req !== detailReq.current) return null
      const next: SaleDetailState = { sale, refunds }
      setDetail(next)
      setDetailLoading(false)
      return next
    } catch (e) {
      if (req !== detailReq.current) return null
      setDetailLoading(false)
      setDetailError(errorMessage(e, 'Error'))
      return null
    }
  }, [])

  const closeDetail = useCallback(() => {
    detailReq.current += 1
    setDetailSaleId(null)
    setDetail(null)
    setDetailLoading(false)
    setDetailError(null)
    setReturnOpen(false)
  }, [])

  // Deep link: `#/sales?saleId=123` opens the detail drawer then clears the param.
  const deepSaleId = params?.saleId
  useEffect(() => {
    if (!deepSaleId) return
    const id = Number(deepSaleId)
    if (Number.isInteger(id) && id > 0) void loadDetail(id)
    navigate('sales')
  }, [deepSaleId, loadDetail])

  const periodOptions: SegmentOption<PeriodValue>[] = [
    { value: '1', label: s.periodToday },
    { value: '7', label: s.period7 },
    { value: '30', label: s.period30 },
    { value: '0', label: s.periodAll },
  ]

  const summary = useMemo(() => {
    let completed = 0
    let partial = 0
    let refunded = 0
    for (const sale of sales) {
      const state = saleRefundState(sale)
      if (state === 'completed') completed += 1
      else if (state === 'partially_refunded') partial += 1
      else refunded += 1
    }
    return {
      total: sales.length,
      completed,
      partial,
      refunded,
      withReturns: partial + refunded,
    }
  }, [sales])

  const filtersActive = query.trim() !== '' || status !== 'all' || period !== '0'

  const returnableLines = useMemo(() => {
    if (!detail) return []
    return computeReturnableLines(detail.sale.lines, detail.refunds, {
      taxInclusive: detail.sale.taxInclusive === true,
    }).filter((entry) => entry.remainingQty > 0)
  }, [detail])
  const canReturn = returnableLines.length > 0

  const detailRow =
    detailSaleId === null ? null : (sales.find((sale) => sale.id === detailSaleId) ?? null)
  const detailInvoiceNo = detail?.sale.receiptNo ?? detailRow?.receiptNo ?? null

  const openDetail = (id: number) => {
    void loadDetail(id)
  }

  const retryDetail = () => {
    if (detailSaleId !== null) void loadDetail(detailSaleId)
  }

  const openReturnFromDrawer = () => {
    if (!detail || !canReturn) return
    setReturnOpen(true)
  }

  const openReceiptFromDrawer = () => {
    if (!detail) return
    setReceiptSale(detail.sale)
    setReceiptReturns(detail.refunds)
    setReceiptOpen(true)
  }

  const handlePrintFromList = async (sale: SaleDtoV2) => {
    if (printingId !== null || rowReturnId !== null) return
    if (detail && detail.sale.id === sale.id) {
      setReceiptSale(detail.sale)
      setReceiptReturns(detail.refunds)
      setReceiptOpen(true)
      return
    }
    setPrintingId(sale.id)
    try {
      const refunds = await refundsApi
        .list({ saleId: sale.id })
        .catch(() => [] as RefundDtoV2[])
      setReceiptSale(sale)
      setReceiptReturns(refunds)
      setReceiptOpen(true)
    } catch (e) {
      toast.error(errorMessage(e, s.errGeneric))
    } finally {
      setPrintingId(null)
    }
  }

  const handleReturnFromRow = async (sale: SaleDtoV2) => {
    if (rowReturnId !== null || printingId !== null) return
    setRowReturnId(sale.id)
    try {
      let next: SaleDetailState | null =
        detail && detail.sale.id === sale.id ? detail : null
      if (!next) next = await loadDetail(sale.id)
      if (next) setReturnOpen(true)
    } finally {
      setRowReturnId(null)
    }
  }

  const handleReturned = (saleId: number) => {
    setReturnOpen(false)
    toast.success(s.returnSuccess)
    bumpData()
    void reloadSales()
    void loadDetail(saleId)
  }

  const handleExport = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const filename = `sales-${new Date().toISOString().slice(0, 10)}.csv`
      const saved = await saveUrl(exportCsvUrl('sales'), filename)
      if (saved) toast.success(s.exportSuccess)
      else toast.info(s.exportCanceled)
    } catch (e) {
      toast.error(errorMessage(e, s.errGeneric))
    } finally {
      setExporting(false)
    }
  }

  const resetFilters = () => {
    setQuery('')
    setStatus('all')
    setPeriod('0')
  }

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={s.pageTitle}
          description={s.pageDescription}
          actions={
            <Button
              variant="secondary"
              icon={<Download className="size-4" />}
              onClick={() => void handleExport()}
              loading={exporting}
            >
              {s.exportCsv}
            </Button>
          }
        />

        <div className="space-y-4">
          {/* Filters */}
          <Card className="p-4">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
              <div className="min-w-0 flex-1">
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={s.searchPlaceholder}
                  aria-label={s.searchAria}
                  leading={<Search className="size-4" />}
                  trailing={
                    query ? (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        aria-label={s.clearSearch}
                        title={s.clearSearch}
                        className="flex size-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                      >
                        <X className="size-3.5" />
                      </button>
                    ) : undefined
                  }
                />
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="w-[165px]">
                  <Select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as StatusFilter)}
                    aria-label={s.statusFilterAria}
                  >
                    <option value="all">{s.statusAll}</option>
                    <option value="completed">
                      {localizedBi(SALE_STATE_LABELS.completed, 'completed', lang)}
                    </option>
                    <option value="partially_refunded">
                      {localizedBi(SALE_STATE_LABELS.partially_refunded, 'partially_refunded', lang)}
                    </option>
                    <option value="refunded">
                      {localizedBi(SALE_STATE_LABELS.refunded, 'refunded', lang)}
                    </option>
                  </Select>
                </div>
                <Segmented options={periodOptions} value={period} onChange={setPeriod} />
              </div>
            </div>
          </Card>

          {error && !salesData ? (
            <Card>
              <EmptyState
                icon={<TriangleAlert className="size-6" />}
                title={s.loadErrorTitle}
                description={error}
                action={
                  <Button
                    variant="secondary"
                    onClick={() => void reloadSales()}
                    loading={loading}
                  >
                    {s.retry}
                  </Button>
                }
              />
            </Card>
          ) : (
            <>
              {error ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/30 bg-danger-soft px-4 py-3 text-[12.5px] leading-5 text-danger"
                >
                  <p className="flex items-center gap-2">
                    <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
                    {fill(s.refreshError, { error })}
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void reloadSales()}
                    loading={loading}
                  >
                    {s.retry}
                  </Button>
                </div>
              ) : null}

              {/* Counts only — totals may be in different currencies, so they are never summed. */}
              {loading ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {[0, 1, 2].map((i) => (
                    <Skeleton key={i} className="h-[68px] rounded-[18px]" />
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <SummaryCount
                    label={s.summaryInvoices}
                    value={summary.total}
                    icon={<ReceiptText className="size-5" />}
                    tone="brand"
                    lang={lang}
                  />
                  <SummaryCount
                    label={s.summaryCompleted}
                    value={summary.completed}
                    icon={<CircleCheck className="size-5" />}
                    tone="success"
                    lang={lang}
                  />
                  <SummaryCount
                    label={s.summaryWithReturns}
                    value={summary.withReturns}
                    icon={<RotateCcw className="size-5" />}
                    tone="warning"
                    lang={lang}
                    title={fill(s.summaryBreakdown, {
                      refunded: formatNumber(summary.refunded, 0, 0, lang),
                      partial: formatNumber(summary.partial, 0, 0, lang),
                    })}
                  />
                </div>
              )}

              <Card className="overflow-hidden">
                {loading ? (
                  <SalesTableSkeleton label={s.loadingInvoices} />
                ) : sales.length === 0 ? (
                  filtersActive ? (
                    <EmptyState
                      icon={<Search className="size-6" />}
                      title={s.noMatchTitle}
                      description={s.noMatchDescription}
                      action={
                        <Button
                          variant="secondary"
                          icon={<X className="size-4" />}
                          onClick={resetFilters}
                        >
                          {s.resetFilters}
                        </Button>
                      }
                    />
                  ) : (
                    <EmptyState
                      icon={<ReceiptText className="size-6" />}
                      title={s.noSalesTitle}
                      description={s.noSalesDescription}
                      action={
                        <Button
                          icon={<ReceiptText className="size-4" />}
                          onClick={() => navigate('pos')}
                        >
                          {s.goToPos}
                        </Button>
                      }
                    />
                  )
                ) : (
                  <div className="thin-scroll overflow-x-auto">
                    <table className="w-full min-w-[960px] border-collapse text-start">
                      <thead>
                        <tr className="border-b border-line bg-surface-2 text-[11.5px] font-medium text-muted">
                          <th
                            scope="col"
                            className="whitespace-nowrap px-5 py-3 text-start font-medium"
                          >
                            {s.colInvoice}
                          </th>
                          <th
                            scope="col"
                            className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                          >
                            {s.colDate}
                          </th>
                          <th
                            scope="col"
                            className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                          >
                            {s.colCashier}
                          </th>
                          <th
                            scope="col"
                            className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                          >
                            {s.colPayments}
                          </th>
                          <th
                            scope="col"
                            className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                          >
                            {s.colStatus}
                          </th>
                          <th
                            scope="col"
                            className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                          >
                            {s.colTotal}
                          </th>
                          <th
                            scope="col"
                            className="whitespace-nowrap px-5 py-3 text-end font-medium"
                          >
                            {s.colActions}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {sales.map((sale) => {
                          const code = sale.paymentCurrency
                          const state = saleRefundState(sale)
                          const salePayments = (sale.payments ?? []) as SalePaymentDto[]
                          const paymentChips = Array.from(
                            new Map(
                              salePayments.map((payment) => {
                                const currency = payment.currency ?? code
                                const key = `${payment.method}:${currency}`
                                return [key, { key, method: payment.method, currency }] as const
                              }),
                            ).values(),
                          )
                          const rowCashier = saleCashierName(sale, cashierFallback)
                          return (
                            <tr
                              key={sale.id}
                              onClick={() => openDetail(sale.id)}
                              className="cursor-pointer align-middle transition-colors hover:bg-surface-2"
                            >
                              <td className="whitespace-nowrap px-5 py-3.5">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    openDetail(sale.id)
                                  }}
                                  title={fill(s.viewDetailsAria, { no: sale.receiptNo })}
                                  className="bidi-ltr num rounded-md text-start text-[12.5px] font-medium text-ink underline-offset-4 transition-colors hover:text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {sale.receiptNo}
                                </button>
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-3.5">
                                <span className="num text-[12px] leading-5 text-muted">
                                  {formatDateTime(sale.createdAt, lang)}
                                </span>
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-3.5">
                                <span
                                  title={rowCashier}
                                  className="block max-w-[120px] truncate text-[12px] leading-5 text-muted"
                                >
                                  {rowCashier}
                                </span>
                              </td>
                              <td className="px-3.5 py-3.5">
                                {paymentChips.length === 0 ? (
                                  <span className="text-muted">—</span>
                                ) : (
                                  <div className="flex flex-wrap items-center gap-1">
                                    {paymentChips.map(({ key, method, currency }) => {
                                      const Icon = PAYMENT_ICONS[method]
                                      const currencyMeta =
                                        CURRENCY_META[currency] ?? CURRENCY_META.USD
                                      return (
                                        <span
                                          key={key}
                                          title={`${localizedBi(
                                            SALE_PAYMENT_METHOD_LABELS[method],
                                            method,
                                            lang,
                                          )} · ${tr(currencyMeta.name, lang)}`}
                                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[10.5px] font-medium leading-5 text-muted"
                                        >
                                          <Icon className="size-3" aria-hidden="true" />
                                          {localizedBi(
                                            PAYMENT_METHOD_SHORT_LABELS[method],
                                            method,
                                            lang,
                                          )}
                                          <span className="bidi-ltr num text-[10px] opacity-80">
                                            {currencyMeta.symbol}
                                          </span>
                                        </span>
                                      )
                                    })}
                                  </div>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-3.5">
                                <Badge tone={SALE_STATE_TONES[state]} dot>
                                  {localizedBi(SALE_STATE_LABELS[state], state, lang)}
                                </Badge>
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-3.5">
                                <span className="num text-[13px] font-semibold text-ink">
                                  {formatMoney(sale.totalDueMinor, code, lang)}
                                </span>
                              </td>
                              <td
                                className="whitespace-nowrap px-5 py-3.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="flex items-center justify-end gap-0.5">
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    className="size-9 text-muted hover:text-brand"
                                    title={s.viewDetailsTitle}
                                    aria-label={fill(s.viewDetailsAria, { no: sale.receiptNo })}
                                    icon={<Eye className="size-4" />}
                                    onClick={() => openDetail(sale.id)}
                                  />
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    className="size-9 text-muted hover:text-brand"
                                    title={s.reprintTitle}
                                    aria-label={fill(s.reprintAria, { no: sale.receiptNo })}
                                    icon={<Printer className="size-4" />}
                                    loading={printingId === sale.id}
                                    disabled={printingId !== null || rowReturnId !== null}
                                    onClick={() => void handlePrintFromList(sale)}
                                  />
                                  {state !== 'refunded' ? (
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      className="size-9 text-muted hover:bg-warning-soft hover:text-warning"
                                      title={s.returnTitleShort}
                                      aria-label={fill(s.returnAria, { no: sale.receiptNo })}
                                      icon={<RotateCcw className="size-4" />}
                                      loading={rowReturnId === sale.id}
                                      disabled={rowReturnId !== null || printingId !== null}
                                      onClick={() => void handleReturnFromRow(sale)}
                                    />
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </>
          )}
        </div>
      </div>

      {/* Invoice detail drawer */}
      <Drawer
        open={detailSaleId !== null}
        onClose={closeDetail}
        widthClass="max-w-[560px]"
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span>{s.drawerTitle}</span>
            {detailInvoiceNo ? (
              <span className="bidi-ltr num rounded-lg border border-line bg-surface-2 px-2 py-0.5 font-sans text-[12px] font-medium leading-5 text-muted">
                {detailInvoiceNo}
              </span>
            ) : null}
          </span>
        }
        description={s.drawerDescription}
        dismissible={!returnOpen && !receiptOpen}
        closeLabel={s.close}
        footer={
          detail ? (
            <>
              <Button
                variant="secondary"
                icon={<Printer className="size-4" />}
                onClick={openReceiptFromDrawer}
              >
                {s.reprintReceipt}
              </Button>
              <Button
                icon={<RotateCcw className="size-4" />}
                onClick={openReturnFromDrawer}
                disabled={!canReturn}
              >
                {s.returnButton}
              </Button>
            </>
          ) : undefined
        }
      >
        {detail ? (
          <div className="space-y-4">
            {detailError ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/30 bg-danger-soft px-4 py-3 text-[12px] leading-5 text-danger"
              >
                <p className="flex items-center gap-2">
                  <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
                  {fill(s.detailRefreshError, { error: detailError })}
                </p>
                <Button size="sm" variant="secondary" onClick={retryDetail}>
                  {s.retry}
                </Button>
              </div>
            ) : null}
            <SaleDetailContent
              sale={detail.sale}
              refunds={detail.refunds}
              lang={lang}
              s={s}
              cashierFallback={cashierFallback}
            />
          </div>
        ) : detailLoading ? (
          <DetailSkeleton label={s.loadingDetail} />
        ) : detailError ? (
          <div className="flex flex-col items-center justify-center rounded-[20px] border border-dashed border-line bg-surface-2 px-6 py-10 text-center">
            <div className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-danger-soft text-danger">
              <TriangleAlert className="size-5" aria-hidden="true" />
            </div>
            <p className="font-display text-[14px] font-semibold text-ink">
              {s.detailLoadErrorTitle}
            </p>
            <p className="mt-1 max-w-xs text-[12px] leading-5 text-muted">{detailError}</p>
            <Button className="mt-4" variant="secondary" onClick={retryDetail}>
              {s.retry}
            </Button>
          </div>
        ) : (
          <DetailSkeleton label={s.loadingDetail} />
        )}
      </Drawer>

      {returnOpen && detail ? (
        <ReturnSaleModal
          key={`${detail.sale.id}:${detail.refunds.length}`}
          sale={detail.sale}
          refunds={detail.refunds}
          lang={lang}
          s={s}
          onClose={() => setReturnOpen(false)}
          onReturned={handleReturned}
        />
      ) : null}

      <ReceiptModal
        open={receiptOpen}
        onClose={() => setReceiptOpen(false)}
        sale={receiptSale}
        returns={receiptReturns}
      />
    </div>
  )
}

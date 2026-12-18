/**
 * Paper receipt preview + modal (Barhomnz 2.0).
 *
 * Renders from the immutable receipt snapshot (`saleToReceiptDto` /
 * `refundToReceiptDto`) or directly from a `SaleDto` / `RefundDto`. Always
 * uses paper colours (white paper, dark ink, brand indigo accent) so it
 * looks identical in dark mode and when printed.
 *
 * `ReceiptModal` exposes Close / Print / Download PDF and is what the POS
 * and Sales pages import.
 */
import { useMemo, useState } from 'react'
import { Download, Printer, ReceiptText } from 'lucide-react'
import { toast } from 'sonner'
import type { CurrencyCode, ProductUnit, ReceiptDto, SaleDto } from '../../shared/types'
import type { ParsedSettingsV2, RefundDtoV2, RefundMethod, SaleDtoV2 } from '../lib/api'
import {
  refundToReceiptDto,
  saleToReceiptDto,
  type ReceiptDtoV2,
  type ReceiptItemDtoV2,
  type ReceiptPaymentDto,
} from '../lib/receiptFromSale'
import { printReceipt } from '../lib/receipt'
import { generateReceiptPdf } from '../lib/pdf'
import { saveBlob } from '../lib/download'
import {
  formatBusinessDate,
  formatDateTime,
  formatMoney,
  formatPercentBp,
  formatQty,
} from '../lib/format'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import receiptStrings from '../i18n/v2/receipt'
import { useAppStore } from '../store/useAppStore'
import { Modal } from './kit/Modal'
import { Button } from './kit/Button'
import { cn } from '../lib/cn'

/** One return row displayed in the receipt's returns block. */
export interface ReceiptReturnRow {
  id: number
  createdAt: string
  refundMethod?: RefundMethod | string
  totalMinor: number
  reasonText?: string | null
  restock?: boolean
  items?: Array<{
    saleItemId?: number
    qty: number
    nameEn?: string | null
    nameAr?: string | null
  }>
}

/** Accepts either the lightweight row or a full refund DTO (`/api/returns`). */
export type ReceiptReturnInput = ReceiptReturnRow | RefundDtoV2

function normalizeReturns(rows: ReceiptReturnInput[] | undefined): ReceiptReturnRow[] {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => {
    if (typeof (row as ReceiptReturnRow).totalMinor === 'number') {
      return row as ReceiptReturnRow
    }
    const refund = row as RefundDtoV2
    return {
      id: refund.id,
      createdAt: refund.createdAt,
      refundMethod: refund.refundMethod ?? refund.paymentMethod,
      totalMinor: refund.totalDueMinor,
      reasonText: refund.reasonText ?? refund.reason,
      restock: refund.items.length > 0 && refund.items.every((item) => item.restock),
      items: refund.items.map((item) => ({
        saleItemId: item.saleItemId,
        qty: item.qty,
        nameEn: item.nameEn,
        nameAr: item.nameAr,
      })),
    }
  })
}

export interface ReceiptViewProps {
  /** Pre-built receipt DTO (wins over `sale`/`refund` when supplied). */
  receipt?: ReceiptDtoV2 | ReceiptDto | null
  sale?: SaleDto | SaleDtoV2 | null
  refund?: RefundDtoV2 | null
  returns?: ReceiptReturnInput[]
  settings?: ParsedSettingsV2 | null
  printable?: boolean
  className?: string
}

function barcodeWidths(seed: string): number[] {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const widths: number[] = []
  for (let i = 0; i < 42; i++) {
    hash = Math.imul(hash ^ (i + 11), 2246822519) >>> 0
    widths.push((hash % 3) + 1)
  }
  return widths
}

function shopInfoFromSettings(settings: ParsedSettingsV2 | null | undefined) {
  if (!settings) return undefined
  return {
    nameEn: settings.shopNameEn,
    nameAr: settings.shopNameAr,
    phone: settings.shopPhone || null,
    address: settings.shopAddressEn || settings.shopAddressAr || null,
  }
}

/** Minimal refund receipt when the original sale DTO is not on hand. */
function refundOnlyReceipt(
  refund: RefundDtoV2,
  settings: ParsedSettingsV2 | null | undefined,
): ReceiptDtoV2 {
  const snapshot = refund.receiptSnapshot as unknown as Record<string, unknown> | null
  if (snapshot !== null && typeof snapshot === 'object') {
    const snap = snapshot as unknown as ReceiptDtoV2
    return {
      ...snap,
      items: Array.isArray(snap.items) ? (snap.items as ReceiptItemDtoV2[]) : [],
      isRefund: true,
      refundMethod: refund.refundMethod ?? refund.paymentMethod,
    }
  }
  const totalDueMinor = refund.totalDueMinor
  const payment: ReceiptPaymentDto = {
    method: refund.refundMethod ?? refund.paymentMethod,
    amountMinor: totalDueMinor,
  }
  return {
    shopNameEn: settings?.shopNameEn ?? 'Barhomnz',
    shopNameAr: settings?.shopNameAr ?? 'برهومنز',
    shopPhone: settings?.shopPhone || null,
    shopAddress: settings?.shopAddressEn || settings?.shopAddressAr || null,
    receiptNo: `REF-${refund.id}`,
    businessDate: refund.businessDate,
    createdAt: refund.createdAt,
    currency: refund.paymentCurrency,
    paymentMethod: refund.paymentMethod,
    items: refund.items.map((item) => ({
      nameEn: item.nameEn,
      nameAr: item.nameAr,
      sku: item.sku,
      qty: item.qty,
      lineTotalMinor: item.refundPaymentMinor,
      ...(item.taxPaymentMinor && item.taxPaymentMinor > 0
        ? { taxPaymentMinor: item.taxPaymentMinor }
        : {}),
    })),
    subtotalUsdCents: refund.subtotalUsdCents,
    convertedSubtotalMinor: refund.convertedSubtotalMinor,
    discountPaymentMinor: refund.discountPaymentMinor,
    totalDueMinor,
    rateUnitsPerUsd: refund.rateUnitsPerUsd,
    tenderedMinor: null,
    changeMinor: null,
    shamcashReceiptNo: null,
    isRefund: true,
    refundMethod: refund.refundMethod ?? refund.paymentMethod,
    note: refund.reasonText ?? refund.note,
    cashier: refund.actor,
    payments: [payment],
    taxUsdCents: refund.taxUsdCents ?? 0,
    taxPaymentMinor: refund.taxPaymentMinor ?? 0,
    receiptFooter: settings?.receiptFooter ?? null,
  }
}

function resolveReceipt(
  props: Pick<ReceiptViewProps, 'receipt' | 'sale' | 'refund' | 'settings'>,
): ReceiptDtoV2 | null {
  if (props.receipt) return props.receipt as ReceiptDtoV2
  if (props.refund) {
    if (props.sale) {
      return refundToReceiptDto(
        props.refund as never,
        props.sale,
        shopInfoFromSettings(props.settings),
      )
    }
    return refundOnlyReceipt(props.refund, props.settings)
  }
  if (props.sale) return saleToReceiptDto(props.sale)
  return null
}

function Row({
  label,
  value,
  bold,
  className,
}: {
  label: string
  value: string
  bold?: boolean
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-3',
        bold && 'font-semibold',
        className,
      )}
    >
      <span>{label}</span>
      <span className="num">{value}</span>
    </div>
  )
}

export function ReceiptView({
  receipt: receiptProp,
  sale,
  refund,
  returns = [],
  settings: settingsProp,
  printable = true,
  className,
}: ReceiptViewProps) {
  const { lang } = useI18n()
  const s = tr(receiptStrings, lang)
  const storeSettings = useAppStore((state) => state.settings)
  const settings = settingsProp ?? storeSettings
  const receipt = resolveReceipt({
    receipt: receiptProp,
    sale,
    refund,
    settings,
  })
  const returnRows = useMemo(() => normalizeReturns(returns), [returns])
  const bars = useMemo(
    () => barcodeWidths(receipt?.receiptNo ?? 'BH'),
    [receipt?.receiptNo],
  )
  if (!receipt) return null

  const code: CurrencyCode = receipt.currency
  const isRefund = receipt.isRefund === true
  const saleLines = sale && Array.isArray(sale.lines) ? sale.lines : []
  const items = Array.isArray(receipt.items) ? receipt.items : []
  const shopName = lang === 'ar' ? receipt.shopNameAr || 'برهومنز' : receipt.shopNameEn || 'Barhomnz'
  const otherShopName =
    lang === 'ar' ? receipt.shopNameEn : receipt.shopNameAr
  const address =
    receipt.shopAddress ||
    (lang === 'ar'
      ? receipt.shop?.shop_address_ar || receipt.shop?.shop_address_en
      : receipt.shop?.shop_address_en || receipt.shop?.shop_address_ar) ||
    null
  const phone = receipt.shopPhone || receipt.shop?.shop_phone || null
  const taxNumber =
    receipt.taxNumber ||
    (receipt as unknown as Record<string, unknown>)['taxNumber'] ||
    settings?.taxNumber ||
    null
  const currencyName =
    code === 'USD' ? s.currencyUsd : code === 'TL' ? s.currencyTl : s.currencySyp
  const unitLabel = (unit: ProductUnit | null | undefined): string | null => {
    switch (unit) {
      case 'piece':
        return s.unitPiece
      case 'dozen':
        return s.unitDozen
      case 'set':
        return s.unitSet
      case 'pack':
        return s.unitPack
      case 'kg':
        return s.unitKg
      case 'carton':
        return s.unitCarton
      default:
        return null
    }
  }
  const methodLabel = (method: string): string => {
    switch (method) {
      case 'shamcash':
        return s.methodShamcash
      case 'card':
        return s.methodCard
      case 'wallet':
        return s.methodWallet
      case 'credit':
        return s.methodCredit
      case 'points':
        return s.methodPoints
      default:
        return s.methodCash
    }
  }
  const reasonLabel = (text: string | null | undefined): string => {
    if (!text) return ''
    switch (text) {
      case 'defective':
        return s.reasonDefective
      case 'wrong_item':
        return s.reasonWrongItem
      case 'changed_mind':
        return s.reasonChangedMind
      case 'other':
        return s.reasonOther
      default:
        return text
    }
  }

  const taxPaymentMinor = receipt.taxPaymentMinor ?? 0
  const discountMinor = receipt.discountPaymentMinor ?? 0
  const taxUsdCents = receipt.taxUsdCents ?? 0
  const subtotalUsdMinor = taxUsdCents > 0 ? receipt.totalDueMinor - taxPaymentMinor : null
  const usdEquivalent =
    code !== 'USD'
      ? receipt.netUsdCents ??
        receipt.subtotalUsdCents ??
        (sale ? sale.netUsdCents : null)
      : null

  const explicitPayments =
    Array.isArray(receipt.payments) && receipt.payments.length > 0
      ? receipt.payments
      : null
  const legacyPayment: ReceiptPaymentDto = {
    method: (receipt.refundMethod ?? receipt.paymentMethod) as ReceiptPaymentDto['method'],
    amountMinor: receipt.totalDueMinor,
  }
  const payments = explicitPayments ?? [legacyPayment]
  const changeMinor = receipt.changeMinor ?? 0
  const showLegacyTendered =
    explicitPayments === null && receipt.tenderedMinor !== null && receipt.tenderedMinor !== undefined

  const pointsEarned = receipt.pointsEarned ?? 0
  const pointsRedeemed = receipt.pointsRedeemed ?? 0
  const footerText = receipt.receiptFooter || settings?.receiptFooter || s.thankYou
  const refundState = (sale as unknown as Record<string, unknown> | undefined)?.['refundState'] as
    | string
    | undefined
  const statusLabel = isRefund
    ? s.refundBanner
    : refundState === 'partially_refunded'
      ? s.statusPartiallyRefunded
      : refundState === 'refunded'
        ? s.statusRefunded
        : sale && sale.status === 'refunded'
          ? s.statusRefunded
          : null

  const returnedQtyForIndex = (index: number): number => {
    const saleItemId = saleLines[index]?.id
    if (saleItemId === undefined || returnRows.length === 0) return 0
    let total = 0
    for (const row of returnRows) {
      for (const item of row.items ?? []) {
        if (item.saleItemId === saleItemId) total += item.qty
      }
    }
    return total
  }

  const dateLine = receipt.businessDate
    ? `${formatBusinessDate(receipt.businessDate, lang)}${
        receipt.businessTime
          ? ` ${receipt.businessTime}`
          : receipt.createdAt
            ? ` · ${formatDateTime(receipt.createdAt, lang)}`
            : ''
      }`
    : receipt.createdAt
      ? formatDateTime(receipt.createdAt, lang)
      : ''

  return (
    <div
      id={printable ? 'receipt-print' : undefined}
      dir={lang === 'ar' ? 'rtl' : 'ltr'}
      style={{ color: '#15211e', backgroundColor: '#ffffff' }}
      className={cn(
        'mx-auto w-full max-w-[372px] rounded-[18px] border border-[#e6e0d4] bg-white px-5 py-5 shadow-sm',
        className,
      )}
    >
      <div className="text-center">
        <div className="mb-1.5 flex items-center justify-center gap-2">
          <img
            src="/brand/logo.svg"
            alt=""
            width={30}
            height={30}
            draggable={false}
            className="h-[30px] w-[30px] select-none rounded-[28%]"
          />
          <div className="text-start">
            <div
              className="font-display text-[22px] font-bold leading-7"
              style={{ color: '#312E81' }}
            >
              {shopName}
            </div>
            {otherShopName && otherShopName !== shopName ? (
              <div className="text-[10px] leading-4" style={{ color: '#64748B' }}>
                {otherShopName}
              </div>
            ) : null}
          </div>
        </div>
        <div className="text-[10.5px]" style={{ color: '#64748B' }}>
          {s.brandTagline}
        </div>
        {address ? (
          <div className="mt-1 text-[10.5px] leading-4" style={{ color: '#475569' }}>
            {address}
          </div>
        ) : null}
        <div
          className="mt-0.5 flex flex-wrap items-center justify-center gap-x-2 text-[10.5px]"
          style={{ color: '#475569' }}
        >
          {phone ? <span className="bidi-ltr">{phone}</span> : null}
          {taxNumber ? (
            <span>
              {s.taxNumber}: <span className="bidi-ltr">{String(taxNumber)}</span>
            </span>
          ) : null}
        </div>
      </div>

      <div className="my-3 border-t border-dashed border-[#c9c4b9]" />

      {isRefund ? (
        <div
          className="mb-2 rounded-lg px-2 py-1 text-center text-[11px] font-bold"
          style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}
        >
          {s.refundBanner}
          {receipt.originalReceiptNo ? (
            <div className="mt-0.5 text-[9.5px] font-normal">
              {s.originalReceipt} : <span className="bidi-ltr">{receipt.originalReceiptNo}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        className="grid grid-cols-2 gap-x-2 gap-y-1 text-[10.5px] leading-5"
        style={{ color: '#334155' }}
      >
        <div>
          {s.invoiceNo}:{' '}
          <span className="bidi-ltr font-semibold" style={{ color: '#0F172A' }}>
            {receipt.receiptNo}
          </span>
        </div>
        <div className="text-end">{dateLine}</div>
        <div className="text-end col-span-2">
          {s.currency}: {currencyName} ({code})
        </div>
        {receipt.cashier ? (
          <div className="col-span-2">
            {s.cashier}: {receipt.cashier}
          </div>
        ) : null}
        {receipt.customerName ? (
          <div className="col-span-2">
            {s.customer}: {receipt.customerName}
          </div>
        ) : null}
        {statusLabel ? (
          <div
            className="col-span-2 font-medium"
            style={{ color: isRefund || refundState ? '#BE123C' : '#0F172A' }}
          >
            {s.status}: {statusLabel}
          </div>
        ) : null}
      </div>

      <table className="mt-3 w-full border-collapse text-[10.5px]">
        <thead>
          <tr
            className="border-y border-[#c9c4b9] text-[10px]"
            style={{ color: '#475569' }}
          >
            <th className="py-1.5 text-start font-medium">{s.item}</th>
            <th className="py-1.5 text-center font-medium">{s.qty}</th>
            <th className="py-1.5 text-end font-medium">{s.lineTotal}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => {
            const lineDetail = item as ReceiptItemDtoV2
            const saleLine = saleLines[index]
            const rawSaleLine = saleLine as unknown as Record<string, unknown> | undefined
            const qty = formatQty(item.qty, lang)
            const unit = unitLabel(item.unit)
            const primary =
              (lang === 'ar' ? item.nameAr || item.nameEn : item.nameEn || item.nameAr) ||
              item.sku ||
              '—'
            const secondary =
              lang === 'ar'
                ? item.nameEn && item.nameEn !== item.nameAr
                  ? item.nameEn
                  : null
                : item.nameAr && item.nameAr !== item.nameEn
                  ? item.nameAr
                  : null
            const unitPriceMinor = lineDetail.unitPriceMinor ?? saleLine?.unitPriceMinor
            const discountMinorLine =
              lineDetail.discountMinor ??
              (saleLine && saleLine.allocatedDiscountPaymentMinor > 0
                ? saleLine.allocatedDiscountPaymentMinor
                : undefined)
            const taxRateBp =
              lineDetail.taxRateBp ?? (rawSaleLine?.['taxRateBp'] as number | undefined) ?? 0
            const returnedQty = returnedQtyForIndex(index)
            const metaParts: string[] = []
            if (unitPriceMinor !== undefined && unitPriceMinor > 0) {
              metaParts.push(formatMoney(unitPriceMinor, code, lang))
            }
            if (discountMinorLine !== undefined && discountMinorLine > 0) {
              metaParts.push(`${s.discount} -${formatMoney(discountMinorLine, code, lang)}`)
            }
            if (taxRateBp > 0) {
              metaParts.push(`${s.tax} ${formatPercentBp(taxRateBp, 0, lang)}`)
            }
            return (
              <tr key={`${item.sku}-${index}`} className="align-top">
                <td className="border-b border-dotted border-[#e3dfd6] py-2">
                  <div className="font-medium leading-5" style={{ color: '#0F172A' }}>
                    {primary}
                  </div>
                  {secondary ? (
                    <div className="text-[9.5px] leading-4" style={{ color: '#64748B' }}>
                      {secondary}
                    </div>
                  ) : null}
                  {metaParts.length > 0 ? (
                    <div className="text-[9.5px] leading-4" style={{ color: '#64748B' }}>
                      {metaParts.join(' · ')}
                    </div>
                  ) : null}
                  {returnedQty > 0 ? (
                    <div className="text-[9.5px] leading-4" style={{ color: '#BE123C' }}>
                      {s.returnedQty}: {formatQty(returnedQty, lang)}
                    </div>
                  ) : null}
                </td>
                <td className="num border-b border-dotted border-[#e3dfd6] py-2 text-center">
                  {qty}
                  {unit ? <div className="text-[9px] text-[#64748B]">{unit}</div> : null}
                </td>
                <td className="num border-b border-dotted border-[#e3dfd6] py-2 text-end font-medium">
                  {formatMoney(item.lineTotalMinor, code, lang)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>

      <div className="mt-2.5 space-y-1 text-[11px]">
        <Row label={s.subtotal} value={formatMoney(receipt.convertedSubtotalMinor, code, lang)} />
        {discountMinor > 0 ? (
          <Row label={s.discount} value={`- ${formatMoney(discountMinor, code, lang)}`} />
        ) : null}
        {taxPaymentMinor > 0 ? (
          <Row
            label={`${s.tax}${receipt.taxInclusive ? ` (${s.taxInclusive})` : ''}`}
            value={formatMoney(taxPaymentMinor, code, lang)}
          />
        ) : null}
        {subtotalUsdMinor !== null && taxPaymentMinor > 0 && !receipt.taxInclusive ? (
          <Row
            label={s.subtotalExTax}
            value={formatMoney(subtotalUsdMinor, code, lang)}
            className="text-[9.5px] text-[#64748B]"
          />
        ) : null}
        <div
          className="mt-1.5 flex items-center justify-between border-t pt-2 font-display text-[17px] font-bold"
          style={{ borderColor: '#312E81', color: '#312E81' }}
        >
          <span>{s.total}</span>
          <span className="num">{formatMoney(receipt.totalDueMinor, code, lang)}</span>
        </div>
        {code !== 'USD' && usdEquivalent !== null ? (
          <div className="flex items-center justify-between text-[9.5px]" style={{ color: '#64748B' }}>
            <span>{s.usdEquivalent}</span>
            <span className="num">{formatMoney(usdEquivalent, 'USD', lang)}</span>
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 space-y-1 border-t border-dashed border-[#c9c4b9] pt-2 text-[10.5px]">
        {payments.map((payment, index) => (
          <Row
            key={`${payment.method}-${index}`}
            label={
              payment.method === 'points' && payment.points && payment.points > 0
                ? `${methodLabel(payment.method)} (${payment.points} ${s.pointsUnit})`
                : methodLabel(payment.method)
            }
            value={formatMoney(payment.amountMinor, code, lang)}
          />
        ))}
        {showLegacyTendered ? (
          <Row
            label={s.tendered}
            value={formatMoney(receipt.tenderedMinor ?? 0, code, lang)}
          />
        ) : null}
        {changeMinor > 0 ? (
          <Row label={s.change} value={formatMoney(changeMinor, code, lang)} />
        ) : null}
        {pointsEarned > 0 ? (
          <div className="text-[9.5px]" style={{ color: '#047857' }}>
            {s.pointsEarned}: <span className="num">+{pointsEarned}</span>
          </div>
        ) : null}
        {pointsRedeemed > 0 ? (
          <div className="text-[9.5px]" style={{ color: '#475569' }}>
            {s.pointsRedeemed}: <span className="num">{pointsRedeemed}</span>
          </div>
        ) : null}
      </div>

      {returnRows.length > 0 ? (
        <div
          className="mt-2.5 space-y-1 border-t border-dashed border-[#c9c4b9] pt-2 text-[9.5px]"
          style={{ color: '#64748B' }}
        >
          <div className="font-medium" style={{ color: '#0F172A' }}>
            {s.returnsHistory}
          </div>
          {returnRows.map((row) => (
            <div key={row.id} className="flex items-center justify-between gap-2">
              <span>
                {row.createdAt ? formatDateTime(row.createdAt, lang) : ''}
                {row.refundMethod ? ` · ${methodLabel(String(row.refundMethod))}` : ''}
                {row.restock === true ? ` · ${s.restocked}` : ''}
                {row.reasonText
                  ? ` · ${reasonLabel(row.reasonText) || row.reasonText}`
                  : ''}
              </span>
              <span className="num">- {formatMoney(row.totalMinor, code, lang)}</span>
            </div>
          ))}
        </div>
      ) : null}

      {receipt.note ? (
        <div
          className="mt-2.5 rounded-lg px-2.5 py-1.5 text-[9.5px] leading-4"
          style={{ backgroundColor: '#F1F5F9', color: '#475569' }}
        >
          {s.note}: {receipt.note}
        </div>
      ) : null}

      <div className="mt-4 flex flex-col items-center gap-1.5 text-center">
        <div className="flex h-8 items-end gap-[2px]" aria-hidden="true">
          {bars.map((w, i) => (
            <span
              key={i}
              style={{
                width: `${w}px`,
                height: i % 7 === 0 ? '26px' : '22px',
                backgroundColor: '#0F172A',
              }}
              className="inline-block"
            />
          ))}
        </div>
        <div
          className="bidi-ltr text-[10px] tracking-[0.18em]"
          style={{ color: '#475569' }}
        >
          {receipt.receiptNo}
        </div>
        <p className="mt-1.5 max-w-[280px] text-[10.5px] leading-5" style={{ color: '#334155' }}>
          {footerText}
        </p>
        <p className="text-[9px]" style={{ color: '#94A3B8' }}>
          {receipt.createdAt ? `${formatDateTime(receipt.createdAt, lang)} · ` : ''}
          {s.poweredBy}
        </p>
      </div>
    </div>
  )
}

export interface ReceiptModalProps {
  open: boolean
  onClose: () => void
  sale?: SaleDto | SaleDtoV2 | null
  refund?: RefundDtoV2 | null
  returns?: ReceiptReturnInput[]
}

export function ReceiptModal({ open, onClose, sale, refund, returns }: ReceiptModalProps) {
  const { lang } = useI18n()
  const s = tr(receiptStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const [downloading, setDownloading] = useState(false)

  const receipt = useMemo(
    () =>
      resolveReceipt({
        receipt: null,
        sale: sale ?? null,
        refund: refund ?? null,
        settings,
      }),
    [sale, refund, settings],
  )

  if (!open || !receipt) return null

  const isRefund = refund !== null && refund !== undefined
  const printOptions = {
    lang,
    ...(isRefund
      ? { kind: 'refund' as const, originalReceiptNo: sale?.receiptNo }
      : {}),
    ...(receipt.receiptFooter || settings?.receiptFooter
      ? { footerText: receipt.receiptFooter || settings?.receiptFooter }
      : {}),
  }

  const handlePrint = () => {
    try {
      printReceipt(receipt as unknown as ReceiptDto, printOptions)
    } catch {
      toast.error(s.pdfError)
    }
  }

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    try {
      const blob = await generateReceiptPdf(receipt as unknown as ReceiptDto, printOptions)
      const filename = `receipt-${(isRefund ? 'refund-' : '') + receipt.receiptNo}.pdf`
      const saved = await saveBlob(blob, filename)
      if (saved) toast.success(s.pdfSaved)
      else toast.info(s.pdfCanceled)
    } catch {
      toast.error(s.pdfError)
    } finally {
      setDownloading(false)
    }
  }

  const description = s.modalDescription.replace('{no}', receipt.receiptNo)

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={s.modalTitle}
      description={description}
      icon={<ReceiptText className="size-5" />}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {s.close}
          </Button>
          <Button
            variant="secondary"
            loading={downloading}
            icon={<Download className="size-4" />}
            onClick={() => void handleDownload()}
          >
            {s.downloadPdf}
          </Button>
          <Button icon={<Printer className="size-4" />} onClick={handlePrint}>
            {s.print}
          </Button>
        </>
      }
    >
      <div className="flex justify-center rounded-2xl bg-[#EEF2FF] p-4 dark:bg-[#0B1020]">
        <ReceiptView
          receipt={receipt}
          sale={sale}
          refund={refund}
          returns={returns}
          settings={settings}
        />
      </div>
      <p className="no-print mt-3 text-center text-[11.5px] text-muted">{s.printHint}</p>
    </Modal>
  )
}

export default ReceiptView

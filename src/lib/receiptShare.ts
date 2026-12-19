/**
 * Plain-text receipt sharing (copy-to-clipboard / WhatsApp).
 *
 * Pure module: builds a clean multi-line summary from the receipt snapshot
 * (or the lightweight `SaleDto` mapped receipt) without touching the DOM or
 * browser APIs, so it is safe to unit-test and reuse anywhere.
 *
 * Every field is treated defensively: missing receipt/shop fields simply
 * drop their line instead of producing "undefined" in the shared text.
 */
import type { CurrencyCode } from '../../shared/types'
import { formatBusinessDate, formatDateTime, formatMoney, formatQty } from './format'

export type ReceiptShareLang = 'ar' | 'en'

/** One payment row as it may appear on a receipt or sale DTO. */
export interface ReceiptSharePayment {
  method?: string | null
  amountMinor?: number | null
  currency?: CurrencyCode | string | null
  appliedInvoiceMinor?: number | null
  tenderedMinor?: number | null
  changeMinor?: number | null
  tenderedInvoiceMinor?: number | null
  changeInvoiceMinor?: number | null
  points?: number | null
  reference?: string | null
  shamcashReceiptNo?: string | null
}

export interface ReceiptShareAppliedPromotion {
  name?: string | null
  discountMinor?: number | null
}

export interface ReceiptShareItem {
  nameEn?: string | null
  nameAr?: string | null
  sku?: string | null
  qty?: number | null
  unit?: string | null
  unitPriceMinor?: number | null
  lineTotalMinor?: number | null
}

/**
 * Receipt-like input. `ReceiptDtoV2`/`ReceiptDto` are structurally accepted
 * (the v3 promo fields are optional extras read defensively).
 */
export interface ReceiptShareInput {
  shopNameEn?: string | null
  shopNameAr?: string | null
  shopPhone?: string | null
  shopAddress?: string | null
  taxNumber?: string | null
  receiptNo?: string | null
  businessDate?: string | null
  businessTime?: string | null
  createdAt?: string | null
  currency?: CurrencyCode | string | null
  paymentMethod?: string | null
  refundMethod?: string | null
  items?: ReceiptShareItem[] | null
  subtotalUsdCents?: number | null
  convertedSubtotalMinor?: number | null
  discountPaymentMinor?: number | null
  promoDiscountPaymentMinor?: number | null
  promoDiscountUsdCents?: number | null
  appliedPromotions?: ReceiptShareAppliedPromotion[] | null
  totalDueMinor?: number | null
  rateUnitsPerUsd?: string | null
  tenderedMinor?: number | null
  changeMinor?: number | null
  taxPaymentMinor?: number | null
  taxUsdCents?: number | null
  taxInclusive?: boolean | null
  netUsdCents?: number | null
  isRefund?: boolean | null
  originalReceiptNo?: string | null
  note?: string | null
  cashier?: string | null
  customerName?: string | null
  receiptFooter?: string | null
  payments?: ReceiptSharePayment[] | null
}

/** Caller-supplied overrides (settings shop info, enriched payment rows...). */
export interface ReceiptShareOptions {
  shopName?: string | null
  tagline?: string | null
  phone?: string | null
  address?: string | null
  footerText?: string | null
  payments?: ReceiptSharePayment[] | null
  appliedPromotions?: ReceiptShareAppliedPromotion[] | null
  promoDiscountPaymentMinor?: number | null
  includePoweredBy?: boolean
}

interface ShareLabels {
  invoiceNo: string
  date: string
  currency: string
  cashier: string
  customer: string
  status: string
  refundBanner: string
  originalReceipt: string
  item: string
  subtotal: string
  discount: string
  promoDiscount: string
  tax: string
  taxInclusive: string
  subtotalExTax: string
  usdEquivalent: string
  total: string
  paidBy: string
  tendered: string
  change: string
  note: string
  thankYou: string
  poweredBy: string
  currencyNames: Record<CurrencyCode, string>
  methods: Record<string, string>
  units: Record<string, string>
}

const AR: ShareLabels = {
  invoiceNo: 'رقم الفاتورة',
  date: 'التاريخ',
  currency: 'العملة',
  cashier: 'البائع',
  customer: 'العميل',
  status: 'الحالة',
  refundBanner: 'إيصال استرداد',
  originalReceipt: 'الإيصال الأصلي',
  item: 'الصنف',
  subtotal: 'المجموع الفرعي',
  discount: 'الخصم',
  promoDiscount: 'عروض ترويجية',
  tax: 'الضريبة',
  taxInclusive: 'شاملة',
  subtotalExTax: 'المجموع (بدون الضريبة)',
  usdEquivalent: 'ما يعادل بالدولار الأمريكي',
  total: 'الإجمالي المستحق',
  paidBy: 'طريقة الدفع',
  tendered: 'المدفوع',
  change: 'الباقي للعميل',
  note: 'ملاحظة',
  thankYou: 'شكرًا لتسوقكم معنا',
  poweredBy: 'تم إنشاؤه بواسطة Barhomnz',
  currencyNames: { USD: 'دولار أمريكي', TL: 'ليرة تركية', SYP: 'ليرة سورية' },
  methods: {
    cash: 'نقدي',
    shamcash: 'شام كاش',
    card: 'بطاقة',
    wallet: 'محفظة',
    credit: 'آجل',
    points: 'نقاط',
  },
  units: {
    piece: 'قطعة',
    dozen: 'دستة',
    set: 'طقم',
    pack: 'سيريه',
    kg: 'كيلوغرام',
    carton: 'كرت',
  },
}

const EN: ShareLabels = {
  invoiceNo: 'Invoice no.',
  date: 'Date',
  currency: 'Currency',
  cashier: 'Seller',
  customer: 'Customer',
  status: 'Status',
  refundBanner: 'REFUND RECEIPT',
  originalReceipt: 'Original receipt',
  item: 'Item',
  subtotal: 'Subtotal',
  discount: 'Discount',
  promoDiscount: 'Promotions',
  tax: 'Tax',
  taxInclusive: 'inclusive',
  subtotalExTax: 'Subtotal (excl. tax)',
  usdEquivalent: 'USD equivalent',
  total: 'Total due',
  paidBy: 'Payment',
  tendered: 'Tendered',
  change: 'Change',
  note: 'Note',
  thankYou: 'Thank you for shopping with us',
  poweredBy: 'Generated by Barhomnz',
  currencyNames: { USD: 'US Dollar', TL: 'Turkish Lira', SYP: 'Syrian Pound' },
  methods: {
    cash: 'Cash',
    shamcash: 'ShamCash',
    card: 'Card',
    wallet: 'Wallet',
    credit: 'Credit',
    points: 'Points',
  },
  units: {
    piece: 'pc',
    dozen: 'dozen',
    set: 'set',
    pack: 'pack',
    kg: 'kg',
    carton: 'carton',
  },
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function nullableNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function currencyOf(value: unknown, fallback: CurrencyCode): CurrencyCode {
  return value === 'USD' || value === 'TL' || value === 'SYP' ? value : fallback
}

/** Plain money text without the LTR isolate marks `formatMoney` adds. */
export function shareMoney(
  minor: number,
  currency: CurrencyCode,
  lang: ReceiptShareLang,
): string {
  return formatMoney(minor, currency, lang).replace(/[\u2066\u2069]/g, '')
}

function methodName(labels: ShareLabels, method: string | null | undefined): string {
  const key = text(method) ?? 'cash'
  return labels.methods[key] ?? key
}

function itemName(item: ReceiptShareItem, lang: ReceiptShareLang): string {
  const ar = text(item.nameAr)
  const en = text(item.nameEn)
  const primary = lang === 'ar' ? ar || en : en || ar
  return primary || text(item.sku) || '—'
}

function shareDate(receipt: ReceiptShareInput, lang: ReceiptShareLang): string {
  const businessDate = text(receipt.businessDate)
  const businessTime = text(receipt.businessTime)
  if (businessDate) {
    const date = formatBusinessDate(businessDate, lang)
    if (businessTime && /^\d{2}:\d{2}$/.test(businessTime)) return `${date} ${businessTime}`
    return date
  }
  const createdAt = text(receipt.createdAt)
  if (createdAt) return formatDateTime(createdAt, lang)
  return ''
}

/**
 * Build a clean multi-line receipt summary for clipboard/WhatsApp sharing.
 * Pure and deterministic; missing fields are omitted.
 */
export function buildReceiptShareText(
  receipt: ReceiptShareInput | null | undefined,
  lang: ReceiptShareLang,
  opts: ReceiptShareOptions = {},
): string {
  if (!receipt) return ''
  const labels = lang === 'ar' ? AR : EN
  const code = currencyOf(receipt.currency, 'USD')
  const isRefund = receipt.isRefund === true
  const lines: string[] = []

  const shopName =
    text(opts.shopName) ??
    (lang === 'ar'
      ? text(receipt.shopNameAr) ?? text(receipt.shopNameEn)
      : text(receipt.shopNameEn) ?? text(receipt.shopNameAr)) ??
    (lang === 'ar' ? 'برهومنز' : 'Barhomnz')

  lines.push(isRefund ? `${shopName} — ${labels.refundBanner}` : shopName)
  const tagline = text(opts.tagline)
  if (tagline) lines.push(tagline)
  const address =
    text(opts.address) ??
    text(receipt.shopAddress) ??
    null
  if (address) lines.push(address)
  const phone = text(opts.phone) ?? text(receipt.shopPhone)
  if (phone) lines.push(phone)
  lines.push('────────────────────')

  const receiptNo = text(receipt.receiptNo)
  if (receiptNo) lines.push(`${labels.invoiceNo}: ${receiptNo}`)
  const date = shareDate(receipt, lang)
  if (date) lines.push(`${labels.date}: ${date}`)
  lines.push(
    `${labels.currency}: ${labels.currencyNames[code]} (${code})`,
  )
  const cashier = text(receipt.cashier)
  if (cashier) lines.push(`${labels.cashier}: ${cashier}`)
  const customer = text(receipt.customerName)
  if (customer) lines.push(`${labels.customer}: ${customer}`)
  if (isRefund) lines.push(`${labels.status}: ${labels.refundBanner}`)
  const originalNo = text(receipt.originalReceiptNo)
  if (isRefund && originalNo) lines.push(`${labels.originalReceipt}: ${originalNo}`)
  lines.push('────────────────────')

  const items = Array.isArray(receipt.items) ? receipt.items : []
  for (const item of items) {
    const qty = num(item.qty, 0)
    const lineTotal = num(item.lineTotalMinor, 0)
    const unitPrice = nullableNum(item.unitPriceMinor) ?? (qty > 0 ? Math.round(lineTotal / qty) : lineTotal)
    const unit = item.unit ? labels.units[item.unit] ?? null : null
    const qtyText = `${formatQty(qty, lang)}${unit ? ` ${unit}` : ''}`
    lines.push(
      `• ${itemName(item, lang)}: ${qtyText} × ${shareMoney(unitPrice, code, lang)} = ${shareMoney(lineTotal, code, lang)}`,
    )
  }
  lines.push('────────────────────')

  const subtotalMinor = num(receipt.convertedSubtotalMinor, 0)
  const discountMinor = num(receipt.discountPaymentMinor, 0)
  const promoMinor = Math.max(
    0,
    num(opts.promoDiscountPaymentMinor ?? receipt.promoDiscountPaymentMinor, 0),
  )
  const taxMinor = num(receipt.taxPaymentMinor, 0)
  const totalDueMinor = num(receipt.totalDueMinor, 0)
  const taxInclusive = receipt.taxInclusive === true
  const taxUsdCents = num(receipt.taxUsdCents, 0)
  const subtotalExTax =
    taxUsdCents > 0 && taxMinor > 0 && !taxInclusive
      ? totalDueMinor - taxMinor
      : null

  lines.push(`${labels.subtotal}: ${shareMoney(subtotalMinor, code, lang)}`)
  const promotions =
    opts.appliedPromotions ?? receipt.appliedPromotions ?? []
  if (promoMinor > 0) {
    const promoNames = promotions
      .map((promo) => text(promo.name))
      .filter((name): name is string => name !== null)
    const suffix = promoNames.length > 0 ? ` (${promoNames.join('، ')})` : ''
    lines.push(`${labels.promoDiscount}${suffix}: ${shareMoney(-promoMinor, code, lang)}`)
  }
  if (discountMinor > 0) {
    lines.push(`${labels.discount}: ${shareMoney(-discountMinor, code, lang)}`)
  }
  if (taxMinor > 0) {
    lines.push(
      `${labels.tax}${taxInclusive ? ` (${labels.taxInclusive})` : ''}: ${shareMoney(taxMinor, code, lang)}`,
    )
  }
  if (subtotalExTax !== null) {
    lines.push(`${labels.subtotalExTax}: ${shareMoney(subtotalExTax, code, lang)}`)
  }
  lines.push(`${labels.total}: ${shareMoney(totalDueMinor, code, lang)}`)

  const usdEquivalent =
    code !== 'USD'
      ? nullableNum(receipt.netUsdCents) ?? nullableNum(receipt.subtotalUsdCents)
      : null
  if (code !== 'USD' && usdEquivalent !== null) {
    lines.push(`${labels.usdEquivalent}: ${shareMoney(usdEquivalent, 'USD', lang)}`)
  }

  const payments = (opts.payments ?? receipt.payments ?? []).filter(
    (row): row is ReceiptSharePayment => row !== null && typeof row === 'object',
  )
  if (payments.length > 0) {
    lines.push('────────────────────')
    lines.push(labels.paidBy)
    for (const payment of payments) {
      const payCode = currencyOf(payment.currency, code)
      const amountMinor = num(payment.amountMinor, 0)
      const parts: string[] = [
        `• ${methodName(labels, payment.method)} (${payCode}): ${shareMoney(amountMinor, payCode, lang)}`,
      ]
      const applied = nullableNum(payment.appliedInvoiceMinor)
      if (payCode !== code && applied !== null) {
        parts.push(`≈ ${shareMoney(applied, code, lang)}`)
      }
      const tendered = nullableNum(payment.tenderedMinor)
      const changeRow = nullableNum(payment.changeMinor)
      if (payCode !== code) {
        if (tendered !== null && tendered > 0) {
          parts.push(`${labels.tendered}: ${shareMoney(tendered, payCode, lang)}`)
        }
        if (changeRow !== null && changeRow > 0) {
          parts.push(`${labels.change}: ${shareMoney(changeRow, payCode, lang)}`)
        } else {
          const changeInvoice = nullableNum(payment.changeInvoiceMinor)
          if (changeInvoice !== null && changeInvoice > 0) {
            parts.push(`${labels.change}: ${shareMoney(changeInvoice, code, lang)}`)
          }
        }
      }
      lines.push(parts.join(' · '))
    }
  } else {
    const tendered = nullableNum(receipt.tenderedMinor)
    const change = nullableNum(receipt.changeMinor)
    if (tendered !== null && tendered > 0) {
      lines.push(`${labels.tendered}: ${shareMoney(tendered, code, lang)}`)
    }
    if (change !== null && change > 0) {
      lines.push(`${labels.change}: ${shareMoney(change, code, lang)}`)
    }
  }

  const note = text(receipt.note)
  if (note) lines.push(`${labels.note}: ${note}`)
  lines.push('────────────────────')
  const footer = text(opts.footerText) ?? text(receipt.receiptFooter) ?? labels.thankYou
  if (footer) lines.push(footer)
  if (opts.includePoweredBy !== false) lines.push(labels.poweredBy)

  return lines.join('\n')
}

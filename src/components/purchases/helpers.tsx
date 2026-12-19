/**
 * Small shared helpers for the Purchases page and its modals/drawers.
 */
import type { ReactNode } from 'react'
import { CircleAlert, RefreshCw } from 'lucide-react'
import { ApiRequestError } from '../../lib/api'
import { formatDate, formatDateTime, formatNumber } from '../../lib/format'
import type { Lang } from '../../i18n/en'
import { Button } from '../kit'
import type purchasesStrings from '../../i18n/v2/purchases'

export type PurchasesStrings = (typeof purchasesStrings)['ar']

/** Stable reason codes accepted by `POST /api/purchase-returns`. */
export const RETURN_REASON_CODES = ['damaged', 'expired', 'wrong_item', 'other'] as const
export type ReturnReasonCode = (typeof RETURN_REASON_CODES)[number]

export function isReturnReasonCode(value: string): value is ReturnReasonCode {
  return (RETURN_REASON_CODES as readonly string[]).includes(value)
}

/**
 * Human label for a return reason: known stable codes are localized, any
 * custom free text is shown as-is.
 */
export function returnReasonLabel(
  reason: string | null | undefined,
  strings: PurchasesStrings,
  lang: Lang,
): string {
  const text = reason?.trim() ?? ''
  if (!text) return ''
  if (isReturnReasonCode(text)) return strings.returns.reasons[text]
  if (lang === 'ar' && text === 'other') return strings.returns.reasons.other
  return text
}

/** Product/line name with cross-language fallback. */
export function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

/** Best-effort human message for an API/network failure. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiRequestError) return err.message || err.code
  if (err instanceof Error && err.message) return err.message
  return ''
}

export function ordersLabel(n: number, lang: Lang): string {
  const safe = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
  if (lang === 'en') return `${formatNumber(safe, 0, 0, lang)} ${safe === 1 ? 'order' : 'orders'}`
  if (safe === 0) return 'لا أوامر'
  if (safe === 1) return 'أمر واحد'
  if (safe === 2) return 'أمران'
  if (safe >= 3 && safe <= 10) return `${formatNumber(safe, 0, 0, lang)} أوامر`
  return `${formatNumber(safe, 0, 0, lang)} أمرًا`
}

export function poItemsLabel(n: number, lang: Lang): string {
  const safe = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
  if (lang === 'en') return `${formatNumber(safe, 0, 0, lang)} ${safe === 1 ? 'item' : 'items'}`
  if (safe === 0) return 'لا أصناف'
  if (safe === 1) return 'صنف واحد'
  if (safe === 2) return 'صنفان'
  if (safe >= 3 && safe <= 10) return `${formatNumber(safe, 0, 0, lang)} أصناف`
  return `${formatNumber(safe, 0, 0, lang)} صنفًا`
}

export function supplierCountLabel(n: number, lang: Lang): string {
  const safe = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
  if (lang === 'en')
    return `${formatNumber(safe, 0, 0, lang)} ${safe === 1 ? 'supplier' : 'suppliers'}`
  if (safe === 0) return 'لا موردين'
  if (safe === 1) return 'مورد واحد'
  if (safe === 2) return 'موردان'
  if (safe >= 3 && safe <= 10) return `${formatNumber(safe, 0, 0, lang)} موردون`
  return `${formatNumber(safe, 0, 0, lang)} موردًا`
}

export function invoicesLabel(n: number, lang: Lang): string {
  const safe = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
  const text = formatNumber(safe, 0, 0, lang)
  if (lang === 'en') return `${text} ${safe === 1 ? 'invoice' : 'invoices'}`
  if (safe === 0) return 'لا فواتير'
  if (safe === 1) return 'فاتورة واحدة'
  if (safe === 2) return 'فاتورتان'
  if (safe >= 3 && safe <= 10) return `${text} فواتير`
  return `${text} فاتورة`
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2.5">
      <h3 className="font-display text-[13px] font-semibold text-ink">{children}</h3>
      <span className="h-px flex-1 bg-line" aria-hidden="true" />
    </div>
  )
}

export function InlineRefreshError({
  message,
  prefix,
  retryLabel,
  onRetry,
}: {
  message: string
  prefix: string
  retryLabel: string
  onRetry: () => void
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
    >
      <span className="inline-flex items-center gap-1.5">
        <CircleAlert className="size-4 shrink-0" />
        {prefix}: {message}
      </span>
      <Button
        variant="ghost"
        size="sm"
        icon={<RefreshCw className="size-3.5" />}
        onClick={onRetry}
        className="h-8 text-danger hover:bg-danger-soft"
      >
        {retryLabel}
      </Button>
    </div>
  )
}

export function isoLocalDate(instant?: string): string {
  const date = instant ? new Date(instant) : new Date()
  if (Number.isNaN(date.getTime())) return isoLocalDate()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Format an ISO timestamp or `YYYY-MM-DD` business date for display; returns
 * null when empty/unparseable so callers can show their localized fallback.
 */
export function formatMaybeDate(value: string | null | undefined, lang: Lang): string | null {
  if (!value) return null
  const text = formatDate(value, 'medium', lang)
  return text || null
}

/** Localized date + time for a timestamp row; raw text when unparseable. */
export function formatTimestamp(value: string, lang: Lang): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDateTime(value, lang)
}

/** Local noon timestamp for a `YYYY-MM-DD` value, or null when malformed. */
export function expectedDateToMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return null
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  const date = new Date(y, m - 1, d, 12, 0, 0, 0)
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== y ||
    date.getMonth() !== m - 1 ||
    date.getDate() !== d
  ) {
    return null
  }
  return date.getTime()
}

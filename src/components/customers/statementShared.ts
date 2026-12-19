/**
 * Shared helpers for the customer account statement (modal + print).
 *
 * The statement API returns a `detail` union keyed by the document kind; these
 * helpers narrow it defensively (the UI must never crash on a missing or
 * unexpected detail shape) and derive the document/type labels shown in both
 * the on-screen table and the printed statement.
 */
import type {
  PartyStatementPurchaseDetailDto,
  PartyStatementRowDto,
  PartyStatementSaleDetailDto,
  PartyStatementVoucherDetailDto,
} from '../../lib/api'
import { SALE_PAYMENT_METHOD_LABELS, UNIT_LABELS } from '../../lib/constants'
import { formatMoney } from '../../lib/format'
import type { CurrencyCode } from '../../../shared/types'
import type { Lang } from '../../i18n/en'
import type { CustomersStrings } from '../../i18n/v2/customers'

export type StatementDetailKind = 'sale' | 'purchase' | 'voucher' | 'none'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

export function detailKindOf(row: PartyStatementRowDto): StatementDetailKind {
  const detail = asRecord(row.detail)
  if (!detail) return 'none'
  if ('receiptNo' in detail || 'saleId' in detail) return 'sale'
  if ('purchaseId' in detail) return 'purchase'
  if ('voucherNo' in detail) return 'voucher'
  return 'none'
}

export function saleDetailOf(row: PartyStatementRowDto): PartyStatementSaleDetailDto | null {
  const detail = asRecord(row.detail)
  if (!detail) return null
  if ('receiptNo' in detail || 'saleId' in detail) {
    return detail as unknown as PartyStatementSaleDetailDto
  }
  return null
}

export function purchaseDetailOf(
  row: PartyStatementRowDto,
): PartyStatementPurchaseDetailDto | null {
  const detail = asRecord(row.detail)
  if (!detail) return null
  if ('purchaseId' in detail) return detail as unknown as PartyStatementPurchaseDetailDto
  return null
}

export function voucherDetailOf(
  row: PartyStatementRowDto,
): PartyStatementVoucherDetailDto | null {
  const detail = asRecord(row.detail)
  if (!detail) return null
  if ('voucherNo' in detail) return detail as unknown as PartyStatementVoucherDetailDto
  return null
}

/** Whether the row has an expandable detail panel (items, payments or voucher). */
export function isExpandableRow(row: PartyStatementRowDto): boolean {
  const kind = detailKindOf(row)
  const detail = asRecord(row.detail)
  if (!detail) return false
  if (kind === 'voucher') return true
  const items = Array.isArray(detail.items) ? detail.items : []
  if (items.length > 0) return true
  if (kind === 'sale') {
    const payments = Array.isArray(detail.payments) ? detail.payments : []
    return payments.length > 0
  }
  return false
}

/** Localized source-type label (falls back to "Other"). */
export function sourceTypeLabel(sourceType: string | null, s: CustomersStrings): string {
  const key = (sourceType ?? '').trim().toLowerCase()
  const map = s.statement.source as Record<string, string>
  return map[key] ?? s.statement.source.other
}

export interface StatementRowMeta {
  typeLabel: string
  docLabel: string
  entryNo: string
}

/** Document number + type label derived from sourceType/sourceRef/detail. */
export function statementRowMeta(row: PartyStatementRowDto, s: CustomersStrings): StatementRowMeta {
  const type = (row.sourceType ?? '').trim().toLowerCase()
  const typeLabel = sourceTypeLabel(type || null, s)
  const detail = asRecord(row.detail)
  let doc = (row.sourceRef ?? '').trim()

  if (detail) {
    if (type === 'sale' || detailKindOf(row) === 'sale') {
      const receiptNo = typeof detail.receiptNo === 'string' ? detail.receiptNo.trim() : ''
      if (receiptNo) doc = receiptNo
      else if (typeof detail.saleId === 'number' && detail.saleId > 0) doc = `#${detail.saleId}`
    } else if (type === 'purchase' || detailKindOf(row) === 'purchase') {
      const ref = typeof detail.invoiceRef === 'string' ? detail.invoiceRef.trim() : ''
      if (ref) doc = ref
      else if (typeof detail.purchaseId === 'number') doc = `#${detail.purchaseId}`
    } else if (type === 'receipt_voucher' || type === 'payment_voucher' || detailKindOf(row) === 'voucher') {
      const voucherNo = typeof detail.voucherNo === 'string' ? detail.voucherNo.trim() : ''
      if (voucherNo) doc = voucherNo
    }
  }

  if (!doc) doc = row.entryNo
  return { typeLabel, docLabel: doc, entryNo: row.entryNo }
}

/** Localized item name with SKU fallback. */
export function localizedItemName(
  item: { nameAr?: string | null; nameEn?: string | null; sku?: string | null },
  lang: Lang,
): string {
  const primary = lang === 'ar' ? item.nameAr : item.nameEn
  const secondary = lang === 'ar' ? item.nameEn : item.nameAr
  const chosen = (primary ?? '').trim() || (secondary ?? '').trim()
  if (chosen) return chosen
  return (item.sku ?? '').trim() || '—'
}

/** Localized unit label (unknown units are shown verbatim). */
export function unitLabelOf(unit: string | null | undefined, lang: Lang): string {
  const raw = (unit ?? '').trim()
  if (!raw) return '—'
  const labels = UNIT_LABELS as Record<string, { ar: string; en: string } | undefined>
  return labels[raw]?.[lang] ?? raw
}

/** Localized payment-method label for arbitrary method strings. */
export function paymentMethodLabelOf(method: string, lang: Lang): string {
  const labels = SALE_PAYMENT_METHOD_LABELS as Record<
    string,
    { ar: string; en: string } | undefined
  >
  return labels[String(method)]?.[lang] ?? String(method)
}

export function isCurrencyCode(value: string | null | undefined): value is CurrencyCode {
  return value === 'USD' || value === 'SYP' || value === 'TL'
}

/** Format an amount in its original currency, falling back to raw minor units. */
export function formatOriginalMinor(
  minor: number,
  currency: string | null | undefined,
  lang: Lang,
): string {
  const safeMinor = typeof minor === 'number' && Number.isFinite(minor) ? Math.trunc(minor) : 0
  if (isCurrencyCode(currency)) return formatMoney(safeMinor, currency, lang)
  return String(safeMinor)
}

export interface StatementReconciliation {
  storedLegacyUsdCents: number | null
  ledgerDifferenceUsdCents: number | null
  mismatch: boolean
  reconciled: boolean
}

/** Reconcile the stored legacy balance against the ledger closing balance. */
export function statementReconciliation(
  data: {
    storedLegacyBalanceUsdCents: number | null
    ledgerDifferenceUsdCents: number | null
    closingBalanceUsdCents: number
    reconciled?: boolean | null
  },
): StatementReconciliation {
  const stored =
    typeof data.storedLegacyBalanceUsdCents === 'number' &&
    Number.isFinite(data.storedLegacyBalanceUsdCents)
      ? Math.trunc(data.storedLegacyBalanceUsdCents)
      : null
  const explicitDiff =
    typeof data.ledgerDifferenceUsdCents === 'number' &&
    Number.isFinite(data.ledgerDifferenceUsdCents)
      ? Math.trunc(data.ledgerDifferenceUsdCents)
      : null
  const ledgerDiff = explicitDiff ?? (stored === null ? null : stored - data.closingBalanceUsdCents)
  const mismatch =
    data.reconciled === false || (stored !== null && ledgerDiff !== null && ledgerDiff !== 0)
  const reconciled =
    data.reconciled === true || (stored !== null && ledgerDiff !== null && ledgerDiff === 0)
  return {
    storedLegacyUsdCents: stored,
    ledgerDifferenceUsdCents: ledgerDiff,
    mismatch,
    reconciled,
  }
}

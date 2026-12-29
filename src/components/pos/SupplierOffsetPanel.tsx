/**
 * Reusable contra-offset selector for POS PaymentModal and QuickTotalSaleModal.
 *
 * Shown whenever the selected customer is also a supplier (via explicit link or
 * exact name match) and has one or more unpaid purchase invoices. Lets the
 * cashier deduct the sale amount from either the oldest unpaid invoice(s)
 * automatically or a specific unpaid purchase invoice.
 */
import { ArrowLeftRight } from 'lucide-react'
import type { CustomerSupplierPurchasesDto } from '../../lib/api'
import { cn } from '../../lib/cn'
import { formatMoney } from '../../lib/format'
import { useI18n } from '../../i18n'
import { Select } from '../kit/Select'

export interface SupplierOffsetPanelProps {
  supplierData: CustomerSupplierPurchasesDto | null
  enabled: boolean
  onToggle: (enabled: boolean) => void
  selectedPurchaseId: number | null
  onSelectPurchaseId: (purchaseId: number | null) => void
  /** Sale USD-cent amount eligible to be deducted from unpaid purchase invoices. */
  eligibleUsdCents: number
  disabled?: boolean
}

export function SupplierOffsetPanel({
  supplierData,
  enabled,
  onToggle,
  selectedPurchaseId,
  onSelectPurchaseId,
  eligibleUsdCents,
  disabled = false,
}: SupplierOffsetPanelProps) {
  const { lang } = useI18n()

  if (!supplierData || !supplierData.supplierId || supplierData.purchases.length === 0) {
    return null
  }

  const selectedPurchase =
    selectedPurchaseId !== null
      ? (supplierData.purchases.find((p) => p.id === selectedPurchaseId) ?? null)
      : null
  const availableUsdCents = selectedPurchase
    ? selectedPurchase.balanceUsdCents
    : supplierData.totalUnpaidUsdCents
  const willDeductUsdCents = Math.min(Math.max(eligibleUsdCents, 0), availableUsdCents)
  const excessUsdCents = Math.max(eligibleUsdCents - willDeductUsdCents, 0)

  return (
    <div
      className={cn(
        'space-y-2.5 rounded-control border px-3.5 py-3 transition-colors',
        enabled
          ? 'border-accent/40 bg-accent-soft/45'
          : 'border-line bg-surface-2/60',
      )}
    >
      <label className="flex cursor-pointer items-start gap-2.5 select-none">
        <input
          type="checkbox"
          checked={enabled}
          disabled={disabled}
          onChange={(e) => onToggle(e.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-accent"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-semibold text-ink">
            <ArrowLeftRight className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span>
              {lang === 'ar'
                ? 'خصم مبلغ البيع من فواتير الشراء غير المدفوعة (مقاصة المورد)'
                : 'Deduct sale from unpaid purchase invoice(s) (Supplier offset)'}
            </span>
          </span>
          <span className="mt-0.5 block text-xs text-muted">
            {lang === 'ar'
              ? `المورد: ${supplierData.supplierName} · إجمالي الفواتير غير المدفوعة: `
              : `Supplier: ${supplierData.supplierName} · Total unpaid purchases: `}
            <span className="num font-medium text-ink">
              {formatMoney(supplierData.totalUnpaidUsdCents, 'USD', lang)}
            </span>
            {` (${supplierData.purchases.length})`}
          </span>
        </span>
      </label>

      {enabled ? (
        <div className="space-y-2 border-t border-line/70 pt-2.5">
          <Select
            aria-label={
              lang === 'ar' ? 'اختر فاتورة الشراء للخصم منها' : 'Choose purchase invoice to offset'
            }
            disabled={disabled}
            value={selectedPurchaseId !== null ? String(selectedPurchaseId) : ''}
            onChange={(e) => {
              const raw = e.target.value
              onSelectPurchaseId(raw ? Number(raw) : null)
            }}
            className="h-9 text-xs"
          >
            <option value="">
              {lang === 'ar'
                ? `توزيع تلقائي على الفواتير الأقدم أولاً (${formatMoney(supplierData.totalUnpaidUsdCents, 'USD', lang)})`
                : `Auto-allocate oldest unpaid first (${formatMoney(supplierData.totalUnpaidUsdCents, 'USD', lang)})`}
            </option>
            {supplierData.purchases.map((purchase) => {
              const datePart = purchase.receivedAt.slice(0, 10)
              const refPart = purchase.invoiceRef ? ` (${purchase.invoiceRef})` : ''
              const balancePart = formatMoney(purchase.balanceUsdCents, 'USD', lang)
              return (
                <option key={purchase.id} value={String(purchase.id)}>
                  {lang === 'ar'
                    ? `فاتورة شراء #${purchase.id}${refPart} · ${datePart} · متبقي ${balancePart}`
                    : `Purchase #${purchase.id}${refPart} · ${datePart} · remaining ${balancePart}`}
                </option>
              )
            })}
          </Select>

          {eligibleUsdCents > 0 ? (
            <p className="text-xs text-ink">
              {lang === 'ar' ? (
                <>
                  سيُخصم{' '}
                  <span className="num font-semibold text-accent">
                    {formatMoney(willDeductUsdCents, 'USD', lang)}
                  </span>{' '}
                  من فواتير الشراء (بدون تحصيل نقد)
                  {excessUsdCents > 0 ? (
                    <>
                      {' · '}ويبقى{' '}
                      <span className="num font-semibold text-warning">
                        {formatMoney(excessUsdCents, 'USD', lang)}
                      </span>{' '}
                      على حساب العميل
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  Will deduct{' '}
                  <span className="num font-semibold text-accent">
                    {formatMoney(willDeductUsdCents, 'USD', lang)}
                  </span>{' '}
                  from unpaid purchases (no cash taken)
                  {excessUsdCents > 0 ? (
                    <>
                      {' · '}
                      <span className="num font-semibold text-warning">
                        {formatMoney(excessUsdCents, 'USD', lang)}
                      </span>{' '}
                      remains on customer credit
                    </>
                  ) : null}
                </>
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

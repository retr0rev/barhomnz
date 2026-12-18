/**
 * Purchase order detail drawer: supplier card, receiving progress, notes,
 * items table, totals and linked purchase invoices.
 */
import {
  Building2,
  CalendarDays,
  CircleX,
  ClipboardList,
  PackageCheck,
  ReceiptText,
  RefreshCw,
  StickyNote,
  TriangleAlert,
} from 'lucide-react'
import type { PurchaseOrderDetailDto } from '../../lib/api'
import { cn } from '../../lib/cn'
import { PO_STATUS_LABELS, PO_STATUS_TONES, UNIT_LABELS } from '../../lib/constants'
import { formatMoney, formatNumber, formatQty } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import purchasesStrings from '../../i18n/v2/purchases'
import { Badge, Button, Drawer, EmptyState, Skeleton } from '../kit'
import { displayName, formatMaybeDate, poItemsLabel } from './helpers'

function DetailSkeleton() {
  return (
    <div className="space-y-4" aria-hidden="true">
      <Skeleton className="h-[150px] rounded-2xl" />
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3.5 w-10" />
        </div>
        <Skeleton className="h-2 w-full rounded-full" />
        <Skeleton className="h-3 w-40" />
      </div>
      <div className="space-y-3 pt-1">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Skeleton className="h-4 flex-1" />
            <Skeleton className="h-4 w-10" />
            <Skeleton className="h-4 w-10" />
            <Skeleton className="h-4 w-14" />
          </div>
        ))}
      </div>
      <Skeleton className="ms-auto h-[104px] w-[280px] rounded-2xl" />
    </div>
  )
}

export function PODetailDrawer({
  open,
  detail,
  loading,
  error,
  onClose,
  onRetry,
  onReceive,
  onCancel,
  onOpenInvoice,
}: {
  open: boolean
  detail: PurchaseOrderDetailDto | null
  loading: boolean
  error: string | null
  onClose: () => void
  onRetry: () => void
  onReceive: () => void
  onCancel: () => void
  onOpenInvoice: (purchaseId: number) => void
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.orders.drawer

  const items = detail?.items ?? []
  const purchase = detail?.purchaseOrder ?? null
  const linked = detail?.purchases ?? []

  const orderedQty = items.reduce((sum, item) => sum + item.qty, 0)
  const receivedQty = items.reduce((sum, item) => sum + item.qtyReceived, 0)
  const pct =
    orderedQty > 0
      ? Math.min(100, Math.max(0, Math.round((receivedQty / orderedQty) * 100)))
      : 0

  const canReceive =
    purchase !== null && (purchase.status === 'ordered' || purchase.status === 'partial')
  const canCancel = purchase !== null && purchase.status === 'ordered'

  const progressSentence =
    purchase === null
      ? ''
      : purchase.status === 'received'
        ? s.progressReceived
        : purchase.status === 'cancelled'
          ? s.progressCancelled
          : purchase.status === 'partial'
            ? s.progressPartial
            : s.progressOrdered

  return (
    <Drawer
      open={open}
      onClose={onClose}
      widthClass="max-w-[560px]"
      closeLabel={strings.common.close}
      title={
        detail && purchase ? (
          <span className="flex flex-wrap items-center gap-2.5">
            <span dir="ltr" className="bidi-ltr num">
              {purchase.poNo}
            </span>
            <Badge tone={PO_STATUS_TONES[purchase.status]} dot>
              {PO_STATUS_LABELS[purchase.status][lang]}
            </Badge>
          </span>
        ) : (
          s.title
        )
      }
      description={
        detail && purchase
          ? purchase.supplierName || strings.orders.table.noSupplier
          : loading
            ? s.loadingDesc
            : undefined
      }
      footer={
        detail && !loading && !error ? (
          <>
            <Button variant="secondary" onClick={onClose}>
              {strings.common.close}
            </Button>
            {canCancel ? (
              <Button
                variant="ghost"
                icon={<CircleX className="size-4" />}
                onClick={onCancel}
                className="text-danger hover:bg-danger-soft"
              >
                {s.cancelOrder}
              </Button>
            ) : null}
            {canReceive ? (
              <Button icon={<PackageCheck className="size-4" />} onClick={onReceive}>
                {s.receiveShipment}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      {loading ? (
        <>
          <p className="sr-only" role="status">
            {s.loading}
          </p>
          <DetailSkeleton />
        </>
      ) : error ? (
        <EmptyState
          icon={<TriangleAlert className="size-6" />}
          title={s.loadErrorTitle}
          description={error}
          action={
            <Button
              variant="secondary"
              icon={<RefreshCw className="size-4" />}
              onClick={onRetry}
            >
              {strings.common.retry}
            </Button>
          }
        />
      ) : detail && purchase ? (
        <div className="space-y-4">
          {/* Supplier + dates */}
          <div className="rounded-2xl border border-line bg-surface-2/50 p-4">
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                <Building2 className="size-5" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[10.5px] font-medium leading-4 text-muted">{s.supplier}</p>
                <p
                  className="mt-0.5 truncate text-[13.5px] font-medium leading-5 text-ink"
                  title={purchase.supplierName || strings.orders.table.noSupplier}
                >
                  {purchase.supplierName || strings.orders.table.noSupplier}
                </p>
              </div>
              <Badge tone={PO_STATUS_TONES[purchase.status]} dot className="shrink-0">
                {PO_STATUS_LABELS[purchase.status][lang]}
              </Badge>
            </div>
            <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-2.5 border-t border-line/70 pt-3.5 text-[11.5px]">
              <div>
                <p className="leading-4 text-muted">{s.createdAt}</p>
                <p className="mt-1 flex items-center gap-1.5 leading-5 text-ink">
                  <CalendarDays className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                  <span className="num">{formatMaybeDate(purchase.createdAt, lang) ?? '—'}</span>
                </p>
              </div>
              <div>
                <p className="leading-4 text-muted">{s.expectedAt}</p>
                <p className="mt-1 flex items-center gap-1.5 leading-5 text-ink">
                  <CalendarDays className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                  <span className="num">
                    {formatMaybeDate(purchase.expectedAt, lang) ?? s.notSet}
                  </span>
                </p>
              </div>
              <div>
                <p className="leading-4 text-muted">{s.receivedAt}</p>
                <p className="mt-1 flex items-center gap-1.5 leading-5 text-ink">
                  <CalendarDays className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                  <span className="num">
                    {formatMaybeDate(purchase.receivedAt, lang) ?? '—'}
                  </span>
                </p>
              </div>
              <div>
                <p className="leading-4 text-muted">{s.itemCount}</p>
                <p className="mt-1 flex items-center gap-1.5 leading-5 text-ink">
                  <ClipboardList className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                  <span>{poItemsLabel(items.length > 0 ? items.length : purchase.itemCount, lang)}</span>
                </p>
              </div>
            </div>
          </div>

          {/* Progress */}
          <div className="rounded-2xl border border-line bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12.5px] font-medium text-ink">{s.progressTitle}</p>
              <span className="num text-[12px] font-semibold text-brand">{pct}%</span>
            </div>
            <div
              className="mt-2.5 h-2 overflow-hidden rounded-full bg-surface-2"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-label={s.progressAria}
            >
              <div
                className="h-full rounded-full bg-brand transition-[width] duration-300"
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] leading-4 text-muted">
              <span className="num">
                {fill(s.progressQty, {
                  received: formatQty(receivedQty, lang),
                  ordered: formatQty(orderedQty, lang),
                })}
              </span>
              <span>{progressSentence}</span>
            </div>
          </div>

          {/* Notes */}
          <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-3">
            <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
              <StickyNote className="size-3.5" aria-hidden="true" />
              {s.notes}
            </p>
            <p
              className={cn(
                'mt-1 whitespace-pre-line text-[12px] leading-6',
                purchase.notes ? 'text-ink' : 'text-muted',
              )}
            >
              {purchase.notes || s.noNotes}
            </p>
          </div>

          {/* Items */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="font-display text-[13px] font-semibold text-ink">{s.itemsTitle}</h3>
              <Badge tone="neutral" className="num">
                {formatNumber(items.length, 0, 0, lang)}
              </Badge>
            </div>
            <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[470px] text-start">
                <thead>
                  <tr className="bg-surface-2 text-[10.5px] text-muted">
                    <th scope="col" className="px-2.5 py-2.5 text-start font-medium">
                      {s.colItem}
                    </th>
                    <th scope="col" className="px-2 py-2.5 text-start font-medium">
                      {s.colOrdered}
                    </th>
                    <th scope="col" className="px-2 py-2.5 text-start font-medium">
                      {s.colReceived}
                    </th>
                    <th scope="col" className="px-2 py-2.5 text-start font-medium">
                      {s.colRemaining}
                    </th>
                    <th scope="col" className="px-2 py-2.5 text-start font-medium">
                      {s.colCost}
                    </th>
                    <th
                      scope="col"
                      className="whitespace-nowrap px-2.5 py-2.5 text-end font-medium"
                    >
                      {s.colTotal}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const remaining = Math.max(0, item.qty - item.qtyReceived)
                    const unitLabel = UNIT_LABELS[item.unit]?.[lang] ?? item.unit
                    return (
                      <tr key={item.id} className="border-t border-line/60 align-top">
                        <td className="px-2.5 py-2.5">
                          <p className="text-[12px] font-medium leading-5 text-ink">
                            {displayName(item, lang, item.sku)}
                          </p>
                          {item.sku ? (
                            <p
                              dir="ltr"
                              className="num mt-0.5 text-[10px] leading-4 text-muted"
                            >
                              {item.sku}
                            </p>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5">
                          <span className="num text-[11.5px] leading-5 text-ink">
                            {formatQty(item.qty, lang)}
                          </span>
                          <span className="ms-1 text-[10px] text-muted" dir="ltr">
                            {unitLabel}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5">
                          <span className="num text-[11.5px] leading-5 text-ink">
                            {formatQty(item.qtyReceived, lang)}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5">
                          <span
                            className={cn(
                              'num text-[11.5px] font-medium leading-5',
                              remaining > 0 ? 'text-warning' : 'text-muted',
                            )}
                          >
                            {formatQty(remaining, lang)}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5">
                          <span dir="ltr" className="num text-[11.5px] leading-5 text-ink">
                            {formatMoney(item.unitCostUsdCents, 'USD', lang)}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2.5 text-end">
                          <span
                            dir="ltr"
                            className="num text-[11.5px] font-medium leading-5 text-ink"
                          >
                            {formatMoney(item.totalUsdCents, 'USD', lang)}
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-[12px] text-muted">
                        {s.noItems}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>

          {/* Totals */}
          <div className="w-full max-w-[290px] space-y-2 rounded-2xl border border-line bg-surface-2/60 p-4 ms-auto">
            <div className="flex items-center justify-between text-[12px] leading-5 text-muted">
              <span>{s.subtotal}</span>
              <span className="num text-ink">
                {formatMoney(purchase.subtotalUsdCents, 'USD', lang)}
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-line pt-2.5">
              <span className="text-[12.5px] font-semibold text-ink">{s.total}</span>
              <span className="num font-display text-[18px] font-semibold leading-7 text-ink">
                {formatMoney(purchase.totalUsdCents, 'USD', lang)}
              </span>
            </div>
          </div>

          {/* Linked purchase invoices */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="font-display text-[13px] font-semibold text-ink">{s.linkedTitle}</h3>
              <Badge tone="neutral" className="num">
                {formatNumber(linked.length, 0, 0, lang)}
              </Badge>
            </div>
            {linked.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-line bg-surface-2/40 px-3 py-4 text-center text-[11.5px] leading-5 text-muted">
                {s.linkedEmpty}
              </p>
            ) : (
              <ul className="divide-y divide-line/70 overflow-hidden rounded-2xl border border-line bg-surface">
                {linked.map((entry) => {
                  const ref = entry.invoiceRef || `#${entry.id}`
                  return (
                    <li key={entry.id}>
                      <button
                        type="button"
                        onClick={() => onOpenInvoice(entry.id)}
                        aria-label={fill(s.linkedAria, { ref })}
                        className="flex w-full items-center gap-3 px-3 py-2.5 text-start transition-colors hover:bg-surface-2/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-brand-soft text-brand">
                          <ReceiptText className="size-4" aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-2">
                            <span dir="ltr" className="num truncate text-[12px] font-medium text-ink">
                              {ref}
                            </span>
                            <span className="num whitespace-nowrap text-[12px] font-semibold text-ink">
                              {formatMoney(entry.totalCostUsdCents, 'USD', lang)}
                            </span>
                          </span>
                          <span className="num mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[10.5px] leading-4 text-muted">
                            <span>#{entry.id}</span>
                            <span aria-hidden="true">·</span>
                            <span>{formatMaybeDate(entry.receivedAt, lang) ?? '—'}</span>
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </Drawer>
  )
}

/**
 * Customer account statement modal (v4.1).
 *
 * Loads `GET /api/accounting/reports/statement?partyType=customer&partyId=…`
 * for a date range (defaults to the current month), renders the opening and
 * closing balances, period debit/credit totals, the running-balance rows with
 * expandable sale/purchase/voucher detail panels, a stored-vs-ledger
 * reconciliation warning, and prints the statement through `printDocumentHtml`.
 */
import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  MessageCircle,
  Printer,
  ScrollText,
  TriangleAlert,
} from 'lucide-react'
import {
  accountingApi,
  parseSettingsV2,
  type CustomerDto,
  type PartyStatementDto,
  type PartyStatementRowDto,
} from '../../lib/api'
import { apiErrorText } from '../../lib/cartV2'
import { formatBusinessDate, formatMoney, formatQty, normalizeDigits } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import { useAppStore } from '../../store/useAppStore'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import customersStrings, { type CustomersStrings } from '../../i18n/v2/customers'
import type { Lang } from '../../i18n/en'
import { Badge } from '../kit/Badge'
import { Button } from '../kit/Button'
import { EmptyState } from '../kit/EmptyState'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Skeleton } from '../kit/Skeleton'
import { buildCustomerStatementPrintHtml } from './statementPrint'
import {
  detailKindOf,
  formatOriginalMinor,
  isExpandableRow,
  localizedItemName,
  paymentMethodLabelOf,
  purchaseDetailOf,
  saleDetailOf,
  statementReconciliation,
  statementRowMeta,
  unitLabelOf,
  voucherDetailOf,
} from './statementShared'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function localIso(value: Date): string {
  return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`
}

function todayIso(): string {
  return localIso(new Date())
}

function monthStartIso(): string {
  const now = new Date()
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`
}

/** Digits-only phone text accepted by wa.me links. */
export function whatsAppDigits(phone: string | null | undefined): string {
  return normalizeDigits(phone ?? '').replace(/\D+/g, '')
}

/**
 * Build a `https://wa.me/<digits>?text=…` link, or null when the phone has
 * fewer than 6 digits. Leading zeros are left as-is (no country guessing).
 */
export function buildWhatsAppLink(
  phone: string | null | undefined,
  message: string,
): string | null {
  const digits = whatsAppDigits(phone)
  if (digits.length < 6) return null
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`
}

export interface CustomerStatementModalProps {
  open: boolean
  customer: CustomerDto | null
  onClose: () => void
}

/* ------------------------------------------------------------------ */
/* Detail panels                                                       */
/* ------------------------------------------------------------------ */

function ItemsTable({
  items,
  priceKind,
  lang,
  s,
}: {
  items: Array<{
    sku?: string | null
    nameAr?: string | null
    nameEn?: string | null
    qty: number
    unit?: string | null
    unitPriceUsdCents?: number | null
    unitCostUsdCents?: number | null
    lineTotalUsdCents: number
  }>
  priceKind: 'sale' | 'purchase'
  lang: Lang
  s: CustomersStrings
}) {
  return (
    <div>
      <p className="mb-1.5 text-[11.5px] font-semibold text-ink">{s.statement.itemsTitle}</p>
      <div className="thin-scroll overflow-x-auto rounded-xl border border-line bg-surface">
        <table className="w-full min-w-[560px] border-collapse text-[11.5px]">
          <thead>
            <tr className="bg-surface-2/70 text-[10.5px] text-muted">
              <th className="px-3 py-2 text-start font-medium">{s.statement.thSku}</th>
              <th className="px-3 py-2 text-start font-medium">{s.statement.thItem}</th>
              <th className="px-3 py-2 text-center font-medium">{s.statement.thQty}</th>
              <th className="px-3 py-2 text-start font-medium">{s.statement.thUnit}</th>
              <th className="px-3 py-2 text-end font-medium">
                {priceKind === 'purchase' ? s.statement.thUnitCost : s.statement.thUnitPrice}
              </th>
              <th className="px-3 py-2 text-end font-medium">{s.statement.thLineTotal}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => {
              const rawUnitPrice =
                priceKind === 'purchase'
                  ? item.unitCostUsdCents
                  : item.unitPriceUsdCents ?? item.unitCostUsdCents
              const price =
                typeof rawUnitPrice === 'number'
                  ? formatMoney(rawUnitPrice, 'USD', lang)
                  : '—'
              return (
                <tr key={index} className="border-t border-line/70">
                  <td className="num whitespace-nowrap px-3 py-1.5 align-top text-muted">
                    {item.sku?.trim() || '—'}
                  </td>
                  <td className="px-3 py-1.5 align-top text-ink">
                    {localizedItemName(item, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-1.5 text-center align-top text-ink">
                    {formatQty(Number(item.qty) || 0, lang)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 align-top text-muted">
                    {unitLabelOf(item.unit, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-1.5 text-end align-top text-ink">
                    {price}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-1.5 text-end align-top font-medium text-ink">
                    {formatMoney(Number(item.lineTotalUsdCents) || 0, 'USD', lang)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function StatementDetailPanel({
  row,
  lang,
  s,
}: {
  row: PartyStatementRowDto
  lang: Lang
  s: CustomersStrings
}) {
  const kind = detailKindOf(row)

  if (kind === 'sale') {
    const sale = saleDetailOf(row)
    if (!sale) return <p className="text-[11.5px] text-muted">{s.statement.noDetails}</p>
    const items = Array.isArray(sale.items) ? sale.items : []
    const payments = Array.isArray(sale.payments) ? sale.payments : []
    return (
      <div className="space-y-3">
        {items.length > 0 ? (
          <ItemsTable items={items} priceKind="sale" lang={lang} s={s} />
        ) : null}
        {payments.length > 0 ? (
          <div>
            <p className="mb-1.5 text-[11.5px] font-semibold text-ink">
              {s.statement.paymentsTitle}
            </p>
            <div className="flex flex-wrap gap-2">
              {payments.map((payment, index) => (
                <div
                  key={index}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-[11.5px]"
                >
                  <Badge tone={payment.method === 'credit' ? 'warning' : 'neutral'}>
                    {paymentMethodLabelOf(payment.method, lang)}
                  </Badge>
                  <span className="num font-medium text-ink">
                    {formatOriginalMinor(
                      Number(payment.amountMinor) || 0,
                      payment.currency,
                      lang,
                    )}
                  </span>
                  <span className="num text-muted">
                    {fill(s.statement.paymentUsd, {
                      amount: formatMoney(Number(payment.usdCents) || 0, 'USD', lang),
                    })}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {items.length === 0 && payments.length === 0 ? (
          <p className="text-[11.5px] text-muted">{s.statement.noDetails}</p>
        ) : null}
      </div>
    )
  }

  if (kind === 'purchase') {
    const purchase = purchaseDetailOf(row)
    if (!purchase) return <p className="text-[11.5px] text-muted">{s.statement.noDetails}</p>
    const items = Array.isArray(purchase.items) ? purchase.items : []
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-muted">
          <span>
            {s.statement.purchaseRef}:{' '}
            <span className="font-medium text-ink">
              {purchase.invoiceRef?.trim() || `#${purchase.purchaseId}`}
            </span>
          </span>
          {purchase.supplierName ? (
            <span>
              {s.statement.purchaseSupplier}:{' '}
              <span className="font-medium text-ink">{purchase.supplierName}</span>
            </span>
          ) : null}
        </div>
        {items.length > 0 ? (
          <ItemsTable items={items} priceKind="purchase" lang={lang} s={s} />
        ) : (
          <p className="text-[11.5px] text-muted">{s.statement.noDetails}</p>
        )}
      </div>
    )
  }

  if (kind === 'voucher') {
    const voucher = voucherDetailOf(row)
    if (!voucher) return <p className="text-[11.5px] text-muted">{s.statement.noDetails}</p>
    const pairs: Array<[string, string]> = [
      [s.statement.voucherNo, voucher.voucherNo ?? '—'],
      [
        s.statement.voucherKind,
        voucher.kind === 'payment'
          ? s.statement.voucherPayment
          : s.statement.voucherReceipt,
      ],
      [
        s.statement.voucherDate,
        voucher.voucherDate ? formatBusinessDate(voucher.voucherDate, lang) : '—',
      ],
      [s.statement.voucherMethod, paymentMethodLabelOf(voucher.method ?? '', lang)],
      [s.statement.voucherCurrency, voucher.currency ?? '—'],
      [
        s.statement.voucherAmount,
        formatOriginalMinor(Number(voucher.amountMinor) || 0, voucher.currency, lang),
      ],
      [
        s.statement.voucherAmountUsd,
        formatMoney(Number(voucher.amountUsdCents) || 0, 'USD', lang),
      ],
    ]
    if (typeof voucher.shiftId === 'number' && voucher.shiftId > 0) {
      pairs.push([s.statement.voucherShift, `#${voucher.shiftId}`])
    }
    if (voucher.reference) pairs.push([s.statement.voucherReference, voucher.reference])
    pairs.push([s.statement.voucherDescription, voucher.description ?? '—'])
    if (voucher.note) pairs.push([s.statement.voucherNote, voucher.note])

    return (
      <div>
        <p className="mb-1.5 text-[11.5px] font-semibold text-ink">
          {s.statement.voucherTitle}
        </p>
        <dl className="grid grid-cols-1 gap-x-5 gap-y-1.5 rounded-xl border border-line bg-surface p-3 text-[11.5px] sm:grid-cols-2">
          {pairs.map(([label, value], index) => (
            <div key={index} className="flex items-start justify-between gap-3">
              <dt className="shrink-0 text-muted">{label}</dt>
              <dd className="min-w-0 break-words text-end font-medium text-ink">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    )
  }

  return <p className="text-[11.5px] text-muted">{s.statement.noDetails}</p>
}

/* ------------------------------------------------------------------ */
/* Modal body (mounted only while the modal is open)                   */
/* ------------------------------------------------------------------ */

function StatementBody({
  customer,
  lang,
  s,
  shopName,
}: {
  customer: CustomerDto
  lang: Lang
  s: CustomersStrings
  shopName: string
}) {
  const defaultRange = useMemo(() => ({ from: monthStartIso(), to: todayIso() }), [])
  const [from, setFrom] = useState(defaultRange.from)
  const [to, setTo] = useState(defaultRange.to)
  const [applied, setApplied] = useState(defaultRange)
  const [reloadKey, setReloadKey] = useState(0)
  const [data, setData] = useState<PartyStatementDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    accountingApi.reports
      .statement({
        partyType: 'customer',
        partyId: customer.id,
        from: applied.from,
        to: applied.to,
      })
      .then((result) => {
        if (cancelled) return
        setData(result)
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        setError(apiErrorText(e, s.statement.loadError) || s.statement.loadError)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer.id, applied.from, applied.to, reloadKey])

  const rangeMissing = from.trim() === '' || to.trim() === ''
  const rangeInvalid = !rangeMissing && from > to

  const apply = () => {
    if (rangeMissing || rangeInvalid) return
    setApplied({ from, to })
    setReloadKey((value) => value + 1)
    setExpanded(new Set())
  }

  const toggleRow = (key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handlePrint = () => {
    if (!data) return
    const name = data.party?.name?.trim() || customer.name
    const html = buildCustomerStatementPrintHtml({
      data,
      customerName: name,
      shopName,
      lang,
      s,
    })
    printDocumentHtml(html, {
      title: `${s.statement.print.statementTitle} — ${name}`,
    })
  }

  const recon = data ? statementReconciliation(data) : null
  const rows = data?.rows ?? []
  const partyName = data?.party?.name?.trim() || customer.name
  const partyPhone = data?.party?.phone ?? customer.phone ?? null
  const partyEmail = data?.party?.email ?? customer.email ?? null
  const partyAddress = data?.party?.address ?? customer.address ?? null

  let whatsappLink: string | null = null
  let whatsappTitle = s.statement.whatsappNoPhone
  if (partyPhone) {
    if (data) {
      const periodText = `${formatBusinessDate(data.from, lang)} — ${formatBusinessDate(data.to, lang)}`
      const message = fill(s.statement.whatsappReminder, {
        shop: shopName,
        customer: partyName,
        period: periodText,
        opening: formatMoney(data.openingBalanceUsdCents, 'USD', lang),
        closing: formatMoney(data.closingBalanceUsdCents, 'USD', lang),
        due: formatMoney(Math.max(0, data.closingBalanceUsdCents), 'USD', lang),
      })
      whatsappLink = buildWhatsAppLink(partyPhone, message)
      whatsappTitle = whatsappLink
        ? s.statement.whatsappHint
        : s.statement.whatsappInvalidPhone
    } else {
      whatsappTitle = s.statement.whatsappHint
    }
  }
  const openWhatsApp = () => {
    if (!whatsappLink) return
    window.open(whatsappLink, '_blank', 'noopener,noreferrer')
  }

  return (
    <div className="space-y-4">
      {/* Filters + print action */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted">
          <span>{s.statement.from}</span>
          <Input
            type="date"
            value={from}
            onChange={(event) => setFrom(event.target.value)}
            className="h-9 w-[142px]"
            aria-label={s.statement.from}
          />
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted">
          <span>{s.statement.to}</span>
          <Input
            type="date"
            value={to}
            onChange={(event) => setTo(event.target.value)}
            className="h-9 w-[142px]"
            aria-label={s.statement.to}
          />
        </label>
        <Button
          size="sm"
          onClick={apply}
          disabled={rangeMissing || rangeInvalid || loading}
        >
          {s.statement.apply}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          icon={<Printer className="size-4" />}
          onClick={handlePrint}
          disabled={loading || !data}
          className="ms-auto"
        >
          {s.statement.printAction}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          icon={<MessageCircle className="size-4" />}
          onClick={openWhatsApp}
          disabled={loading || !whatsappLink}
          title={whatsappTitle}
          aria-label={s.statement.whatsappAction}
        >
          {s.statement.whatsappAction}
        </Button>
      </div>

      {rangeMissing ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-[12px] text-warning"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          <span>{s.statement.rangeRequired}</span>
        </div>
      ) : rangeInvalid ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-[12px] text-warning"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          <span>{s.statement.invalidRange}</span>
        </div>
      ) : null}

      {loading ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className="h-[70px] rounded-2xl" />
            ))}
          </div>
          {[0, 1, 2, 3, 4].map((index) => (
            <Skeleton key={index} className="h-[44px] w-full rounded-xl" />
          ))}
        </div>
      ) : error ? (
        <EmptyState
          compact
          icon={<TriangleAlert className="size-5" />}
          title={s.statement.loadError}
          description={error}
          action={
            <Button
              variant="secondary"
              onClick={() => setReloadKey((value) => value + 1)}
            >
              {s.statement.retry}
            </Button>
          }
        />
      ) : data ? (
        <div className="space-y-4">
          {/* Customer header */}
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-line bg-surface-2 px-4 py-3">
            <div className="min-w-0">
              <p className="text-[11.5px] text-muted">{s.statement.customerInfo}</p>
              <p className="truncate font-display text-[17px] font-semibold text-ink">
                {partyName}
              </p>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-muted">
                {partyPhone ? <span dir="ltr">{partyPhone}</span> : null}
                {partyEmail ? <span dir="ltr">{partyEmail}</span> : null}
                {partyAddress ? <span>{partyAddress}</span> : null}
              </div>
            </div>
            <div className="text-end">
              <p className="text-[11.5px] text-muted">{s.statement.period}</p>
              <p className="num text-[12.5px] font-medium text-ink">
                {formatBusinessDate(data.from, lang)} — {formatBusinessDate(data.to, lang)}
              </p>
              <p className="mt-0.5 text-[10.5px] text-muted">{s.statement.balanceNote}</p>
            </div>
          </div>

          {/* Summary cards */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-2xl border border-line bg-surface-2 px-4 py-3">
              <p className="text-[11.5px] text-muted">{s.statement.opening}</p>
              <p className="num mt-1 font-display text-[17px] font-semibold text-ink">
                {formatMoney(data.openingBalanceUsdCents, 'USD', lang)}
              </p>
            </div>
            <div className="rounded-2xl border border-line bg-surface-2 px-4 py-3">
              <p className="text-[11.5px] text-muted">{s.statement.totalDebit}</p>
              <p className="num mt-1 font-display text-[17px] font-semibold text-ink">
                {formatMoney(data.totalDebitUsdCents, 'USD', lang)}
              </p>
            </div>
            <div className="rounded-2xl border border-line bg-surface-2 px-4 py-3">
              <p className="text-[11.5px] text-muted">{s.statement.totalCredit}</p>
              <p className="num mt-1 font-display text-[17px] font-semibold text-ink">
                {formatMoney(data.totalCreditUsdCents, 'USD', lang)}
              </p>
            </div>
            <div className="rounded-2xl border border-brand/25 bg-brand-soft px-4 py-3">
              <p className="text-[11.5px] text-brand/80">{s.statement.closing}</p>
              <p className="num mt-1 font-display text-[17px] font-semibold text-brand">
                {formatMoney(data.closingBalanceUsdCents, 'USD', lang)}
              </p>
            </div>
          </div>

          {/* Reconciliation warning / confirmation */}
          {recon?.mismatch ? (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-2xl border border-warning/30 bg-warning-soft px-4 py-3 text-[12px] leading-6 text-warning"
            >
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              <div>
                <p className="font-semibold">{s.statement.reconcileWarningTitle}</p>
                <p className="mt-0.5">
                  {fill(s.statement.reconcileWarningDesc, {
                    stored: formatMoney(recon.storedLegacyUsdCents ?? 0, 'USD', lang),
                    ledger: formatMoney(data.closingBalanceUsdCents, 'USD', lang),
                    difference: formatMoney(recon.ledgerDifferenceUsdCents ?? 0, 'USD', lang),
                  })}
                </p>
              </div>
            </div>
          ) : recon?.reconciled && recon.storedLegacyUsdCents !== null ? (
            <p className="flex items-center gap-1.5 text-[11.5px] text-success">
              <CircleCheck className="size-4 shrink-0" />
              {s.statement.reconciledNote}
            </p>
          ) : null}

          {/* Statement table */}
          <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
            <table className="w-full min-w-[900px] border-collapse text-[12px]">
              <thead>
                <tr className="bg-surface-2/70 text-[11px] text-muted">
                  <th className="px-3 py-2.5 text-start font-medium">
                    {s.statement.thDate}
                  </th>
                  <th className="px-3 py-2.5 text-start font-medium">
                    {s.statement.thDocument}
                  </th>
                  <th className="px-3 py-2.5 text-start font-medium">
                    {s.statement.thDescription}
                  </th>
                  <th className="px-3 py-2.5 text-end font-medium">
                    {s.statement.thDebit}
                  </th>
                  <th className="px-3 py-2.5 text-end font-medium">
                    {s.statement.thCredit}
                  </th>
                  <th className="px-3 py-2.5 text-end font-medium">
                    {s.statement.thBalance}
                  </th>
                  <th className="w-10 px-2 py-2.5" aria-hidden="true" />
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-line bg-surface-2/40">
                  <td className="num whitespace-nowrap px-3 py-2.5 align-top text-muted">
                    {formatBusinessDate(data.from, lang)}
                  </td>
                  <td className="px-3 py-2.5 align-top font-medium text-ink">
                    {s.statement.rowOpening}
                  </td>
                  <td className="px-3 py-2.5 align-top text-muted">
                    {s.statement.rowOpeningNote}
                  </td>
                  <td className="px-3 py-2.5 text-end align-top text-muted">—</td>
                  <td className="px-3 py-2.5 text-end align-top text-muted">—</td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end align-top font-semibold text-ink">
                    {formatMoney(data.openingBalanceUsdCents, 'USD', lang)}
                  </td>
                  <td />
                </tr>

                {rows.length === 0 ? (
                  <tr className="border-t border-line">
                    <td colSpan={7} className="px-4 py-8 text-center">
                      <p className="text-[13px] font-medium text-ink">{s.statement.noRows}</p>
                      <p className="mt-1 text-[11.5px] text-muted">{s.statement.noRowsDesc}</p>
                    </td>
                  </tr>
                ) : (
                  rows.map((row, index) => {
                    const meta = statementRowMeta(row, s)
                    const expandable = isExpandableRow(row)
                    const rowKey = `${row.entryId}-${index}`
                    const isExpanded = expandable && expanded.has(rowKey)
                    const description = row.description?.trim() ?? ''
                    const memo = row.memo?.trim() ?? ''
                    const toggleLabel = fill(
                      isExpanded ? s.statement.collapseAria : s.statement.expandAria,
                      { ref: meta.docLabel },
                    )
                    return (
                      <Fragment key={rowKey}>
                        <tr className="border-t border-line transition-colors hover:bg-surface-2/40">
                          <td className="num whitespace-nowrap px-3 py-2.5 align-top font-medium text-ink">
                            {formatBusinessDate(row.entryDate, lang)}
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            <div className="font-medium text-ink">{meta.docLabel}</div>
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              <Badge
                                tone="neutral"
                                className="px-1.5 py-0 text-[10px] leading-4"
                              >
                                {meta.typeLabel}
                              </Badge>
                              <span className="num text-[10px] text-muted">
                                {meta.entryNo}
                              </span>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            <div className="max-w-[320px] whitespace-pre-line break-words text-ink">
                              {description || '—'}
                            </div>
                            {memo && memo !== description ? (
                              <div className="mt-0.5 max-w-[320px] break-words text-[10.5px] text-muted">
                                {memo}
                              </div>
                            ) : null}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-end align-top text-ink">
                            {row.debitUsdCents === 0
                              ? '—'
                              : formatMoney(row.debitUsdCents, 'USD', lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-end align-top text-ink">
                            {row.creditUsdCents === 0
                              ? '—'
                              : formatMoney(row.creditUsdCents, 'USD', lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-2.5 text-end align-top font-semibold text-ink">
                            {formatMoney(row.runningBalanceUsdCents, 'USD', lang)}
                          </td>
                          <td className="px-2 py-2.5 text-end align-top">
                            {expandable ? (
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={toggleLabel}
                                title={toggleLabel}
                                aria-expanded={isExpanded}
                                onClick={() => toggleRow(rowKey)}
                                className="text-muted"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="size-4" />
                                ) : (
                                  <ChevronRight className="size-4" />
                                )}
                              </Button>
                            ) : null}
                          </td>
                        </tr>
                        {isExpanded ? (
                          <tr className="border-t border-line/70 bg-surface-2/30">
                            <td colSpan={7} className="px-4 py-3">
                              <StatementDetailPanel row={row} lang={lang} s={s} />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    )
                  })
                )}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-line bg-surface-2/70">
                  <td
                    colSpan={3}
                    className="px-3 py-2.5 text-start font-semibold text-ink"
                  >
                    {s.statement.totals}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end font-semibold text-ink">
                    {formatMoney(data.totalDebitUsdCents, 'USD', lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end font-semibold text-ink">
                    {formatMoney(data.totalCreditUsdCents, 'USD', lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end font-semibold text-ink">
                    {formatMoney(data.closingBalanceUsdCents, 'USD', lang)}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Modal wrapper                                                       */
/* ------------------------------------------------------------------ */

export function CustomerStatementModal({
  open,
  customer,
  onClose,
}: CustomerStatementModalProps) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const storeSettings = useAppStore((state) => state.settings)
  const settings = useMemo(() => storeSettings ?? parseSettingsV2(null), [storeSettings])
  const shopName =
    lang === 'ar'
      ? settings.shopNameAr || settings.shopNameEn || 'Barhomnz'
      : settings.shopNameEn || settings.shopNameAr || 'Barhomnz'

  return (
    <Modal
      open={open && customer !== null}
      onClose={onClose}
      title={s.statement.title}
      description={s.statement.description}
      icon={<ScrollText className="size-5" />}
      size="2xl"
      closeLabel={s.close}
      footer={
        <Button variant="secondary" onClick={onClose}>
          {s.close}
        </Button>
      }
    >
      {open && customer ? (
        <StatementBody
          key={customer.id}
          customer={customer}
          lang={lang}
          s={s}
          shopName={shopName}
        />
      ) : null}
    </Modal>
  )
}

export default CustomerStatementModal

/**
 * Reusable detailed customer/supplier statement view (Barhomnz 4.1).
 *
 * Loads `GET /api/accounting/reports/statement` for the given party/period and
 * renders header cards, expandable document details (sale/purchase items,
 * payments, voucher summary), totals and a printable statement.
 */
import { Fragment, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Printer,
  RefreshCw,
  TriangleAlert,
  CheckCircle2,
} from 'lucide-react'
import {
  accountingApi,
  type PartyStatementDetailDto,
  type PartyStatementDto,
  type PartyStatementPurchaseDetailDto,
  type PartyStatementRowDto,
  type PartyStatementSaleDetailDto,
  type PartyStatementVoucherDetailDto,
} from '../../lib/api'
import { formatBusinessDate, formatMoney, formatNumber } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import type { CurrencyCode } from '../../../shared/types'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { useAppStore } from '../../store/useAppStore'
import { Badge, Button, Card, CardHeader, EmptyState } from '../kit'
import { buildPartyStatementPrintHtml } from './print'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  sourceTypeLabel,
  TableSkeleton,
  useAsyncData,
  type AccountingStrings,
} from './shared'

function isSaleDetail(
  detail: PartyStatementDetailDto | null | undefined,
): detail is PartyStatementSaleDetailDto {
  return detail !== null && detail !== undefined && typeof detail === 'object' && 'receiptNo' in detail
}

function isPurchaseDetail(
  detail: PartyStatementDetailDto | null | undefined,
): detail is PartyStatementPurchaseDetailDto {
  return detail !== null && detail !== undefined && typeof detail === 'object' && 'purchaseId' in detail
}

function isVoucherDetail(
  detail: PartyStatementDetailDto | null | undefined,
): detail is PartyStatementVoucherDetailDto {
  return detail !== null && detail !== undefined && typeof detail === 'object' && 'voucherNo' in detail
}

function currencySafeText(
  minor: number,
  currency: string | null | undefined,
  lang: 'ar' | 'en',
): string {
  const code: CurrencyCode = currency === 'SYP' || currency === 'TL' ? currency : 'USD'
  return formatMoney(minor, code, lang)
}

function paymentMethodText(method: string, s: AccountingStrings): string {
  const map = s.statement.paymentMethods as Record<string, string>
  return Object.prototype.hasOwnProperty.call(map, method) ? map[method] : method
}

function statementDocText(
  row: PartyStatementRowDto,
  detail: PartyStatementDetailDto | null | undefined,
  s: AccountingStrings,
): string {
  if (isVoucherDetail(detail)) {
    return fill(
      detail.kind === 'receipt' ? s.statement.voucherReceipt : s.statement.voucherPayment,
      { no: detail.voucherNo },
    )
  }
  if (isSaleDetail(detail)) return fill(s.statement.saleReceipt, { no: detail.receiptNo })
  if (isPurchaseDetail(detail)) {
    return detail.invoiceRef
      ? fill(s.statement.purchaseInvoice, { ref: detail.invoiceRef })
      : fill(s.statement.purchaseFallback, { id: String(detail.purchaseId) })
  }
  const label = sourceTypeLabel(row.sourceType, s)
  return row.sourceRef?.trim() ? `${label} ${row.sourceRef.trim()}` : label
}

function MetricTile({
  label,
  value,
  tone = 'ink',
  hint,
}: {
  label: string
  value: string
  tone?: 'ink' | 'success' | 'danger' | 'brand' | 'accent'
  hint?: string
}) {
  const toneClass: Record<'ink' | 'success' | 'danger' | 'brand' | 'accent', string> = {
    ink: 'text-ink',
    success: 'text-success',
    danger: 'text-danger',
    brand: 'text-brand',
    accent: 'text-accent',
  }
  return (
    <div className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
      <p className="text-[11.5px] font-medium text-muted">{label}</p>
      <p className={`num mt-1 font-display text-[18px] font-semibold leading-7 ${toneClass[tone]}`}>
        {value}
      </p>
      {hint ? <p className="mt-0.5 text-[11px] leading-4 text-muted">{hint}</p> : null}
    </div>
  )
}

function MoneyText({
  cents,
  lang,
  bold,
  colored,
}: {
  cents: number
  lang: 'ar' | 'en'
  bold?: boolean
  colored?: boolean
}) {
  const zero = cents === 0
  const negative = cents < 0
  return (
    <span
      className={
        'num whitespace-nowrap ' +
        (bold ? 'font-semibold ' : '') +
        (zero ? 'text-muted' : colored && negative ? 'text-danger' : 'text-ink')
      }
    >
      {zero ? '—' : formatUsd(cents, lang)}
    </span>
  )
}

function ItemsTable({
  detail,
  lang,
  s,
}: {
  detail: PartyStatementSaleDetailDto | PartyStatementPurchaseDetailDto
  lang: 'ar' | 'en'
  s: AccountingStrings
}) {
  const isSale = isSaleDetail(detail)
  const items = Array.isArray(detail.items) ? detail.items : []
  if (items.length === 0) return null
  return (
    <div className="mt-2">
      <p className="mb-1.5 text-[11.5px] font-semibold text-ink">{s.statement.itemsTitle}</p>
      <div className="thin-scroll overflow-x-auto rounded-xl border border-line">
        <table className="w-full min-w-[640px] text-start text-sm">
          <thead>
            <tr className="bg-surface-2/70 text-[11px] text-muted">
              <th scope="col" className="whitespace-nowrap px-3 py-2 text-start font-medium">
                {s.statement.itemThSku}
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2 text-start font-medium">
                {s.statement.itemThName}
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2 text-end font-medium">
                {s.statement.itemThQty}
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2 text-start font-medium">
                {s.statement.itemThUnit}
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2 text-end font-medium">
                {isSale ? s.statement.itemThUnitPrice : s.statement.itemThUnitCost}
              </th>
              <th scope="col" className="whitespace-nowrap px-3 py-2 text-end font-medium">
                {s.statement.itemThLineTotal}
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => {
              const unitAmount = isSale ? item.unitPriceUsdCents : item.unitCostUsdCents
              const name = localizedPair(
                { nameAr: item.nameAr, nameEn: item.nameEn },
                lang,
                item.sku ?? '—',
              )
              return (
                <tr key={`${item.sku ?? 'item'}-${index}`} className="border-t border-line/70">
                  <td className="num whitespace-nowrap px-3 py-2 text-[11.5px] text-muted">
                    {item.sku || '—'}
                  </td>
                  <td className="px-3 py-2 text-[12px] text-ink">{name}</td>
                  <td className="num whitespace-nowrap px-3 py-2 text-end text-[12px] text-ink">
                    {formatNumber(item.qty, 3, 0, lang)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-[12px] text-muted">
                    {item.unit || '—'}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2 text-end text-[12px] text-ink">
                    {unitAmount === null || unitAmount === undefined
                      ? '—'
                      : formatUsd(unitAmount, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2 text-end text-[12px] font-medium text-ink">
                    {formatUsd(item.lineTotalUsdCents, lang)}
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
  detail,
  lang,
  s,
}: {
  detail: PartyStatementDetailDto
  lang: 'ar' | 'en'
  s: AccountingStrings
}) {
  if (isSaleDetail(detail)) {
    const payments = Array.isArray(detail.payments) ? detail.payments : []
    return (
      <div className="space-y-1 rounded-2xl border border-line bg-surface p-3.5">
        {detail.customerName?.trim() ? (
          <p className="text-[11.5px] text-muted">
            {fill(s.statement.saleCustomer, { name: detail.customerName.trim() })}
          </p>
        ) : null}
        <ItemsTable detail={detail} lang={lang} s={s} />
        {payments.length > 0 ? (
          <div className="mt-3">
            <p className="mb-1.5 text-[11.5px] font-semibold text-ink">
              {s.statement.paymentsTitle}
            </p>
            <div className="thin-scroll overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[420px] text-start text-sm">
                <thead>
                  <tr className="bg-surface-2/70 text-[11px] text-muted">
                    <th scope="col" className="whitespace-nowrap px-3 py-2 text-start font-medium">
                      {s.statement.paymentThMethod}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2 text-start font-medium">
                      {s.statement.paymentThCurrency}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2 text-end font-medium">
                      {s.statement.paymentThAmount}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-3 text-end font-medium">
                      {s.statement.paymentThUsd}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((payment, index) => (
                    <tr key={index} className="border-t border-line/70">
                      <td className="whitespace-nowrap px-3 py-2 text-[12px] text-ink">
                        {paymentMethodText(payment.method, s)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-[12px] text-muted">
                        {payment.currency || 'USD'}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-2 text-end text-[12px] text-ink">
                        {currencySafeText(payment.amountMinor, payment.currency, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-2 text-end text-[12px] text-ink">
                        {formatUsd(payment.usdCents, lang)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  if (isPurchaseDetail(detail)) {
    return (
      <div className="space-y-1 rounded-2xl border border-line bg-surface p-3.5">
        {detail.supplierName?.trim() ? (
          <p className="text-[11.5px] text-muted">
            {fill(s.statement.purchaseSupplier, { name: detail.supplierName.trim() })}
          </p>
        ) : null}
        <ItemsTable detail={detail} lang={lang} s={s} />
      </div>
    )
  }

  if (isVoucherDetail(detail)) {
    const tiles: Array<{ label: string; value: string }> = [
      { label: s.statement.voucherNo, value: detail.voucherNo },
      {
        label: s.statement.voucherKind,
        value: detail.kind === 'receipt' ? s.vouchers.kind.receipt : s.vouchers.kind.payment,
      },
      { label: s.statement.voucherDate, value: formatBusinessDate(detail.voucherDate, lang) },
      { label: s.statement.voucherMethod, value: paymentMethodText(detail.method, s) },
      {
        label: s.statement.voucherAmount,
        value: currencySafeText(detail.amountMinor, detail.currency, lang),
      },
      { label: s.statement.voucherUsd, value: formatUsd(detail.amountUsdCents, lang) },
      { label: s.statement.voucherDescription, value: detail.description },
    ]
    if (detail.reference?.trim()) {
      tiles.push({ label: s.statement.voucherReference, value: detail.reference.trim() })
    }
    if (detail.note?.trim()) {
      tiles.push({ label: s.statement.voucherNote, value: detail.note.trim() })
    }
    if (detail.shiftId !== null && detail.shiftId !== undefined) {
      tiles.push({
        label: s.statement.voucherShift.replace('{id}', String(detail.shiftId)),
        value: `#${detail.shiftId}`,
      })
    }
    return (
      <div className="rounded-2xl border border-line bg-surface p-3.5">
        <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {tiles.map((tile, index) => (
            <div
              key={`${tile.label}-${index}`}
              className="rounded-xl border border-line bg-surface-2/40 px-3 py-2"
            >
              <dt className="text-[10.5px] text-muted">{tile.label}</dt>
              <dd className="mt-0.5 whitespace-pre-wrap text-[12px] font-medium text-ink">
                {tile.value}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    )
  }

  return null
}

export function PartyStatementView({
  partyType,
  partyId,
  from,
  to,
}: {
  partyType: 'customer' | 'supplier'
  partyId: number
  from: string
  to: string
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  const dateInvalid = !isIsoDate(from) || !isIsoDate(to)
  const rangeInvalid = !dateInvalid && from > to
  const partyInvalid = !Number.isSafeInteger(partyId) || partyId < 1
  const inputInvalid = dateInvalid || rangeInvalid || partyInvalid

  const { data, loading, error, reload } = useAsyncData<PartyStatementDto | null>(
    async () => {
      if (inputInvalid) return null
      return accountingApi.reports.statement({ partyType, partyId, from, to })
    },
    [partyType, partyId, from, to, inputInvalid],
  )

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function toggleRow(key: string) {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  function handlePrint() {
    if (!data) return
    const html = buildPartyStatementPrintHtml(data, { shopName, lang, s })
    printDocumentHtml(html, { title: `${s.statement.title} — ${shopName}` })
  }

  if (inputInvalid) {
    return (
      <Card className="p-4 sm:p-5">
        <InlineAlert tone="danger">
          {dateInvalid ? s.statement.invalidDate : rangeInvalid ? s.statement.invalidRange : s.statement.invalidRange}
        </InlineAlert>
      </Card>
    )
  }

  if (loading && data === null) {
    return (
      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="skeleton h-6 w-48" />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="skeleton h-20 rounded-2xl" />
            ))}
          </div>
        </div>
        <div className="thin-scroll overflow-x-auto">
          <table className="w-full min-w-[860px] text-start text-sm">
            <tbody>
              <TableSkeleton rows={6} cols={7} />
            </tbody>
          </table>
        </div>
      </Card>
    )
  }

  if (error !== null && data === null) {
    return (
      <LoadErrorCard
        title={s.statement.loadErrorTitle}
        description={accountingErrorText(error, s, s.statement.loadErrorDescription)}
        retryLabel={s.common.retry}
        onRetry={() => void reload()}
      />
    )
  }

  if (data === null) return null

  const partyTypeLabel =
    data.partyType === 'customer' ? s.statement.customerLabel : s.statement.supplierLabel
  const contactParts = [
    data.party.phone?.trim() ? `${s.statement.phone}: ${data.party.phone.trim()}` : '',
    data.party.email?.trim() ? `${s.statement.email}: ${data.party.email.trim()}` : '',
    data.party.address?.trim() ? `${s.statement.address}: ${data.party.address.trim()}` : '',
  ].filter(Boolean)

  const legacyStored = data.storedLegacyBalanceUsdCents
  const legacyDiff =
    legacyStored !== null
      ? data.ledgerDifferenceUsdCents ?? data.closingBalanceUsdCents - legacyStored
      : null
  const reconciliationWarning =
    legacyStored !== null &&
    (data.reconciled === false ||
      (legacyDiff !== null && legacyDiff !== 0) ||
      legacyStored !== data.closingBalanceUsdCents)
  const reconciliationText =
    reconciliationWarning && legacyStored !== null && legacyDiff !== null
      ? fill(
          data.partyType === 'customer'
            ? s.statement.reconciliationBody
            : s.statement.reconciliationBodyGeneric,
          {
            stored: formatUsd(legacyStored, lang),
            closing: formatUsd(data.closingBalanceUsdCents, lang),
            difference: formatUsd(legacyDiff, lang),
          },
        )
      : ''

  const periodLabel = fill(s.statement.periodLabel, {
    from: formatBusinessDate(data.from, lang),
    to: formatBusinessDate(data.to, lang),
  })

  return (
    <div className="space-y-4">
      {error !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      <Card className="p-4 sm:p-5">
        <CardHeader
          title={s.statement.title}
          subtitle={`${data.party.name} · ${partyTypeLabel} · ${periodLabel}`}
          icon={<FileText className="size-5" />}
          action={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="secondary"
                size="icon"
                aria-label={s.statement.refreshAria}
                title={s.statement.refresh}
                onClick={() => void reload()}
              >
                <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
              </Button>
              <Button
                variant="secondary"
                icon={<Printer className="size-4" />}
                onClick={handlePrint}
                disabled={loading}
                aria-label={s.statement.printAria}
                title={s.statement.printAria}
              >
                {s.statement.print}
              </Button>
            </div>
          }
        />

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-semibold text-ink">{data.party.name}</span>
              <Badge tone={data.partyType === 'customer' ? 'info' : 'warning'}>
                {partyTypeLabel}
              </Badge>
            </div>
            <p className="mt-1 text-[11.5px] leading-5 text-muted">
              {contactParts.length > 0 ? contactParts.join(' · ') : s.statement.contactNone}
            </p>
          </div>
          <p className="text-[11px] text-muted">
            {data.partyType === 'customer'
              ? s.statement.balanceConventionCustomer
              : s.statement.balanceConventionSupplier}
          </p>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <MetricTile
            label={s.statement.openingBalance}
            value={formatUsd(data.openingBalanceUsdCents, lang)}
            tone={data.openingBalanceUsdCents < 0 ? 'danger' : 'ink'}
          />
          <MetricTile
            label={s.statement.totalDebit}
            value={formatUsd(data.totalDebitUsdCents, lang)}
            tone="brand"
          />
          <MetricTile
            label={s.statement.totalCredit}
            value={formatUsd(data.totalCreditUsdCents, lang)}
            tone="accent"
          />
          <MetricTile
            label={s.statement.closingBalance}
            value={formatUsd(data.closingBalanceUsdCents, lang)}
            tone={data.closingBalanceUsdCents < 0 ? 'danger' : 'success'}
          />
        </div>

        {reconciliationWarning ? (
          <InlineAlert
            tone="warning"
            icon={<TriangleAlert className="size-4" />}
            className="mt-4"
          >
            <span className="block font-semibold">{s.statement.reconciliationTitle}</span>
            <span className="block text-[12px] leading-6">{reconciliationText}</span>
          </InlineAlert>
        ) : legacyStored !== null ? (
          <InlineAlert tone="success" icon={<CheckCircle2 className="size-4" />} className="mt-4">
            {s.statement.reconciledNote}
          </InlineAlert>
        ) : null}
      </Card>

      <Card className="overflow-hidden">
        {data.rows.length === 0 ? (
          <EmptyState
            icon={<FileText className="size-6" />}
            title={s.statement.noRowsTitle}
            description={s.statement.noRowsDescription}
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[980px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="w-10 px-3 py-2.5 text-start font-medium">
                    <span className="sr-only">{s.statement.expandRow}</span>
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.statement.thDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.statement.thDocument}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.statement.thDescription}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.statement.thDebit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.statement.thCredit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {s.statement.thRunning}
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, index) => {
                  const detail = row.detail ?? null
                  const rowKey = `${row.entryId}-${index}`
                  const hasDetail = detail !== null
                  const isOpen = expanded[rowKey] === true
                  const subParts: string[] = []
                  if (row.memo?.trim()) {
                    subParts.push(fill(s.statement.memoPrefix, { memo: row.memo.trim() }))
                  }
                  if (row.sourceRef?.trim()) {
                    subParts.push(fill(s.statement.sourceRefPrefix, { ref: row.sourceRef.trim() }))
                  }
                  return (
                    <Fragment key={rowKey}>
                      <tr className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50">
                        <td className="px-2 py-2.5 align-top">
                          {hasDetail ? (
                            <button
                              type="button"
                              onClick={() => toggleRow(rowKey)}
                              aria-expanded={isOpen}
                              aria-label={isOpen ? s.statement.collapseRow : s.statement.expandRow}
                              title={isOpen ? s.statement.collapseRow : s.statement.expandRow}
                              className="inline-flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {isOpen ? (
                                <ChevronDown className="size-4" />
                              ) : (
                                <ChevronRight className="size-4 rtl:rotate-180" />
                              )}
                            </button>
                          ) : null}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-2.5 text-[12px] text-muted">
                          {formatBusinessDate(row.entryDate, lang)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <p className="text-[12.5px] font-medium text-ink">
                            {statementDocText(row, detail, s)}
                          </p>
                          <p className="num mt-0.5 text-[11px] text-muted">{row.entryNo}</p>
                        </td>
                        <td className="px-3 py-2.5">
                          <p className="text-[12.5px] text-ink">{row.description}</p>
                          {subParts.length > 0 ? (
                            <p className="mt-0.5 text-[11px] leading-4 text-muted">
                              {subParts.join(' · ')}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-3 py-2.5 text-end text-[12.5px]">
                          <MoneyText cents={row.debitUsdCents} lang={lang} />
                        </td>
                        <td className="px-3 py-2.5 text-end text-[12.5px]">
                          <MoneyText cents={row.creditUsdCents} lang={lang} />
                        </td>
                        <td className="px-4 py-2.5 text-end text-[12.5px]">
                          <MoneyText cents={row.runningBalanceUsdCents} lang={lang} bold colored />
                        </td>
                      </tr>
                      {hasDetail && isOpen && detail ? (
                        <tr className="border-t border-line/70 bg-surface-2/30">
                          <td colSpan={7} className="px-3 py-3 sm:px-4">
                            <StatementDetailPanel detail={detail} lang={lang} s={s} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-line bg-surface-2/60">
                  <td colSpan={4} className="px-4 py-2.5 text-[12px] font-semibold text-ink">
                    {s.statement.totals}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(data.totalDebitUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(data.totalCreditUsdCents, lang)}
                  </td>
                  <td
                    className={
                      'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] font-semibold ' +
                      (data.closingBalanceUsdCents < 0 ? 'text-danger' : 'text-ink')
                    }
                  >
                    {formatUsd(data.closingBalanceUsdCents, lang)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}

export default PartyStatementView

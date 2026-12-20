/**
 * Voucher details modal: all fields, inferred journal lines, reversal info,
 * print action and reverse request for active vouchers.
 */
import type { ReactNode } from 'react'
import { Printer, ReceiptText, RotateCcw } from 'lucide-react'
import type { VoucherDto } from '../../lib/api'
import { formatBusinessDate, formatDateTime, formatMoney } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import { formatRateDisplay } from '../../lib/rates'
import type { CurrencyCode } from '../../../shared/types'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import costCentersStrings from '../../i18n/v2/costCenters'
import { useAppStore } from '../../store/useAppStore'
import { Badge, Button, Modal } from '../kit'
import { buildVoucherPrintHtml } from './print'
import { formatUsd, InlineAlert, localizedPair } from './shared'

export function VoucherDetailModal({
  voucher,
  canManage,
  onClose,
  onRequestReverse,
}: {
  voucher: VoucherDto
  canManage: boolean
  onClose: () => void
  onRequestReverse: (voucher: VoucherDto) => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const isReceipt = voucher.kind === 'receipt'
  const canReverse = canManage && voucher.status === 'active'
  const currencyCode: CurrencyCode = voucher.currency === 'SYP' ? 'SYP' : 'USD'
  const contraName = `${voucher.contraAccountCode} — ${localizedPair(
    { nameAr: voucher.contraAccountNameAr, nameEn: voucher.contraAccountNameEn },
    lang,
  )}`
  const paymentAccountLabel = s.vouchers.methodAccount[voucher.method]
  const debitAccount = isReceipt ? paymentAccountLabel : contraName
  const creditAccount = isReceipt ? contraName : paymentAccountLabel
  const partyTypeLabel = voucher.partyType
    ? (s.partyTypes as Record<string, string>)[voucher.partyType] ?? voucher.partyType
    : ''
  const costCenterName =
    voucher.costCenterId != null
      ? localizedPair(
          {
            nameAr: voucher.costCenterNameAr ?? null,
            nameEn: voucher.costCenterNameEn ?? null,
          },
          lang,
        )
      : ''
  const costCenterText =
    voucher.costCenterId != null
      ? voucher.costCenterCode
        ? `${voucher.costCenterCode} — ${costCenterName}`
        : costCenterName
      : ''

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function handlePrint() {
    const html = buildVoucherPrintHtml(voucher, { shopName, lang, s })
    const title = isReceipt ? s.vouchers.receiptTitle : s.vouchers.paymentTitle
    printDocumentHtml(html, { title: `${title} ${voucher.voucherNo} — ${shopName}` })
  }

  const tiles: Array<{ label: string; value: ReactNode; span?: boolean }> = [
    { label: s.vouchers.thVoucherNo, value: voucher.voucherNo },
    { label: s.vouchers.voucherDate, value: formatBusinessDate(voucher.voucherDate, lang) },
    {
      label: s.vouchers.thKind,
      value: (
        <Badge tone={isReceipt ? 'success' : 'warning'}>
          {isReceipt ? s.vouchers.kind.receipt : s.vouchers.kind.payment}
        </Badge>
      ),
    },
    {
      label: s.vouchers.statusLabel,
      value: (
        <Badge tone={voucher.status === 'active' ? 'success' : 'danger'} dot>
          {s.vouchers.status[voucher.status]}
        </Badge>
      ),
    },
    {
      label: s.vouchers.party,
      value: voucher.partyName?.trim()
        ? `${voucher.partyName.trim()}${partyTypeLabel ? ` (${partyTypeLabel})` : ''}`
        : partyTypeLabel || s.common.unnamed,
    },
    { label: s.vouchers.method, value: s.vouchers.methods[voucher.method] },
    {
      label: s.vouchers.currency,
      value: `${formatMoney(voucher.amountMinor, currencyCode, lang)} (${voucher.currency})`,
    },
    { label: s.vouchers.amountUsd, value: formatUsd(voucher.amountUsdCents, lang) },
    { label: s.vouchers.contraAccount, value: contraName },
    { label: s.vouchers.paymentAccount, value: paymentAccountLabel },
    { label: s.vouchers.entryNo, value: voucher.entryNo },
    { label: s.vouchers.createdBy, value: voucher.createdBy || s.common.unknown },
    {
      label: s.vouchers.createdAt,
      value: voucher.createdAt ? formatDateTime(voucher.createdAt, lang) : '—',
    },
    { label: s.vouchers.description, value: voucher.description, span: true },
  ]
  if (voucher.costCenterId != null) {
    tiles.push({
      label: cs.fields.costCenter,
      value: costCenterText || s.common.unnamed,
    })
  }
  if (voucher.reference?.trim()) {
    tiles.push({ label: s.vouchers.reference, value: voucher.reference.trim(), span: true })
  }
  if (voucher.note?.trim()) {
    tiles.push({ label: s.vouchers.note, value: voucher.note.trim(), span: true })
  }
  if (voucher.currency !== 'USD' && voucher.rateUnitsPerUsd) {
    tiles.push({
      label: s.vouchers.exchangeRate,
      value: fill(s.vouchers.rateLine, {
        rate: formatRateDisplay(voucher.rateUnitsPerUsd, lang),
        currency: voucher.currency,
      }),
    })
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={s.vouchers.detailTitle}
      description={fill(s.vouchers.detailDescription, { no: voucher.voucherNo })}
      icon={<ReceiptText className="size-5" />}
      closeLabel={s.common.close}
      footer={
        <>
          {canReverse ? (
            <Button
              variant="danger"
              icon={<RotateCcw className="size-4" />}
              onClick={() => onRequestReverse(voucher)}
              className="me-auto"
            >
              {s.vouchers.reverseAction}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            icon={<Printer className="size-4" />}
            onClick={handlePrint}
          >
            {s.statement.print}
          </Button>
          <Button variant="secondary" onClick={onClose}>
            {s.common.close}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {voucher.status === 'reversed' ? (
          <InlineAlert tone="warning">
            {fill(s.vouchers.reversedNotice, { id: voucher.reversalEntryId ?? '—' })}
          </InlineAlert>
        ) : null}

        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {tiles.map((tile, index) => (
            <div
              key={`${tile.label}-${index}`}
              className={
                'rounded-xl border border-line bg-surface-2/40 px-3 py-2' +
                (tile.span ? ' sm:col-span-2 lg:col-span-3' : '')
              }
            >
              <dt className="text-[11px] text-muted">{tile.label}</dt>
              <dd className="mt-0.5 whitespace-pre-wrap text-[12.5px] font-medium text-ink">
                {tile.value}
              </dd>
            </div>
          ))}
        </dl>

        {voucher.status === 'reversed' ? (
          <section className="rounded-2xl border border-line bg-surface-2/40 p-3.5">
            <h3 className="mb-2 font-display text-[13px] font-semibold text-ink">
              {s.vouchers.reversalTitle}
            </h3>
            <div className="flex flex-wrap gap-x-6 gap-y-1 text-[12px] text-ink">
              {voucher.reversalEntryId !== null ? (
                <span>{fill(s.vouchers.reversalEntry, { id: String(voucher.reversalEntryId) })}</span>
              ) : null}
              {voucher.reversedBy ? (
                <span>
                  {s.vouchers.reversedBy}: {voucher.reversedBy}
                </span>
              ) : null}
              {voucher.reversedAt ? (
                <span>
                  {s.vouchers.reversedAt}: {formatDateTime(voucher.reversedAt, lang)}
                </span>
              ) : null}
            </div>
          </section>
        ) : null}

        <section>
          <h3 className="mb-2 font-display text-[13px] font-semibold text-ink">
            {s.vouchers.detailLines}
          </h3>
          <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
            <table className="w-full min-w-[620px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thAccount}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.vouchers.thMemo}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.vouchers.thDebit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.vouchers.thCredit}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-line/70">
                  <td className="px-3 py-2.5 text-[12.5px] text-ink">{debitAccount}</td>
                  <td className="px-3 py-2.5 text-[12px] text-muted">
                    {voucher.currency !== 'USD'
                      ? formatMoney(voucher.amountMinor, currencyCode, lang)
                      : '—'}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                    {formatUsd(voucher.amountUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-muted">
                    —
                  </td>
                </tr>
                <tr className="border-t border-line/70">
                  <td className="px-3 py-2.5 text-[12.5px] text-ink">{creditAccount}</td>
                  <td className="px-3 py-2.5 text-[12px] text-muted">
                    {voucher.currency !== 'USD'
                      ? formatMoney(voucher.amountMinor, currencyCode, lang)
                      : '—'}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-muted">
                    —
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                    {formatUsd(voucher.amountUsdCents, lang)}
                  </td>
                </tr>
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-line bg-surface-2/60">
                  <td colSpan={2} className="px-3 py-2.5 text-[12px] font-semibold text-ink">
                    {s.common.totals}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(voucher.amountUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(voucher.amountUsdCents, lang)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      </div>
    </Modal>
  )
}

export default VoucherDetailModal

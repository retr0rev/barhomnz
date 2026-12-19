/**
 * Printable customer account statement (FOREST MIST palette).
 *
 * Returns a self-contained HTML fragment handed to `printDocumentHtml` from
 * `src/lib/printHtml.ts`. Styling is fully inline so it survives the print
 * stylesheet; all dynamic text is escaped with `escapeHtml`.
 */
import type { PartyStatementDto, PartyStatementRowDto } from '../../lib/api'
import { formatBusinessDate, formatMoney, formatQty } from '../../lib/format'
import { escapeHtml } from '../../lib/printHtml'
import type { Lang } from '../../i18n/en'
import { fill } from '../../i18n/v2/tr'
import type { CustomersStrings } from '../../i18n/v2/customers'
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

const C = {
  navy: '#001b2e',
  deep: '#1d3f58',
  mid: '#537692',
  light: '#b3cde4',
  tint: '#eef3f9',
  white: '#ffffff',
  success: '#0f6b4a',
  warning: '#8a5a00',
  warningBg: '#fff7e6',
  danger: '#b42318',
  dangerBg: '#fef3f2',
} as const

const FONT = "'Segoe UI', Tahoma, Arial, sans-serif"

const tdBase = `padding:6px 8px;border:1px solid ${C.light};font-size:11px;vertical-align:top;`
const thBase = `padding:7px 8px;border:1px solid ${C.mid};background:${C.deep};color:${C.white};font-weight:600;font-size:11px;`
const subTh = `padding:4px 6px;border:1px solid ${C.light};background:${C.white};color:${C.deep};font-weight:600;font-size:10px;`
const subTd = `padding:4px 6px;border:1px solid ${C.light};font-size:10.5px;vertical-align:top;`

function esc(value: unknown): string {
  return escapeHtml(value ?? '')
}

function money(cents: number, lang: Lang): string {
  return esc(formatMoney(cents, 'USD', lang))
}

function moneyOrDash(cents: number, lang: Lang): string {
  return cents === 0 ? '—' : money(cents, lang)
}

function dateLabel(iso: string, lang: Lang): string {
  const value = (iso ?? '').trim()
  return value ? esc(formatBusinessDate(value, lang)) : '—'
}

function printedAtText(lang: Lang): string {
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date())
  } catch {
    return new Date().toLocaleString()
  }
}

function itemsTable(
  items: Array<{
    sku?: string | null
    nameAr?: string | null
    nameEn?: string | null
    qty: number
    unit?: string | null
    unitPriceUsdCents?: number | null
    unitCostUsdCents?: number | null
    lineTotalUsdCents: number
  }>,
  priceLabel: string,
  priceIsCost: boolean,
  lang: Lang,
  st: CustomersStrings['statement'],
): string {
  if (items.length === 0) return ''
  const head = `<tr>
    <th style="${subTh}text-align:start;">${esc(st.thSku)}</th>
    <th style="${subTh}text-align:start;">${esc(st.thItem)}</th>
    <th style="${subTh}text-align:center;">${esc(st.thQty)}</th>
    <th style="${subTh}text-align:start;">${esc(st.thUnit)}</th>
    <th style="${subTh}text-align:end;">${esc(priceLabel)}</th>
    <th style="${subTh}text-align:end;">${esc(st.thLineTotal)}</th>
  </tr>`
  const rows = items
    .map((item) => {
      const unitPrice = priceIsCost
        ? item.unitCostUsdCents
        : item.unitPriceUsdCents ?? item.unitCostUsdCents
      const price = typeof unitPrice === 'number' ? money(unitPrice, lang) : '—'
      return `<tr>
        <td style="${subTd}white-space:nowrap;">${esc(item.sku ?? '—')}</td>
        <td style="${subTd}">${esc(localizedItemName(item, lang))}</td>
        <td style="${subTd}text-align:center;white-space:nowrap;">${esc(formatQty(Number(item.qty) || 0, lang))}</td>
        <td style="${subTd}">${esc(unitLabelOf(item.unit, lang))}</td>
        <td style="${subTd}text-align:end;white-space:nowrap;">${price}</td>
        <td style="${subTd}text-align:end;white-space:nowrap;">${money(Number(item.lineTotalUsdCents) || 0, lang)}</td>
      </tr>`
    })
    .join('')
  return `<table style="width:100%;border-collapse:collapse;margin-top:3px;">
    <thead>${head}</thead>
    <tbody>${rows}</tbody>
  </table>`
}

function rowDetailHtml(
  row: PartyStatementRowDto,
  lang: Lang,
  s: CustomersStrings,
): string {
  const p = s.statement.print
  const kind = detailKindOf(row)
  if (kind === 'none') return `<div style="font-size:10.5px;color:${C.mid};">${esc(p.noDetails)}</div>`

  if (kind === 'sale') {
    const sale = saleDetailOf(row)
    if (!sale) return `<div style="font-size:10.5px;color:${C.mid};">${esc(p.noDetails)}</div>`
    const items = Array.isArray(sale.items) ? sale.items : []
    const payments = Array.isArray(sale.payments) ? sale.payments : []
    const itemsHtml = itemsTable(items, s.statement.thUnitPrice, false, lang, s.statement)
    let paymentsHtml = ''
    if (payments.length > 0) {
      const paymentRows = payments
        .map((payment) => {
          const method = paymentMethodLabelOf(payment.method, lang)
          const original = formatOriginalMinor(Number(payment.amountMinor) || 0, payment.currency, lang)
          const usd = formatMoney(Number(payment.usdCents) || 0, 'USD', lang)
          return `<tr>
            <td style="${subTd}">${esc(method)}</td>
            <td style="${subTd}">${esc(payment.currency ?? '—')}</td>
            <td style="${subTd}text-align:end;white-space:nowrap;">${esc(original)}</td>
            <td style="${subTd}text-align:end;white-space:nowrap;">${esc(usd)}</td>
          </tr>`
        })
        .join('')
      paymentsHtml = `<div style="margin-top:6px;font-size:10.5px;font-weight:700;color:${C.deep};">${esc(p.paymentsTitle)}</div>
        <table style="width:100%;border-collapse:collapse;margin-top:3px;">
          <thead><tr>
            <th style="${subTh}text-align:start;">${esc(s.statement.thMethod)}</th>
            <th style="${subTh}text-align:start;">${esc(s.statement.thCurrency)}</th>
            <th style="${subTh}text-align:end;">${esc(s.statement.thAmount)}</th>
            <th style="${subTh}text-align:end;">USD</th>
          </tr></thead>
          <tbody>${paymentRows}</tbody>
        </table>`
    }
    return `${itemsHtml}${paymentsHtml}`
  }

  if (kind === 'purchase') {
    const purchase = purchaseDetailOf(row)
    if (!purchase) return `<div style="font-size:10.5px;color:${C.mid};">${esc(p.noDetails)}</div>`
    const items = Array.isArray(purchase.items) ? purchase.items : []
    const itemsHtml = itemsTable(items, s.statement.thUnitCost, true, lang, s.statement)
    return itemsHtml || `<div style="font-size:10.5px;color:${C.mid};">${esc(p.noDetails)}</div>`
  }

  const voucher = voucherDetailOf(row)
  if (!voucher) return `<div style="font-size:10.5px;color:${C.mid};">${esc(p.noDetails)}</div>`
  const pairs: Array<[string, string]> = [
    [s.statement.voucherNo, voucher.voucherNo ?? '—'],
    [
      s.statement.voucherKind,
      voucher.kind === 'payment' ? s.statement.voucherPayment : s.statement.voucherReceipt,
    ],
    [s.statement.voucherDate, voucher.voucherDate ? formatBusinessDate(voucher.voucherDate, lang) : '—'],
    [s.statement.voucherMethod, paymentMethodLabelOf(voucher.method ?? '', lang)],
    [s.statement.voucherCurrency, voucher.currency ?? '—'],
    [
      s.statement.voucherAmount,
      formatOriginalMinor(Number(voucher.amountMinor) || 0, voucher.currency, lang),
    ],
    [s.statement.voucherAmountUsd, formatMoney(Number(voucher.amountUsdCents) || 0, 'USD', lang)],
  ]
  if (typeof voucher.shiftId === 'number' && voucher.shiftId > 0) {
    pairs.push([s.statement.voucherShift, `#${voucher.shiftId}`])
  }
  if (voucher.reference) pairs.push([s.statement.voucherReference, voucher.reference])
  pairs.push([s.statement.voucherDescription, voucher.description ?? '—'])
  if (voucher.note) pairs.push([s.statement.voucherNote, voucher.note])
  const cells = pairs
    .map(
      ([label, value]) => `<tr>
        <td style="${subTd}width:26%;color:${C.mid};">${esc(label)}</td>
        <td style="${subTd}">${esc(value)}</td>
      </tr>`,
    )
    .join('')
  return `<table style="width:100%;max-width:520px;border-collapse:collapse;">${cells}</table>`
}

export interface StatementPrintInput {
  data: PartyStatementDto
  customerName?: string
  shopName: string
  lang: Lang
  s: CustomersStrings
}

export function buildCustomerStatementPrintHtml(input: StatementPrintInput): string {
  const { data, shopName, lang, s } = input
  const p = s.statement.print
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const party = data.party
  const customerName = (party?.name || input.customerName || '').trim() || '—'
  const periodLabel = `${formatBusinessDate(data.from, lang)} — ${formatBusinessDate(data.to, lang)}`
  const recon = statementReconciliation(data)
  const rows = Array.isArray(data.rows) ? data.rows : []

  const infoCell = (label: string, value: string): string =>
    `<td style="padding:3px 8px;font-size:11px;vertical-align:top;white-space:nowrap;">
      <span style="color:${C.mid};">${esc(label)}:</span>
      <span style="font-weight:600;color:${C.navy};">${esc(value || '—')}</span>
    </td>`

  const summaryBox = (label: string, value: string): string =>
    `<td style="width:25%;padding:4px;">
      <div style="border:1px solid ${C.light};border-radius:8px;background:${C.tint};padding:7px 9px;">
        <div style="font-size:10px;color:${C.mid};">${esc(label)}</div>
        <div style="font-size:13px;font-weight:700;color:${C.navy};margin-top:2px;">${value}</div>
      </div>
    </td>`

  const bodyRows = rows
    .map((row) => {
      const meta = statementRowMeta(row, s)
      const desc = (row.description ?? '').trim()
      const memo = (row.memo ?? '').trim()
      const descHtml = `${esc(desc || '—')}${
        memo && memo !== desc
          ? `<div style="font-size:9.5px;color:${C.mid};margin-top:2px;">${esc(memo)}</div>`
          : ''
      }`
      let html = `<tr>
        <td style="${tdBase}white-space:nowrap;">${dateLabel(row.entryDate, lang)}</td>
        <td style="${tdBase}">
          <div style="font-weight:700;color:${C.deep};">${esc(meta.docLabel)}</div>
          <div style="font-size:9.5px;color:${C.mid};margin-top:1px;">${esc(meta.typeLabel)} · ${esc(meta.entryNo)}</div>
        </td>
        <td style="${tdBase}">${descHtml}</td>
        <td style="${tdBase}text-align:end;white-space:nowrap;">${moneyOrDash(row.debitUsdCents, lang)}</td>
        <td style="${tdBase}text-align:end;white-space:nowrap;">${moneyOrDash(row.creditUsdCents, lang)}</td>
        <td style="${tdBase}text-align:end;white-space:nowrap;font-weight:700;">${money(row.runningBalanceUsdCents, lang)}</td>
      </tr>`
      if (isExpandableRow(row)) {
        html += `<tr>
          <td colspan="6" style="padding:6px 10px 8px 16px;border:1px solid ${C.light};background:${C.tint};">
            ${rowDetailHtml(row, lang, s)}
          </td>
        </tr>`
      }
      return html
    })
    .join('')

  const emptyRow =
    rows.length === 0
      ? `<tr><td colspan="6" style="padding:14px 8px;border:1px solid ${C.light};text-align:center;font-size:11px;color:${C.mid};">${esc(s.statement.noRows)}</td></tr>`
      : ''

  const reconcileHtml = recon.mismatch
    ? `<div style="margin-top:10px;border:1px solid ${C.warning};border-radius:8px;background:${C.warningBg};padding:8px 10px;font-size:10.5px;line-height:1.7;color:${C.warning};">
        <div style="font-weight:700;">${esc(p.reconcileTitle)}</div>
        <div>${esc(
          fill(p.reconcileText, {
            stored: formatMoney(recon.storedLegacyUsdCents ?? 0, 'USD', lang),
            ledger: formatMoney(data.closingBalanceUsdCents, 'USD', lang),
            difference: formatMoney(recon.ledgerDifferenceUsdCents ?? 0, 'USD', lang),
          }),
        )}</div>
      </div>`
    : recon.reconciled && recon.storedLegacyUsdCents !== null
      ? `<div style="margin-top:8px;font-size:10px;color:${C.success};">${esc(p.reconciledText)}</div>`
      : ''

  const signatureCell = (label: string): string =>
    `<td style="width:50%;padding:18px 12px 0 12px;vertical-align:bottom;">
      <div style="border-top:1px solid ${C.mid};padding-top:4px;font-size:10.5px;color:${C.mid};text-align:center;">${esc(label)}</div>
    </td>`

  return `<div dir="${dir}" style="font-family:${FONT};color:${C.navy};font-size:11px;line-height:1.6;background:${C.white};padding:2px;">
    <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
      <tr>
        <td style="vertical-align:top;text-align:start;">
          <div style="font-size:19px;font-weight:800;color:${C.navy};">${esc(shopName)}</div>
          <div style="font-size:10.5px;color:${C.mid};margin-top:2px;">${esc(p.appName)} · ${esc(p.statementOf)}</div>
        </td>
        <td style="vertical-align:top;text-align:center;">
          <div style="font-size:16px;font-weight:700;color:${C.deep};">${esc(p.statementTitle)}</div>
          <div style="font-size:11px;color:${C.mid};margin-top:2px;">${esc(periodLabel)}</div>
        </td>
        <td style="vertical-align:top;text-align:end;font-size:10px;color:${C.mid};">
          <div>${esc(p.generatedAt)}: ${esc(printedAtText(lang))}</div>
          <div>${esc(shopName)} · Barhomnz</div>
        </td>
      </tr>
    </table>

    <table style="width:100%;border-collapse:collapse;border:1px solid ${C.light};background:${C.tint};margin-bottom:8px;">
      <tr>
        ${infoCell(p.customer, customerName)}
        ${infoCell(p.phone, party?.phone ?? '')}
        ${infoCell(p.email, party?.email ?? '')}
      </tr>
      <tr>
        ${infoCell(p.address, party?.address ?? '')}
        ${infoCell(p.period, periodLabel)}
        <td style="padding:3px 8px;font-size:10px;color:${C.mid};text-align:end;">${esc(p.balanceNote)}</td>
      </tr>
    </table>

    <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
      <tr>
        ${summaryBox(p.opening, money(data.openingBalanceUsdCents, lang))}
        ${summaryBox(p.totalDebit, money(data.totalDebitUsdCents, lang))}
        ${summaryBox(p.totalCredit, money(data.totalCreditUsdCents, lang))}
        ${summaryBox(p.closing, money(data.closingBalanceUsdCents, lang))}
      </tr>
    </table>

    <table style="width:100%;border-collapse:collapse;">
      <thead>
        <tr>
          <th style="${thBase}text-align:start;width:12%;">${esc(p.thDate)}</th>
          <th style="${thBase}text-align:start;width:18%;">${esc(p.thDocument)}</th>
          <th style="${thBase}text-align:start;">${esc(p.thDescription)}</th>
          <th style="${thBase}text-align:end;width:11%;">${esc(p.thDebit)}</th>
          <th style="${thBase}text-align:end;width:11%;">${esc(p.thCredit)}</th>
          <th style="${thBase}text-align:end;width:13%;">${esc(p.thBalance)}</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td style="${tdBase}white-space:nowrap;color:${C.mid};">${dateLabel(data.from, lang)}</td>
          <td style="${tdBase}font-weight:700;color:${C.deep};">${esc(p.opening)}</td>
          <td style="${tdBase}color:${C.mid};">${esc(s.statement.rowOpeningNote)}</td>
          <td style="${tdBase}text-align:end;">—</td>
          <td style="${tdBase}text-align:end;">—</td>
          <td style="${tdBase}text-align:end;white-space:nowrap;font-weight:700;">${money(data.openingBalanceUsdCents, lang)}</td>
        </tr>
        ${bodyRows}
        ${emptyRow}
      </tbody>
      <tfoot>
        <tr>
          <td colspan="3" style="${tdBase}background:${C.tint};font-weight:700;text-align:start;">${esc(p.totals)}</td>
          <td style="${tdBase}background:${C.tint};font-weight:700;text-align:end;white-space:nowrap;">${money(data.totalDebitUsdCents, lang)}</td>
          <td style="${tdBase}background:${C.tint};font-weight:700;text-align:end;white-space:nowrap;">${money(data.totalCreditUsdCents, lang)}</td>
          <td style="${tdBase}background:${C.tint};font-weight:700;text-align:end;white-space:nowrap;">${money(data.closingBalanceUsdCents, lang)}</td>
        </tr>
      </tfoot>
    </table>

    ${reconcileHtml}

    <table style="width:100%;border-collapse:collapse;margin-top:14px;">
      <tr>
        ${signatureCell(p.signatureCustomer)}
        ${signatureCell(p.signatureAccountant)}
      </tr>
    </table>
  </div>`
}

export default buildCustomerStatementPrintHtml

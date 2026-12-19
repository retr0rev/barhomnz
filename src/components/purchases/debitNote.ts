/**
 * Printable purchase-return debit note (إشعار مدين) — pure HTML builder plus
 * the print entry point backed by `src/lib/printHtml.ts`.
 *
 * Uses only inline styles and the FOREST MIST palette hexes so the browser
 * print preview matches the app identity regardless of Tailwind scanning.
 */
import type { PurchaseDto, PurchaseReturnDto } from '../../lib/api'
import type { ParsedSettingsV2 } from '../../lib/api'
import { UNIT_LABELS } from '../../lib/constants'
import { formatBusinessDate, formatDateTime, formatMoney, formatQty } from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import type { Lang } from '../../i18n/en'
import { displayName, returnReasonLabel, type PurchasesStrings } from './helpers'

const INK = '#001b2e'
const BRAND = '#1d3f58'
const MUTED = '#537692'
const LINE = '#b3cde4'
const TINT = '#eef3f9'
const PAPER = '#ffffff'

type ShopSettings = Pick<
  ParsedSettingsV2,
  'shopNameAr' | 'shopNameEn' | 'shopPhone' | 'taxNumber' | 'shopAddressAr' | 'shopAddressEn'
>

export interface DebitNoteInput {
  purchase: PurchaseDto
  ret: PurchaseReturnDto
  settings: ShopSettings | null
  lang: Lang
  strings: PurchasesStrings
}

function moneyCell(cents: number, lang: Lang): string {
  return `<span dir="ltr" style="white-space:nowrap">${escapeHtml(formatMoney(cents, 'USD', lang))}</span>`
}

/** Build the full printable HTML for a purchase return debit note. */
export function buildDebitNoteHtml({ purchase, ret, settings, lang, strings }: DebitNoteInput): string {
  const d = strings.returns.debitNote
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || ''
      : settings?.shopNameEn || settings?.shopNameAr || ''
  const shopAddress =
    lang === 'ar'
      ? settings?.shopAddressAr || settings?.shopAddressEn || ''
      : settings?.shopAddressEn || settings?.shopAddressAr || ''
  const shopPhone = settings?.shopPhone ?? ''
  const taxNumber = settings?.taxNumber ?? ''

  const tableCell = `border:1px solid ${LINE};padding:7px 9px;font-size:11.5px;vertical-align:top`
  const headCell = `background:${TINT};color:${INK};border:1px solid ${LINE};padding:7px 9px;font-size:11px;font-weight:700;text-align:start`
  const labelStyle = `color:${MUTED};font-size:10.5px;font-weight:600`
  const valueStyle = `color:${INK};font-size:12px;font-weight:600;margin-top:2px`

  const shopLines: string[] = []
  if (shopAddress) shopLines.push(escapeHtml(shopAddress))
  if (shopPhone) shopLines.push(`${escapeHtml(d.phone)}: <span dir="ltr">${escapeHtml(shopPhone)}</span>`)
  if (taxNumber) shopLines.push(`${escapeHtml(d.taxNumber)}: <span dir="ltr">${escapeHtml(taxNumber)}</span>`)

  const itemRows = ret.items
    .map((item, index) => {
      const unitLabel = UNIT_LABELS[item.unit]?.[lang] ?? item.unit
      const name = displayName(item, lang, item.sku || '—')
      return `<tr>
  <td style="${tableCell};text-align:center;color:${MUTED}">${index + 1}</td>
  <td style="${tableCell}">
    <div style="color:${INK};font-weight:600">${escapeHtml(name)}</div>
    ${item.sku ? `<div dir="ltr" style="color:${MUTED};font-size:10px;margin-top:2px">${escapeHtml(item.sku)}</div>` : ''}
  </td>
  <td style="${tableCell};white-space:nowrap">
    <span dir="ltr">${escapeHtml(formatQty(item.qty, lang))}</span>
    <span style="color:${MUTED};font-size:10px"> ${escapeHtml(unitLabel)}</span>
  </td>
  <td style="${tableCell};text-align:end">${moneyCell(item.unitCostUsdCents, lang)}</td>
  <td style="${tableCell};text-align:end;font-weight:700">${moneyCell(item.lineTotalUsdCents, lang)}</td>
</tr>`
    })
    .join('\n')

  const reasonText = returnReasonLabel(ret.reason, strings, lang)
  const purchaseRef = [
    `#${purchase.id}`,
    purchase.invoiceRef ? escapeHtml(purchase.invoiceRef) : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const metaTile = (label: string, value: string) => `<td style="width:50%;padding:6px 8px;vertical-align:top">
  <div style="${labelStyle}">${escapeHtml(label)}</div>
  <div style="${valueStyle}">${value}</div>
</td>`

  const noteBlock = (label: string, value: string) => `<tr>
  <td style="${labelStyle};padding-top:8px">${escapeHtml(label)}</td>
  <td style="color:${INK};font-size:12px;padding-top:8px;white-space:pre-wrap">${escapeHtml(value)}</td>
</tr>`

  const generatedAt = ret.createdAt ? formatDateTime(ret.createdAt, lang) : ''
  const issuedBy = [ret.actor, generatedAt].filter(Boolean).join(' · ')

  return `<div dir="${dir}" lang="${lang}" style="font-family:'Segoe UI',Tahoma,'Noto Naskh Arabic',Arial,sans-serif;color:${INK};background:${PAPER};-webkit-font-smoothing:antialiased;line-height:1.5">
  <table style="width:100%;border-collapse:collapse;margin-bottom:14px">
    <tr>
      <td style="background:${INK};color:${PAPER};padding:14px 16px;vertical-align:middle">
        <div style="font-size:19px;font-weight:700;letter-spacing:0.2px">${escapeHtml(shopName || strings.page.title)}</div>
        ${shopLines.length ? `<div style="margin-top:4px;font-size:10.5px;color:${LINE}">${shopLines.join(' · ')}</div>` : ''}
      </td>
      <td style="background:${INK};color:${PAPER};padding:14px 16px;text-align:end;vertical-align:middle;white-space:nowrap">
        <div style="font-size:16px;font-weight:700">${escapeHtml(d.title)}</div>
        <div dir="ltr" style="margin-top:3px;font-size:11px;color:${LINE};letter-spacing:0.4px">${escapeHtml(ret.returnNo)}</div>
      </td>
    </tr>
    <tr>
      <td colspan="2" style="height:4px;background:${BRAND};padding:0;font-size:0;line-height:0">&nbsp;</td>
    </tr>
  </table>

  <table style="width:100%;border-collapse:collapse;border:1px solid ${LINE};margin-bottom:14px">
    <tr>
      ${metaTile(d.supplier, escapeHtml(purchase.supplierName || '—'))}
      ${metaTile(d.purchaseRef, `<span dir="ltr">${purchaseRef}</span>`)}
    </tr>
    <tr>
      ${metaTile(d.returnNo, `<span dir="ltr">${escapeHtml(ret.returnNo)}</span>`)}
      ${metaTile(d.date, `<span dir="ltr">${escapeHtml(formatBusinessDate(ret.businessDate, lang))}</span>`)}
    </tr>
    ${
      reasonText || ret.note
        ? `<tr><td colspan="2" style="border-top:1px solid ${LINE};padding:4px 8px 8px">
      <table style="width:100%;border-collapse:collapse">
        ${reasonText ? noteBlock(d.reason, reasonText) : ''}
        ${ret.note ? noteBlock(d.note, ret.note) : ''}
      </table>
    </td></tr>`
        : ''
    }
  </table>

  <table style="width:100%;border-collapse:collapse;margin-bottom:12px">
    <thead>
      <tr>
        <th style="${headCell};width:30px;text-align:center">${escapeHtml(d.colNo)}</th>
        <th style="${headCell}">${escapeHtml(d.colProduct)}</th>
        <th style="${headCell};width:96px">${escapeHtml(d.colQty)}</th>
        <th style="${headCell};width:110px;text-align:end">${escapeHtml(d.colUnitCost)}</th>
        <th style="${headCell};width:110px;text-align:end">${escapeHtml(d.colLineTotal)}</th>
      </tr>
    </thead>
    <tbody>
${itemRows}
    </tbody>
    <tfoot>
      <tr>
        <td colspan="4" style="border:1px solid ${LINE};background:${TINT};padding:9px;text-align:end;font-size:12.5px;font-weight:700;color:${INK}">
          ${escapeHtml(d.total)}
        </td>
        <td style="border:1px solid ${LINE};background:${TINT};padding:9px;text-align:end;font-size:14px;font-weight:700;color:${INK}">
          ${moneyCell(ret.totalUsdCents, lang)}
        </td>
      </tr>
    </tfoot>
  </table>

  <table style="width:100%;border-collapse:collapse;margin-top:34px;page-break-inside:avoid">
    <tr>
      <td style="width:44%;vertical-align:bottom;padding:0 12px">
        <div style="border-top:1.5px solid ${INK};padding-top:6px">
          <div style="font-size:12px;font-weight:700;color:${INK}">${escapeHtml(d.signatureSupplier)}</div>
          <div style="font-size:10px;color:${MUTED};margin-top:2px">${escapeHtml(d.signatureName)}</div>
        </div>
      </td>
      <td style="width:12%"></td>
      <td style="width:44%;vertical-align:bottom;padding:0 12px">
        <div style="border-top:1.5px solid ${INK};padding-top:6px">
          <div style="font-size:12px;font-weight:700;color:${INK}">${escapeHtml(d.signatureReceiver)}</div>
          <div style="font-size:10px;color:${MUTED};margin-top:2px">${escapeHtml(d.signatureName)}</div>
        </div>
      </td>
    </tr>
  </table>

  <div style="margin-top:22px;border-top:1px solid ${LINE};padding-top:6px;display:flex;justify-content:space-between;gap:12px;font-size:9.5px;color:${MUTED}">
    <span>${escapeHtml(d.footer)}</span>
    ${issuedBy ? `<span>${escapeHtml(d.generatedBy)}: ${escapeHtml(issuedBy)}</span>` : ''}
  </div>
</div>`
}

/** Build and send the debit note to the browser print dialog. */
export function printDebitNote(input: DebitNoteInput): void {
  const html = buildDebitNoteHtml(input)
  printDocumentHtml(html, {
    title: `${input.strings.returns.debitNote.title} ${input.ret.returnNo}`,
    pageCss: 'size: A4; margin: 12mm;',
  })
}

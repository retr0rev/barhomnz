/**
 * Barcode / shelf label print HTML builder + browser print bridge.
 *
 * Labels print through the browser's own print dialog to any label printer
 * driver (`@page { size: <w>mm <h>mm; margin: 0 }`, one label per page).
 * All label markup/styles are inline with the FOREST MIST palette
 * (#001b2e ink, #1d3f58 brand, #537692 secondary, #b3cde4 line, #eef3f9 tint)
 * on white label stock.
 *
 * The app shell (`src/index.css`) hides every `body *` in print and reveals
 * only `#receipt-print`; `printLabelsHtml` injects its own later `<style>`
 * plus `#bh-label-print-root` that override those rules for the label pages
 * and cleans up after the print dialog closes.
 */
import JsBarcode from 'jsbarcode'
import { formatMoney } from './format'
import {
  barcodeFormatFor,
  barcodeValueFor,
  isValidEan13,
  labelProductName,
  type LabelItemInput,
  type LabelLang,
  type LabelTemplate,
} from './labels'

export const LABEL_PRINT_ROOT_ID = 'bh-label-print-root'
export const LABEL_PRINT_STYLE_ID = 'bh-label-print-style'

const SVG_NS = 'http://www.w3.org/2000/svg'
const MM_TO_PX = 96 / 25.4

export interface BarcodeSvgOptions {
  format?: 'EAN13' | 'CODE128'
  width?: number
  height?: number
  displayValue?: boolean
  fontSize?: number
  margin?: number
  textMargin?: number
  lineColor?: string
  background?: string
}

let canvasTextSupport: boolean | null = null

/**
 * JsBarcode measures the display text with a canvas 2D context. jsdom (unit
 * tests) has no canvas implementation, so detect that once and render the
 * bars without the embedded text there (the label HTML adds a caption).
 */
function supportsCanvasText(): boolean {
  if (canvasTextSupport !== null) return canvasTextSupport
  try {
    const canvas = document.createElement('canvas')
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    canvasTextSupport = ctx !== null && ctx !== undefined
  } catch {
    canvasTextSupport = false
  }
  return canvasTextSupport
}

/**
 * Render a barcode to an inline `<svg>` string using JsBarcode on a detached
 * SVG element. Returns '' outside a DOM or when the value cannot be encoded
 * (never throws — the label simply omits the barcode).
 */
export function renderBarcodeSvg(value: string, opts: BarcodeSvgOptions = {}): string {
  if (typeof document === 'undefined') return ''
  const clean = (value ?? '').trim()
  if (!clean) return ''
  const requestedFormat = opts.format ?? barcodeFormatFor(clean)
  const wantsDisplayValue = opts.displayValue ?? true
  const baseOptions = {
    width: opts.width ?? 1.5,
    height: opts.height ?? 28,
    displayValue: wantsDisplayValue && supportsCanvasText(),
    fontSize: opts.fontSize ?? 10,
    margin: opts.margin ?? 2,
    textMargin: opts.textMargin ?? 1,
    background: opts.background ?? '#ffffff',
    lineColor: opts.lineColor ?? '#001b2e',
  }
  const tryRender = (format: 'EAN13' | 'CODE128', displayValue: boolean): string => {
    const svg = document.createElementNS(SVG_NS, 'svg')
    JsBarcode(svg, clean, { ...baseOptions, format, displayValue })
    return new XMLSerializer().serializeToString(svg)
  }
  try {
    const format = requestedFormat === 'EAN13' && !isValidEan13(clean) ? 'CODE128' : requestedFormat
    return tryRender(format, baseOptions.displayValue)
  } catch {
    try {
      return tryRender('CODE128', false)
    } catch {
      return ''
    }
  }
}

export interface LabelsPrintOptions {
  widthMm: number
  heightMm: number
  storeName: string
  lang: LabelLang
  showCost?: boolean
  template?: LabelTemplate
  /** Extra CSS appended inside the fragment's `<style>` block. */
  extraCss?: string
}

export interface LabelPrintHostOptions {
  widthMm: number
  heightMm: number
  /** Delay before calling `window.print()` so layout can settle. */
  delayMs?: number
  /** Fallback cleanup delay if `afterprint` never fires (ms). */
  cleanupAfterMs?: number
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function clampNumber(value: number, min: number, max: number, fallback = min): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function clampInt(value: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function barcodeModules(value: string, format: 'EAN13' | 'CODE128'): number {
  const len = Math.max(1, value.length)
  return format === 'EAN13' ? 115 : 11 * len + 35
}

function barcodeWidthFor(value: string, widthMm: number): number {
  const format = barcodeFormatFor(value)
  const available = Math.max(36, (widthMm - 5) * MM_TO_PX)
  const raw = available / barcodeModules(value, format)
  return Math.round(Math.min(format === 'EAN13' ? 2.2 : 2, Math.max(0.65, raw)) * 100) / 100
}

function labelMoney(minor: number, currency: 'USD' | 'TL' | 'SYP', lang: LabelLang): string {
  return formatMoney(minor, currency, lang).replace(/[\u2066\u2069]/g, '')
}

function buildProductLabel(
  item: LabelItemInput,
  opts: { widthMm: number; heightMm: number; lang: LabelLang; showCost: boolean },
): string {
  const { widthMm, heightMm, lang, showCost } = opts
  const product = item.product
  const name = escapeHtml(labelProductName(product, lang))
  const usd = labelMoney(item.prices.usdMinor, 'USD', lang)
  const tl = labelMoney(item.prices.tlMinor, 'TL', lang)
  const syp = labelMoney(item.prices.sypMinor, 'SYP', lang)
  const cost = showCost
    ? labelMoney(
        typeof product.costUsdCents === 'number' && Number.isFinite(product.costUsdCents)
          ? Math.max(0, Math.trunc(product.costUsdCents))
          : 0,
        'USD',
        lang,
      )
    : null
  const barcodeValue = barcodeValueFor(product)
  const barcodeSvg = barcodeValue
    ? renderBarcodeSvg(barcodeValue, {
        format: barcodeFormatFor(barcodeValue),
        width: barcodeWidthFor(barcodeValue, widthMm),
        height: clampInt(heightMm * 0.7, 14, 30),
        displayValue: true,
        fontSize: 10,
        margin: 1,
        textMargin: 0,
        lineColor: '#001b2e',
        background: '#ffffff',
      })
    : ''
  const barcodeCaption =
    barcodeSvg && barcodeValue && !barcodeSvg.includes('<text')
      ? `<div style="font-size:9px;line-height:1.1;color:#001b2e;text-align:center;font-family:Arial,sans-serif">${escapeHtml(barcodeValue)}</div>`
      : ''
  const barcodeHtml = barcodeSvg
    ? `<div class="bh-label-barcode" style="display:flex;flex-direction:column;justify-content:center;align-items:center;overflow:hidden;flex-shrink:0">${barcodeSvg}${barcodeCaption}</div>`
    : barcodeValue
      ? `<div class="bh-label-barcode-text" style="font-size:9px;letter-spacing:0.08em;color:#537692;text-align:center">${escapeHtml(barcodeValue)}</div>`
      : ''

  const nameSize = clampNumber(heightMm * 0.16, 9, 14).toFixed(1)
  const usdSize = clampNumber(heightMm * 0.3, 14, 26).toFixed(1)
  const altSize = clampNumber(heightMm * 0.14, 8, 11).toFixed(1)
  const pad = clampNumber(Math.min(widthMm, heightMm) * 0.07, 1.1, 3).toFixed(2)

  return `<div class="bh-label bh-label-product" dir="${lang === 'ar' ? 'rtl' : 'ltr'}" style="width:${widthMm}mm;height:${heightMm}mm;box-sizing:border-box;overflow:hidden;padding:${pad}mm;display:flex;flex-direction:column;justify-content:space-between;page-break-after:always;break-after:page;background:#ffffff;color:#001b2e;font-family:'IBM Plex Sans Arabic','Segoe UI',Tahoma,Arial,sans-serif">
  <div class="bh-label-name" style="font-size:${nameSize}px;line-height:1.25;font-weight:700;color:#001b2e;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word">${name}</div>
  <div class="bh-label-prices" style="display:flex;flex-direction:column;gap:1px;min-height:0">
    <div class="bh-label-price-usd" style="font-size:${usdSize}px;line-height:1.05;font-weight:800;color:#1d3f58;white-space:nowrap">${escapeHtml(usd)}</div>
    <div class="bh-label-price-alt" style="display:flex;flex-wrap:wrap;align-items:center;gap:2px 6px;font-size:${altSize}px;line-height:1.2;font-weight:600;color:#537692">
      <span>${escapeHtml(tl)}</span><span style="color:#b3cde4">•</span><span>${escapeHtml(syp)}</span>
    </div>
    ${cost !== null ? `<div class="bh-label-cost" style="font-size:8.5px;line-height:1.2;color:#537692">${escapeHtml(cost)}</div>` : ''}
  </div>
  ${barcodeHtml}
</div>`
}

function buildShelfLabel(
  item: LabelItemInput,
  opts: { widthMm: number; heightMm: number; lang: LabelLang; showCost: boolean },
): string {
  const { widthMm, heightMm, lang, showCost } = opts
  const product = item.product
  const name = escapeHtml(labelProductName(product, lang))
  const usd = labelMoney(item.prices.usdMinor, 'USD', lang)
  const tl = labelMoney(item.prices.tlMinor, 'TL', lang)
  const syp = labelMoney(item.prices.sypMinor, 'SYP', lang)
  const cost = showCost
    ? labelMoney(
        typeof product.costUsdCents === 'number' && Number.isFinite(product.costUsdCents)
          ? Math.max(0, Math.trunc(product.costUsdCents))
          : 0,
        'USD',
        lang,
      )
    : null
  const barcodeValue = barcodeValueFor(product)
  const barcodeSvg = barcodeValue
    ? renderBarcodeSvg(barcodeValue, {
        format: barcodeFormatFor(barcodeValue),
        width: barcodeWidthFor(barcodeValue, widthMm),
        height: clampInt(heightMm * 0.45, 10, 20),
        displayValue: false,
        margin: 0,
        lineColor: '#001b2e',
        background: '#ffffff',
      })
    : ''
  const barcodeHtml = barcodeSvg
    ? `<div class="bh-label-barcode" style="display:flex;justify-content:center;align-items:flex-end;overflow:hidden;flex-shrink:0;max-height:30%">${barcodeSvg}</div>`
    : ''

  const nameSize = clampNumber(heightMm * 0.13, 8, 11).toFixed(1)
  const bigSize = clampNumber(heightMm * 0.28, 15, 28).toFixed(1)
  const sypSize = clampNumber(heightMm * 0.13, 8, 12).toFixed(1)
  const pad = clampNumber(Math.min(widthMm, heightMm) * 0.06, 1, 2.5).toFixed(2)

  return `<div class="bh-label bh-label-shelf" dir="${lang === 'ar' ? 'rtl' : 'ltr'}" style="width:${widthMm}mm;height:${heightMm}mm;box-sizing:border-box;overflow:hidden;padding:${pad}mm;display:flex;flex-direction:column;justify-content:space-between;page-break-after:always;break-after:page;background:#ffffff;color:#001b2e;font-family:'IBM Plex Sans Arabic','Segoe UI',Tahoma,Arial,sans-serif">
  <div class="bh-label-name" style="font-size:${nameSize}px;line-height:1.2;font-weight:700;color:#001b2e;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${name}</div>
  <div class="bh-label-prices" style="display:flex;flex-direction:column;gap:1px;min-height:0">
    <div class="bh-label-price-row" style="display:flex;align-items:baseline;justify-content:space-between;gap:4px;flex-wrap:wrap">
      <span class="bh-label-price-usd" style="font-size:${bigSize}px;line-height:1.05;font-weight:800;color:#1d3f58;white-space:nowrap">${escapeHtml(usd)}</span>
      <span class="bh-label-price-tl" style="font-size:${bigSize}px;line-height:1.05;font-weight:800;color:#537692;white-space:nowrap">${escapeHtml(tl)}</span>
    </div>
    <div class="bh-label-price-syp" style="font-size:${sypSize}px;line-height:1.2;font-weight:600;color:#537692;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(syp)}</div>
    ${cost !== null ? `<div class="bh-label-cost" style="font-size:8px;line-height:1.2;color:#537692">${escapeHtml(cost)}</div>` : ''}
  </div>
  ${barcodeHtml}
</div>`
}

/**
 * Build the printable labels HTML fragment: a `<style>` block with the
 * `@page` size and label CSS plus one `.bh-label` per physical copy.
 */
export function buildLabelsPrintHtml(
  items: LabelItemInput[],
  opts: LabelsPrintOptions,
): string {
  const widthMm = clampNumber(opts.widthMm, 15, 200, 40)
  const heightMm = clampNumber(opts.heightMm, 10, 200, 30)
  const lang: LabelLang = opts.lang === 'en' ? 'en' : 'ar'
  const template: LabelTemplate = opts.template === 'shelf' ? 'shelf' : 'product'
  const showCost = opts.showCost === true
  const storeName = (opts.storeName ?? '').trim()

  const pages: string[] = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.product || !item.prices) continue
    const copies = clampInt(item.copies ?? 1, 1, 99)
    const itemTemplate: LabelTemplate = item.template === 'shelf' || item.template === 'product'
      ? item.template
      : template
    const render = itemTemplate === 'shelf' ? buildShelfLabel : buildProductLabel
    const html = render(
      { ...item, prices: item.prices },
      { widthMm, heightMm, lang, showCost },
    )
    for (let i = 0; i < copies; i++) pages.push(html)
  }

  return `<style>
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
.bh-labels { margin: 0; padding: 0; }
.bh-label { page-break-after: always; break-after: page; }
.bh-label:last-child { page-break-after: auto; break-after: auto; }
.bh-label .bh-label-barcode svg { max-width: 100%; height: auto; display: block; }
.bh-label-store { display: none; }
${opts.extraCss ?? ''}
</style>
<div class="bh-labels" data-store="${escapeHtml(storeName)}" data-template="${template}">
${pages.join('\n')}
</div>`
}

/** Remove the injected label print root/style. */
export function cleanupLabelsPrint(): void {
  if (typeof document === 'undefined') return
  document.getElementById(LABEL_PRINT_ROOT_ID)?.remove()
  document.getElementById(LABEL_PRINT_STYLE_ID)?.remove()
}

function labelsPrintCss(widthMm: number, heightMm: number): string {
  return `
#${LABEL_PRINT_ROOT_ID} { display: none !important; }
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0 !important; }
@media print {
  @page { size: ${widthMm}mm ${heightMm}mm; margin: 0 !important; }
  html, body {
    margin: 0 !important;
    padding: 0 !important;
    background: #ffffff !important;
    height: auto !important;
    overflow: visible !important;
  }
  body > *:not(#${LABEL_PRINT_ROOT_ID}) { display: none !important; }
  body * { visibility: hidden !important; }
  #${LABEL_PRINT_ROOT_ID},
  #${LABEL_PRINT_ROOT_ID} * { visibility: visible !important; }
  #${LABEL_PRINT_ROOT_ID} {
    display: block !important;
    position: static !important;
    width: auto !important;
    height: auto !important;
    max-width: none !important;
    max-height: none !important;
    overflow: visible !important;
    margin: 0 !important;
    padding: 0 !important;
    background: #ffffff !important;
    color: #001b2e !important;
  }
  #${LABEL_PRINT_ROOT_ID} * {
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
    box-shadow: none !important;
    text-shadow: none !important;
  }
  #${LABEL_PRINT_ROOT_ID} .bh-label {
    page-break-after: always;
    break-after: page;
  }
  #${LABEL_PRINT_ROOT_ID} .bh-label:last-child {
    page-break-after: auto;
    break-after: auto;
  }
}
`
}

/**
 * Inject the label HTML + overriding print CSS, call `window.print()` after a
 * short layout delay and clean up when the print dialog closes.
 * Returns the cleanup function, or null when printing could not start
 * (no DOM / no `window.print`).
 */
export function printLabelsHtml(
  html: string,
  opts: LabelPrintHostOptions,
): (() => void) | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  if (!document.body || !document.head) return null
  if (typeof window.print !== 'function') return null
  const widthMm = clampNumber(opts.widthMm, 15, 200, 40)
  const heightMm = clampNumber(opts.heightMm, 10, 200, 30)
  cleanupLabelsPrint()

  const style = document.createElement('style')
  style.id = LABEL_PRINT_STYLE_ID
  style.textContent = labelsPrintCss(widthMm, heightMm)
  document.head.appendChild(style)

  const root = document.createElement('div')
  root.id = LABEL_PRINT_ROOT_ID
  root.setAttribute('aria-hidden', 'true')
  root.innerHTML = html
  document.body.appendChild(root)

  const delay = Number.isFinite(opts.delayMs) ? Math.max(0, opts.delayMs ?? 50) : 50
  const cleanupAfter = Math.max(
    1000,
    Number.isFinite(opts.cleanupAfterMs) ? (opts.cleanupAfterMs as number) : 60_000,
  )

  let cleaned = false
  let printTimer = 0
  let fallbackTimer = 0
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    window.clearTimeout(printTimer)
    window.clearTimeout(fallbackTimer)
    window.removeEventListener('afterprint', cleanup)
    cleanupLabelsPrint()
  }

  window.addEventListener('afterprint', cleanup)
  printTimer = window.setTimeout(() => {
    if (cleaned) return
    try {
      window.print()
    } catch {
      cleanup()
      return
    }
    fallbackTimer = window.setTimeout(cleanup, cleanupAfter)
  }, delay)

  return cleanup
}

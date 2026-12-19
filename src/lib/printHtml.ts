/**
 * Printable HTML documents (purchase debit notes, and other A4-style forms).
 *
 * The app shell's print CSS (`src/index.css`) hides every `body *` element and
 * only reveals `#receipt-print`. This helper injects its own later `<style>`
 * plus a hidden `#bh-doc-print-root` container, overrides the global print
 * rules, calls `window.print()` and cleans everything up afterwards.
 *
 * All styling inside the injected document must be inline (Tailwind classes
 * inside dynamically-built HTML strings are not reliable in print).
 */

export const PRINT_DOC_ROOT_ID = 'bh-doc-print-root'
export const PRINT_DOC_STYLE_ID = 'bh-doc-print-style'

const DEFAULT_PAGE_CSS = 'size: A4; margin: 12mm;'

export interface PrintDocumentOptions {
  /** Document title while printing (also suggested PDF filename). */
  title?: string
  /** Contents of the `@page { ... }` rule; defaults to A4 with 12mm margins. */
  pageCss?: string
  /** Extra CSS appended inside the `@media print` block. */
  extraCss?: string
  /** Delay before calling `window.print()` so layout can settle. */
  delayMs?: number
  /** Fallback cleanup delay if `afterprint` never fires (ms). */
  cleanupAfterMs?: number
}

/** Escape text for safe interpolation into printable HTML. */
export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildPrintCss(pageCss: string, extraCss: string): string {
  return `
#${PRINT_DOC_ROOT_ID} {
  display: none !important;
}
@media print {
  @page { ${pageCss} }
  html, body {
    margin: 0 !important;
    padding: 0 !important;
    background: #ffffff !important;
    height: auto !important;
    overflow: visible !important;
  }
  /* Hide the app shell completely in print: no stray blank pages. */
  body > *:not(#${PRINT_DOC_ROOT_ID}) {
    display: none !important;
  }
  body * {
    visibility: hidden !important;
  }
  #${PRINT_DOC_ROOT_ID},
  #${PRINT_DOC_ROOT_ID} * {
    visibility: visible !important;
  }
  #${PRINT_DOC_ROOT_ID} {
    display: block !important;
    position: static !important;
    width: 100% !important;
    max-width: none !important;
    max-height: none !important;
    height: auto !important;
    overflow: visible !important;
    margin: 0 !important;
    padding: 0 !important;
    background: #ffffff !important;
    color: #001b2e !important;
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }
  #${PRINT_DOC_ROOT_ID} * {
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
    box-shadow: none !important;
    text-shadow: none !important;
  }
  ${extraCss}
}
`
}

/** Remove any injected print document root and style, restoring the title. */
export function cleanupPrintDocument(): void {
  if (typeof document === 'undefined') return
  document.getElementById(PRINT_DOC_ROOT_ID)?.remove()
  document.getElementById(PRINT_DOC_STYLE_ID)?.remove()
  const previousTitle = document.documentElement.dataset.bhDocPrintPrevTitle
  if (previousTitle !== undefined) {
    document.title = previousTitle
    delete document.documentElement.dataset.bhDocPrintPrevTitle
  }
}

/**
 * Inject the printable markup into the document (hidden on screen, visible in
 * print). Returns false when not running in a browser.
 */
export function injectPrintDocument(
  bodyHtml: string,
  options: PrintDocumentOptions = {},
): boolean {
  if (typeof document === 'undefined' || !document.body || !document.head) return false
  cleanupPrintDocument()

  if (options.title) {
    document.documentElement.dataset.bhDocPrintPrevTitle = document.title
    document.title = options.title
  }

  const style = document.createElement('style')
  style.id = PRINT_DOC_STYLE_ID
  style.textContent = buildPrintCss(options.pageCss ?? DEFAULT_PAGE_CSS, options.extraCss ?? '')
  document.head.appendChild(style)

  const root = document.createElement('div')
  root.id = PRINT_DOC_ROOT_ID
  root.setAttribute('aria-hidden', 'true')
  root.innerHTML = bodyHtml
  document.body.appendChild(root)
  return true
}

/**
 * Inject the document, print it, and clean up after the print dialog closes
 * (via `afterprint` plus a timeout fallback).
 */
export function printDocumentHtml(bodyHtml: string, options: PrintDocumentOptions = {}): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const injected = injectPrintDocument(bodyHtml, options)
  if (!injected) return

  const canPrint = typeof window.print === 'function'
  if (!canPrint) {
    cleanupPrintDocument()
    return
  }

  const delay = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs ?? 30) : 30
  const cleanupAfter = Math.max(
    1000,
    Number.isFinite(options.cleanupAfterMs) ? (options.cleanupAfterMs as number) : 60_000,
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
    cleanupPrintDocument()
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
}

/**
 * WYSIWYG receipt PDF (Barhomnz 2.1).
 *
 * Rasterises the on-screen receipt DOM (`#receipt-print`) with html2canvas
 * and places the image on a single 80mm-wide PDF page, so the downloaded
 * PDF is exactly the receipt the user sees in the modal (Arabic shaping,
 * fonts, layout and the brand tagline included).
 */
const PAGE_WIDTH_MM = 80
const MIN_HEIGHT_MM = 40

/**
 * Convert a mounted receipt element to a single-page PDF blob whose width
 * is always 80mm and whose height follows the rendered receipt.
 */
export async function receiptElementToPdfBlob(element: HTMLElement): Promise<Blob> {
  if (!element) {
    throw new Error('Receipt element is not available')
  }

  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
    import('html2canvas'),
    import('jspdf'),
  ])

  const canvas = await html2canvas(element, {
    scale: 2,
    backgroundColor: '#ffffff',
    useCORS: true,
    logging: false,
    windowWidth: element.scrollWidth,
  })

  if (canvas.width === 0 || canvas.height === 0) {
    throw new Error('Receipt snapshot is empty')
  }

  const heightMm = Math.max(MIN_HEIGHT_MM, (PAGE_WIDTH_MM * canvas.height) / canvas.width)
  const doc = new jsPDF({
    unit: 'mm',
    format: [PAGE_WIDTH_MM, heightMm],
    orientation: 'portrait',
  })
  // JPEG keeps the file small enough to share (a few hundred KB) while
  // remaining visually identical at the receipt's print size.
  doc.addImage(canvas.toDataURL('image/jpeg', 0.94), 'JPEG', 0, 0, PAGE_WIDTH_MM, heightMm)
  return doc.output('blob')
}

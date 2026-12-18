/**
 * Pure return preview math for the Sales page return modal.
 *
 * Mirrors `server/api/returns.ts` (`computeReturnLines`) exactly so the live
 * refund preview matches what `POST /api/sales/:id/refunds` computes:
 *  - prior returns are subtracted from the frozen sale line values;
 *  - each requested quantity is allocated proportionally with the same
 *    cumulative floor rule: `take >= remainingQty ? remaining : floor(remaining * take / remainingQty)`;
 *  - line tax (USD cents + payment minor) is allocated with the same rule.
 *
 * Quantities are in base units (the same unit `refund_items.qty` stores and
 * `sale_items.base_qty` holds).
 */

export interface ReturnPreviewSaleLine {
  /** `sale_items.id`. */
  id: number
  /** Sold quantity in base units. */
  baseQty: number
  netLineTotalUsdCents: number
  netLineTotalMinor: number
  taxUsdCents?: number
  taxPaymentMinor?: number
}

export interface ReturnPreviewPriorItem {
  saleItemId: number
  qty: number
  refundUsdCents?: number
  refundPaymentMinor?: number
  taxUsdCents?: number
  taxPaymentMinor?: number
}

export interface ReturnPreviewPriorRefund {
  items: readonly ReturnPreviewPriorItem[]
}

export interface PriorReturnTotals {
  qty: number
  refundUsdCents: number
  refundPaymentMinor: number
  taxUsdCents: number
  taxPaymentMinor: number
}

export interface ReturnPreviewOptions {
  /** Whether tax was included in the sale line prices (`sale.taxInclusive`). */
  taxInclusive?: boolean
}

export interface ReturnableLineState<T extends ReturnPreviewSaleLine = ReturnPreviewSaleLine> {
  line: T
  prior: PriorReturnTotals
  remainingQty: number
  remainingUsdCents: number
  remainingMinor: number
  remainingTaxUsdCents: number
  remainingTaxMinor: number
}

export interface ReturnPreviewLineResult {
  saleItemId: number
  remainingQty: number
  requestedQty: number
  /** Quantity actually applied (0 when invalid or over the remaining qty). */
  qty: number
  refundUsdCents: number
  refundPaymentMinor: number
  taxUsdCents: number
  taxPaymentMinor: number
}

export interface ReturnPreviewResult {
  lines: ReturnPreviewLineResult[]
  refundUsdCents: number
  refundPaymentMinor: number
  taxUsdCents: number
  taxPaymentMinor: number
}

function intOrZero(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
}

function emptyPrior(): PriorReturnTotals {
  return {
    qty: 0,
    refundUsdCents: 0,
    refundPaymentMinor: 0,
    taxUsdCents: 0,
    taxPaymentMinor: 0,
  }
}

/** Aggregate prior return items per `saleItemId` across every refund. */
export function priorReturnTotals(
  refunds: readonly ReturnPreviewPriorRefund[],
): Map<number, PriorReturnTotals> {
  const totals = new Map<number, PriorReturnTotals>()
  for (const refund of refunds) {
    if (!refund || !Array.isArray(refund.items)) continue
    for (const item of refund.items) {
      const entry = totals.get(item.saleItemId) ?? emptyPrior()
      entry.qty += intOrZero(item.qty)
      entry.refundUsdCents += intOrZero(item.refundUsdCents)
      entry.refundPaymentMinor += intOrZero(item.refundPaymentMinor)
      entry.taxUsdCents += intOrZero(item.taxUsdCents)
      entry.taxPaymentMinor += intOrZero(item.taxPaymentMinor)
      totals.set(item.saleItemId, entry)
    }
  }
  return totals
}

/**
 * Whole-line USD base the return engine uses for a sale line.
 *
 * The backend refunds `(net_ex_tax_usd_cents ?? net_line_total_usd_cents) + tax_usd_cents`,
 * i.e. the tax-inclusive USD net. The mapped sale line only exposes
 * `netLineTotalUsdCents`, which is ex-tax for tax-exclusive sales and already
 * tax-inclusive for tax-inclusive sales, so exclusive lines add their tax.
 */
export function returnBaseUsdCents(
  line: ReturnPreviewSaleLine,
  taxInclusive = false,
): number {
  const net = intOrZero(line.netLineTotalUsdCents)
  const tax = intOrZero(line.taxUsdCents)
  return taxInclusive ? net : net + tax
}

/** Exact mirror of the backend `allocate(remainingValue, takeQty, remainingQty)`. */
export function allocateReturnValue(
  remainingValue: number,
  takeQty: number,
  remainingQty: number,
): number {
  if (remainingQty <= 0 || takeQty <= 0) return 0
  if (takeQty >= remainingQty) return remainingValue
  return Math.floor((remainingValue * takeQty) / remainingQty)
}

/** Per-line remaining quantities/values after all prior returns. */
export function computeReturnableLines<T extends ReturnPreviewSaleLine>(
  saleLines: readonly T[],
  refunds: readonly ReturnPreviewPriorRefund[],
  options: ReturnPreviewOptions = {},
): Array<ReturnableLineState<T>> {
  const taxInclusive = options.taxInclusive === true
  const priorByItem = priorReturnTotals(refunds)
  return saleLines.map((line) => {
    const prior = priorByItem.get(line.id) ?? emptyPrior()
    return {
      line,
      prior,
      remainingQty: Math.max(intOrZero(line.baseQty) - prior.qty, 0),
      remainingUsdCents: Math.max(
        returnBaseUsdCents(line, taxInclusive) - prior.refundUsdCents,
        0,
      ),
      remainingMinor: Math.max(
        intOrZero(line.netLineTotalMinor) - prior.refundPaymentMinor,
        0,
      ),
      remainingTaxUsdCents: Math.max(
        intOrZero(line.taxUsdCents) - prior.taxUsdCents,
        0,
      ),
      remainingTaxMinor: Math.max(
        intOrZero(line.taxPaymentMinor) - prior.taxPaymentMinor,
        0,
      ),
    }
  })
}

/**
 * Live refund preview for the requested base-unit quantities.
 *
 * `requestedQty` maps `saleItemId` → integer base quantity. Lines whose entry
 * is missing, non-integer, non-positive, or greater than the remaining qty
 * contribute zero (the caller validates and surfaces the error). The result
 * still contains one row per sale line so callers can look up a line's share
 * directly.
 */
export function computeReturnPreview(
  saleLines: readonly ReturnPreviewSaleLine[],
  refunds: readonly ReturnPreviewPriorRefund[],
  requestedQty: Readonly<Record<number, number>>,
  options: ReturnPreviewOptions = {},
): ReturnPreviewResult {
  const returnable = computeReturnableLines(saleLines, refunds, options)
  const lines: ReturnPreviewLineResult[] = []
  let refundUsdCents = 0
  let refundPaymentMinor = 0
  let taxUsdCents = 0
  let taxPaymentMinor = 0

  for (const entry of returnable) {
    const saleItemId = entry.line.id
    const raw = requestedQty[saleItemId]
    const requested = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
    const valid =
      Number.isSafeInteger(requested) && requested > 0 && requested <= entry.remainingQty
    const qty = valid ? requested : 0
    if (qty <= 0) {
      lines.push({
        saleItemId,
        remainingQty: entry.remainingQty,
        requestedQty: requested,
        qty: 0,
        refundUsdCents: 0,
        refundPaymentMinor: 0,
        taxUsdCents: 0,
        taxPaymentMinor: 0,
      })
      continue
    }

    const lineUsd = allocateReturnValue(
      entry.remainingUsdCents,
      qty,
      entry.remainingQty,
    )
    const lineMinor = allocateReturnValue(
      entry.remainingMinor,
      qty,
      entry.remainingQty,
    )
    const lineTaxUsd = allocateReturnValue(
      entry.remainingTaxUsdCents,
      qty,
      entry.remainingQty,
    )
    const lineTaxMinor = allocateReturnValue(
      entry.remainingTaxMinor,
      qty,
      entry.remainingQty,
    )

    lines.push({
      saleItemId,
      remainingQty: entry.remainingQty,
      requestedQty: requested,
      qty,
      refundUsdCents: lineUsd,
      refundPaymentMinor: lineMinor,
      taxUsdCents: lineTaxUsd,
      taxPaymentMinor: lineTaxMinor,
    })
    refundUsdCents += lineUsd
    refundPaymentMinor += lineMinor
    taxUsdCents += lineTaxUsd
    taxPaymentMinor += lineTaxMinor
  }

  return {
    lines,
    refundUsdCents,
    refundPaymentMinor,
    taxUsdCents,
    taxPaymentMinor,
  }
}

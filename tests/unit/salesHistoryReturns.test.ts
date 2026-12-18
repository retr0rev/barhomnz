import { describe, expect, it } from 'vitest'
import {
  allocateReturnValue,
  computeReturnPreview,
  computeReturnableLines,
  priorReturnTotals,
  type ReturnPreviewPriorRefund,
  type ReturnPreviewSaleLine,
} from '../../src/lib/returnsPreview'

function line(overrides: Partial<ReturnPreviewSaleLine> = {}): ReturnPreviewSaleLine {
  return {
    id: 1,
    baseQty: 3,
    netLineTotalUsdCents: 1000,
    netLineTotalMinor: 1000,
    taxUsdCents: 0,
    taxPaymentMinor: 0,
    ...overrides,
  }
}

function priorRefund(
  items: ReturnPreviewPriorRefund['items'],
): ReturnPreviewPriorRefund {
  return { items }
}

describe('returnsPreview — backend parity', () => {
  it('allocates partial returns with the same cumulative floor rule as the server', () => {
    // Mirror of the backend legacy vector: 3 units for 1000 minor total.
    const first = computeReturnPreview([line()], [], { 1: 1 })
    expect(first.refundUsdCents).toBe(333)
    expect(first.refundPaymentMinor).toBe(333)
    expect(first.lines[0]).toMatchObject({ qty: 1, remainingQty: 3 })

    // Two units already refunded at 666 leaves 334 for the final unit.
    const prior = [
      priorRefund([
        { saleItemId: 1, qty: 2, refundUsdCents: 666, refundPaymentMinor: 666 },
      ]),
    ]
    const last = computeReturnPreview([line()], prior, { 1: 1 })
    expect(last.refundUsdCents).toBe(334)
    expect(last.refundPaymentMinor).toBe(334)
    expect(last.lines[0]).toMatchObject({ qty: 1, remainingQty: 1 })
  })

  it('returns the whole remaining value without rounding loss when taking all remaining units', () => {
    const prior = [
      priorRefund([
        { saleItemId: 1, qty: 1, refundUsdCents: 333, refundPaymentMinor: 333 },
      ]),
    ]
    const full = computeReturnPreview([line()], prior, { 1: 2 })
    expect(full.refundUsdCents).toBe(667)
    expect(full.refundPaymentMinor).toBe(667)

    const half = computeReturnPreview([line()], prior, { 1: 1 })
    expect(half.refundPaymentMinor).toBe(333)
  })

  it('allocates line tax proportionally exactly like the v2 backend', () => {
    const taxed = line({
      baseQty: 4,
      netLineTotalUsdCents: 4000,
      netLineTotalMinor: 4000,
      taxUsdCents: 600,
      taxPaymentMinor: 600,
    })

    // Tax-inclusive sale: mapped line USD net already contains the tax, so
    // it equals the backend's tax-inclusive USD base.
    const first = computeReturnPreview([taxed], [], { 1: 2 }, { taxInclusive: true })
    expect(first.lines[0]).toMatchObject({
      qty: 2,
      refundUsdCents: 2000,
      refundPaymentMinor: 2000,
      taxUsdCents: 300,
      taxPaymentMinor: 300,
    })
    expect(first.taxUsdCents).toBe(300)
    expect(first.taxPaymentMinor).toBe(300)

    const prior = [
      priorRefund([
        {
          saleItemId: 1,
          qty: 2,
          refundUsdCents: 2000,
          refundPaymentMinor: 2000,
          taxUsdCents: 300,
          taxPaymentMinor: 300,
        },
      ]),
    ]
    const second = computeReturnPreview([taxed], prior, { 1: 2 }, { taxInclusive: true })
    expect(second.lines[0]).toMatchObject({
      qty: 2,
      refundUsdCents: 2000,
      refundPaymentMinor: 2000,
      taxUsdCents: 300,
      taxPaymentMinor: 300,
    })
    expect(second.taxUsdCents).toBe(300)
  })

  it('adds line tax to the USD base only for tax-exclusive sales', () => {
    // Exclusive: unit price 1000 × 2, 15% tax → charged minor 2300; the
    // backend refunds USD base = net(ex-tax) + tax = 2300 for the whole line.
    const exclusive = line({
      baseQty: 2,
      netLineTotalUsdCents: 2000,
      netLineTotalMinor: 2300,
      taxUsdCents: 300,
      taxPaymentMinor: 300,
    })
    const exPreview = computeReturnPreview([exclusive], [], { 1: 1 }, { taxInclusive: false })
    expect(exPreview.lines[0]).toMatchObject({
      refundUsdCents: 1150,
      refundPaymentMinor: 1150,
      taxUsdCents: 150,
      taxPaymentMinor: 150,
    })

    // Inclusive: the line USD net already contains the tax, so the USD base
    // stays netLineTotalUsdCents (backend: (net - tax) + tax = net).
    const inclusive = line({
      baseQty: 2,
      netLineTotalUsdCents: 2000,
      netLineTotalMinor: 2000,
      taxUsdCents: 261,
      taxPaymentMinor: 261,
    })
    const inPreview = computeReturnPreview([inclusive], [], { 1: 1 }, { taxInclusive: true })
    expect(inPreview.lines[0]).toMatchObject({
      refundUsdCents: 1000,
      refundPaymentMinor: 1000,
      taxUsdCents: 130,
      taxPaymentMinor: 130,
    })
  })
})

describe('returnsPreview — remaining quantities & guards', () => {
  it('aggregates prior returns across multiple refunds', () => {
    const refunds = [
      priorRefund([
        { saleItemId: 7, qty: 1, refundUsdCents: 250, refundPaymentMinor: 250 },
      ]),
      priorRefund([
        { saleItemId: 7, qty: 1, refundUsdCents: 250, refundPaymentMinor: 250 },
        { saleItemId: 8, qty: 1, refundUsdCents: 125, refundPaymentMinor: 125 },
      ]),
    ]
    const totals = priorReturnTotals(refunds)
    expect(totals.get(7)).toMatchObject({ qty: 2, refundUsdCents: 500, refundPaymentMinor: 500 })
    expect(totals.get(8)).toMatchObject({ qty: 1, refundUsdCents: 125 })

    const lines = [
      line({ id: 7, baseQty: 2, netLineTotalUsdCents: 500, netLineTotalMinor: 500 }),
      line({ id: 8, baseQty: 3, netLineTotalUsdCents: 375, netLineTotalMinor: 375 }),
    ]
    const returnable = computeReturnableLines(lines, refunds)
    expect(returnable.find((entry) => entry.line.id === 7)?.remainingQty).toBe(0)
    expect(returnable.find((entry) => entry.line.id === 8)).toMatchObject({
      remainingQty: 2,
      remainingUsdCents: 250,
      remainingMinor: 250,
    })

    // Exhausted line contributes nothing even if requested.
    const preview = computeReturnPreview(lines, refunds, { 7: 1, 8: 2 })
    expect(preview.lines.find((entry) => entry.saleItemId === 7)).toMatchObject({
      qty: 0,
      refundPaymentMinor: 0,
    })
    expect(preview.lines.find((entry) => entry.saleItemId === 8)).toMatchObject({
      qty: 2,
      refundPaymentMinor: 250,
    })
    expect(preview.refundPaymentMinor).toBe(250)
  })

  it('ignores non-integer, negative, and over-remaining quantities', () => {
    const saleLine = line({ id: 3, baseQty: 3, netLineTotalUsdCents: 900, netLineTotalMinor: 900 })
    for (const bad of [-1, 1.5, 4, Number.NaN]) {
      const preview = computeReturnPreview([saleLine], [], { 3: bad })
      expect(preview.lines[0]).toMatchObject({ qty: 0, refundPaymentMinor: 0 })
      expect(preview.refundPaymentMinor).toBe(0)
    }

    const valid = computeReturnPreview([saleLine], [], { 3: 1 })
    expect(valid.lines[0]).toMatchObject({ qty: 1, refundPaymentMinor: 300 })
  })

  it('allocateReturnValue mirrors take >= remaining ? remaining : floor(remaining × take / remainingQty)', () => {
    expect(allocateReturnValue(1000, 3, 3)).toBe(1000)
    expect(allocateReturnValue(1000, 1, 3)).toBe(333)
    expect(allocateReturnValue(667, 2, 2)).toBe(667)
    expect(allocateReturnValue(667, 1, 2)).toBe(333)
    expect(allocateReturnValue(1000, 0, 3)).toBe(0)
    expect(allocateReturnValue(1000, 1, 0)).toBe(0)
  })
})

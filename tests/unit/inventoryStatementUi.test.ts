import { describe, expect, it } from 'vitest'
import {
  buildInventoryStatementPrintHtml,
  movementDescription,
  movementRefLabel,
  movementTypeLabel,
} from '../../src/components/reports/InventoryStatementView'
import {
  categoryDescendantIds,
  categoryTreeRows,
} from '../../src/pages/ProductsPage'
import type { InventoryStatementDto, InventoryStatementMovementsDto } from '../../src/lib/api'
import { type CategorySummary } from '../../src/lib/api'
import { tr } from '../../src/i18n/v2/tr'
import reportsStrings from '../../src/i18n/v2/reports'

const sAr = tr(reportsStrings, 'ar').detailed
const sEn = tr(reportsStrings, 'en').detailed

describe('inventory statement movement helpers', () => {
  it('maps known kinds to localized labels and falls back to rawType', () => {
    expect(movementTypeLabel('sale', 'sale', sAr)).toBe('بيع')
    expect(movementTypeLabel('opening', 'stocktake', sEn)).toBe('Opening balance')
    expect(movementTypeLabel('damage', 'damage', sEn)).toBe('Damage')
    expect(movementTypeLabel('legacy_kind', 'legacy_type', sEn)).toBe('legacy_type')
    expect(movementTypeLabel('', null, sEn)).toBe('Other movement')
  })

  it('resolves document references', () => {
    expect(movementRefLabel({ refNo: 'R-0001', referenceId: 5 })).toBe('R-0001')
    expect(movementRefLabel({ refNo: null, referenceId: 12 })).toBe('#12')
    expect(movementRefLabel({ refNo: '  ', referenceId: null })).toBe('—')
  })

  it('combines description, party and note with reason fallback', () => {
    expect(
      movementDescription({
        description: 'Sale',
        partyName: 'Ali',
        note: 'paid cash',
        reason: null,
      }),
    ).toBe('Sale · Ali · paid cash')
    expect(
      movementDescription({
        description: null,
        partyName: null,
        note: null,
        reason: 'count correction',
      }),
    ).toBe('count correction')
    expect(
      movementDescription({ description: ' ', partyName: '', note: null, reason: null }),
    ).toBe('—')
  })
})

describe('category tree helpers', () => {
  const cat = (id: number, parentId: number | null, sortOrder = 0): CategorySummary => ({
    id,
    nameAr: `صنف ${id}`,
    nameEn: `Cat ${id}`,
    active: true,
    color: '#1d3f58',
    icon: 'package',
    sortOrder,
    parentId,
  })

  it('orders categories in depth-first parent→child order with depth', () => {
    const rows = categoryTreeRows([
      cat(1, null, 1),
      cat(2, 1, 2),
      cat(3, 2, 0),
      cat(4, null, 0),
    ])
    expect(rows.map((row) => [row.cat.id, row.depth])).toEqual([
      [4, 0],
      [1, 0],
      [2, 1],
      [3, 2],
    ])
  })

  it('collects descendant ids inclusively', () => {
    const list = [cat(1, null), cat(2, 1), cat(3, 2), cat(4, null)]
    expect([...categoryDescendantIds(list, 1)].sort()).toEqual([1, 2, 3])
    expect([...categoryDescendantIds(list, 4)]).toEqual([4])
    expect([...categoryDescendantIds(list, 99)]).toEqual([99])
  })
})

describe('inventory statement print HTML', () => {
  const report: InventoryStatementDto = {
    from: '2026-12-01',
    to: '2026-12-20',
    rows: [
      {
        productId: 1,
        sku: 'A-0001',
        nameEn: 'Coffee <b>',
        nameAr: 'قهوة',
        categoryId: 1,
        categoryNameEn: 'Drinks',
        categoryNameAr: 'مشروبات',
        unit: 'piece',
        baseUnit: 'piece',
        openingQty: 10,
        inQty: 5,
        outQty: 3,
        closingQty: 12,
        costUsdCents: 250,
        openingValueUsdCents: 2500,
        closingValueUsdCents: 3000,
      },
    ],
    totals: {
      openingQty: 10,
      inQty: 5,
      outQty: 3,
      closingQty: 12,
      openingValueUsdCents: 2500,
      closingValueUsdCents: 3000,
    },
  }
  const movements: InventoryStatementMovementsDto = {
    product: {
      productId: 1,
      sku: 'A-0001',
      nameEn: 'Coffee <b>',
      nameAr: 'قهوة',
      unit: 'piece',
      baseUnit: 'piece',
    },
    from: report.from,
    to: report.to,
    openingQty: 10,
    rows: [
      {
        id: 1,
        date: '2026-12-05',
        createdAt: '2026-12-05T10:00:00.000Z',
        rawType: 'sale',
        kind: 'sale',
        reason: null,
        qtyDelta: -3,
        direction: 'out',
        runningQty: 12,
        referenceType: 'sale',
        referenceId: 7,
        refNo: 'R-0007',
        description: 'Sale',
        partyName: 'Ali',
        note: null,
        actor: 'admin',
        unitCostUsdCents: 250,
        valueUsdCents: 750,
      },
    ],
    totals: { inQty: 5, outQty: 3, closingQty: 12 },
  }

  it('includes header, summary, totals, movement details and escapes text', () => {
    const html = buildInventoryStatementPrintHtml({
      report,
      movementsByProduct: new Map([[1, movements]]),
      lang: 'en',
      s: sEn,
      shopName: 'Barhomnz <Shop>',
      categoryName: 'Drinks',
      search: 'coffee',
      includeZero: true,
      generatedAt: new Date('2026-12-20T12:00:00.000Z'),
    })
    expect(html).toContain('dir="ltr"')
    expect(html).toContain('Barhomnz &lt;Shop&gt;')
    expect(html).toContain('Coffee &lt;b&gt;')
    expect(html).not.toContain('<b>')
    expect(html).toContain('Detailed inventory statement')
    expect(html).toContain('Opening balance')
    expect(html).toContain('R-0007')
    expect(html).toContain('Sale · Ali')
    expect(html).toContain('Drinks')
    expect(html).toContain('Search: coffee')
    expect(html).toContain('Includes zero items')
    // Totals and ledger closing qty are present.
    expect(html).toContain('$30.00')
    expect(html).toContain('12')
  })

  it('renders Arabic RTL when lang is ar', () => {
    const html = buildInventoryStatementPrintHtml({
      report,
      movementsByProduct: new Map(),
      lang: 'ar',
      s: sAr,
      shopName: 'متجر',
    })
    expect(html).toContain('dir="rtl"')
    expect(html).toContain('كشف المخزون التفصيلي')
    expect(html).toContain('قهوة')
    expect(html).toContain('رصيد افتتاحي')
  })
})

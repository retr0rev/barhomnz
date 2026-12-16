import { describe, expect, it } from 'vitest'
import {
  OPENING_TEMPLATE_HEADER,
  parseOpeningTable,
} from '../../src/lib/openingImport'

describe('parseOpeningTable', () => {
  it('reads an Arabic header row and maps every column', () => {
    const text = [
      'المورد\tالفئة\tالرمز\tالاسم العربي\tالاسم الإنجليزي\tالوحدة\tالكمية\tالكلفة',
      'شركة الخطيب\tمواد غذائية\t1001\tسكر\tSugar\tدستة\t120\t0.85',
    ].join('\n')

    const { rows, hasHeader } = parseOpeningTable(text)
    expect(hasHeader).toBe(true)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      supplier: 'شركة الخطيب',
      category: 'مواد غذائية',
      sku: '1001',
      nameAr: 'سكر',
      nameEn: 'Sugar',
      unit: 'dozen',
      qty: 120,
      unitCostUsdCents: 85,
      errors: [],
    })
  })

  it('maps the new pack, carton and kilogram unit aliases', () => {
    const text = [
      'المورد,الرمز,الاسم العربي,الوحدة,الكمية,الكلفة',
      'مورد,A1,سيريه,سيريه,3,10',
      'مورد,A2,أرز,كيلوغرام,2,4',
      'مورد,A3,علب,علبة,1,2',
      'مورد,A4,شاي,كرت,5,6',
      'مورد,A5,قهوة,Carton,5,6',
    ].join('\n')

    const { rows } = parseOpeningTable(text)
    expect(rows.map((row) => row.unit)).toEqual(['pack', 'kg', 'dozen', 'carton', 'carton'])
    expect(rows.every((row) => row.errors.length === 0)).toBe(true)
  })

  it('accepts an English header and ignores unknown extra columns', () => {
    const text = [
      'Supplier,Category,SKU,Name,Qty,Cost,Notes',
      'Al-Khatib,Dairy,2001,Milk,24,1.50,keep cold',
    ].join('\n')

    const { rows } = parseOpeningTable(text)
    expect(rows).toHaveLength(1)
    expect(rows[0].nameEn).toBe('Milk')
    expect(rows[0].qty).toBe(24)
    expect(rows[0].unitCostUsdCents).toBe(150)
    expect(rows[0].errors).toEqual([])
  })

  it('falls back to the canonical column order without a header', () => {
    const text = 'شركة الخطيب\tبقالة\t3001\tزيت\tOil\tpiece\t10\t2.25'
    const { rows, hasHeader } = parseOpeningTable(text)

    expect(hasHeader).toBe(false)
    expect(rows[0]).toMatchObject({
      supplier: 'شركة الخطيب',
      category: 'بقالة',
      sku: '3001',
      nameAr: 'زيت',
      nameEn: 'Oil',
      unit: 'piece',
      qty: 10,
      unitCostUsdCents: 225,
    })
  })

  it('ignores a legacy sale-price column (1.3 removed product prices)', () => {
    const text = [
      'المورد\tالفئة\tالرمز\tالاسم العربي\tالاسم الإنجليزي\tالوحدة\tالكمية\tالكلفة\tسعر البيع',
      'شركة الخطيب\tمواد غذائية\t1001\tسكر\tSugar\tكيس\t120\t0.85\t1.10',
    ].join('\n')

    const { rows } = parseOpeningTable(text)
    expect(rows[0].errors).toEqual([])
    expect(rows[0].unitCostUsdCents).toBe(85)
  })

  it('normalises Arabic-Indic digits and separators', () => {
    const text = 'المورد,الرمز,الاسم العربي,الكمية,الكلفة\nمورد,4,رز,١٢,١٬٢٥٠٫٥'
    const { rows } = parseOpeningTable(text)

    expect(rows[0].qty).toBe(12)
    expect(rows[0].unitCostUsdCents).toBe(125050)
    expect(rows[0].errors).toEqual([])
  })

  it('flags the exact problems per row', () => {
    const text = [
      'المورد,الرمز,الاسم العربي,الكمية,الكلفة',
      ',9,بلا مورد,5,1',
      'مورد,,,5,1',
      'مورد,7,بلا كمية,x,1',
      'مورد,8,بلا كلفة,5,',
    ].join('\n')

    const { rows } = parseOpeningTable(text)
    expect(rows[0].errors).toEqual(['supplier'])
    expect(rows[1].errors).toEqual(['name'])
    expect(rows[2].errors).toEqual(['qty'])
    expect(rows[3].errors).toEqual(['cost'])
  })

  it('keeps a quoted cell that contains the delimiter', () => {
    const text = 'Supplier,Category,SKU,Name,Qty,Cost\n"Shop, Inc",Food,501,"Rice, basmati",3,1.2'
    const { rows } = parseOpeningTable(text)

    expect(rows[0].supplier).toBe('Shop, Inc')
    expect(rows[0].nameEn).toBe('Rice, basmati')
    expect(rows[0].errors).toEqual([])
  })

  it('uses the shipped template header', () => {
    const { hasHeader, columns } = parseOpeningTable(OPENING_TEMPLATE_HEADER)
    expect(hasHeader).toBe(true)
    expect(columns).toEqual([
      'supplier',
      'category',
      'sku',
      'nameAr',
      'nameEn',
      'unit',
      'qty',
      'cost',
    ])
  })

  it('returns nothing for blank input', () => {
    expect(parseOpeningTable('   \n\n ').rows).toEqual([])
  })
})

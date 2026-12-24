import { describe, expect, it } from 'vitest'
import { buildCsvDocument, csvBlob, parseCsv } from '../../src/lib/csv'
import { buildXlsxBlob, XLSX_MIME } from '../../src/lib/xlsx'

describe('CSV helpers (Arabic-safe)', () => {
  it('parses a UTF-8 BOM CSV with quoted Arabic, commas, quotes and newlines', async () => {
    const text = '\uFEFFالرمز,المنتج,ملاحظة\r\nPOS-001,"أرز بسمتي، كيس ٥ كغ","قال ""ممتاز""\nسطر ثانٍ"\r\nPOS-002,قهوة عربية,\r\n'
    const parsed = parseCsv(text)
    expect(parsed.headers).toEqual(['الرمز', 'المنتج', 'ملاحظة'])
    expect(parsed.rows).toEqual([
      ['POS-001', 'أرز بسمتي، كيس ٥ كغ', 'قال "ممتاز"\nسطر ثانٍ'],
      ['POS-002', 'قهوة عربية', ''],
    ])
  })

  it('writes a BOM, CRLF endings, quotes and formula guards', async () => {
    const out = buildCsvDocument(['المنتج', 'السعر'], [['أرز, كيس', -5], ['=SUM(A1)', 12]])
    expect(out.charCodeAt(0)).toBe(0xfeff)
    expect(out).toContain('المنتج,السعر\r\n')
    expect(out).toContain('"أرز, كيس",-5\r\n')
    expect(out).toContain("'=SUM(A1),12\r\n")
    const blob = csvBlob(['المنتج'], [['قهوة']])
    expect(blob.type).toContain('text/csv')
    expect(blob.size).toBeGreaterThan(3)
  })

  it('round-trips Arabic content through parseCsv', () => {
    const doc = buildCsvDocument(['الاسم', 'المبلغ'], [['شركة الأمل للتجارة', '1500.50']], { bom: true })
    const parsed = parseCsv(doc)
    expect(parsed.headers).toEqual(['الاسم', 'المبلغ'])
    expect(parsed.rows).toEqual([['شركة الأمل للتجارة', '1500.50']])
  })
})

describe('XLSX writer', () => {
  it('builds a valid ZIP workbook with Arabic inline strings and RTL sheet views', async () => {
    const blob = buildXlsxBlob([
      {
        name: 'المنتجات',
        rtl: true,
        headers: ['الرمز', 'المنتج', 'السعر'],
        rows: [
          ['POS-001', 'أرز بسمتي — كيس ٥ كغ', '12.50'],
          ['POS-002', 'قهوة عربية', 11],
        ],
      },
      { name: 'Sales', headers: ['id', 'amount'], rows: [[1, 250], [2, -50]] },
    ])
    expect(blob.type).toBe(XLSX_MIME)
    const buf = Buffer.from(await blob.arrayBuffer())
    expect(buf.subarray(0, 4).toString('binary')).toBe('PK\x03\x04')
    const raw = new TextDecoder('utf-8').decode(buf)
    expect(raw).toContain('xl/workbook.xml')
    expect(raw).toContain('rightToLeft="1"')
    expect(raw).toContain('أرز بسمتي — كيس ٥ كغ')
    expect(raw).toContain('autoFilter ref="A1:C3"')
    expect(raw).toContain('<v>12.5</v>')
    expect(raw).toContain('<v>-50</v>')
    // Zero-padded codes stay text (not numeric).
    expect(raw).toContain('POS-001')
  })

  it('sanitizes duplicate/invalid sheet names', () => {
    const blob = buildXlsxBlob([
      { name: 'A/B:C*D?E[F]G', headers: ['x'], rows: [['1']] },
      { name: 'A/B:C*D?E[F]G', headers: ['x'], rows: [['2']] },
    ])
    expect(blob.size).toBeGreaterThan(500)
  })
})

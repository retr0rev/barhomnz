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

describe('Bilingual export formatter (AR & EN)', () => {
  it('translates raw sales headers, formats USD/SYP minor units, dates, and enums in Arabic PDF', async () => {
    const { formatExportTable } = await import('../../src/lib/exportFormat')
    const formatted = formatExportTable(
      {
        headers: [
          'id',
          'receiptNo',
          'businessDate',
          'createdAt',
          'status',
          'refundState',
          'customerName',
          'cashier',
          'paymentMethods',
          'currency',
          'netUsd',
          'totalDueMinor',
          'paid',
          'tendered',
          'change',
        ],
        rows: [
          [
            '15',
            'BH-20261229-15',
            '2026-12-29',
            '2026-12-29T01:20:12Z',
            'completed',
            'completed',
            '212',
            'Ahmad',
            'credit',
            'USD',
            '16.50',
            '1650',
            '1650',
            '1650',
            '0',
          ],
          [
            '10',
            'BH-20261220-10',
            '2026-12-20',
            '2026-12-20T02:03:00Z',
            'refunded',
            'refunded',
            '',
            'Ahmad',
            'cash,wallet',
            'SYP',
            '9.69',
            '1425',
            '1425',
            '1425',
            '0',
          ],
        ],
      },
      { lang: 'ar', mode: 'pdf' },
    )

    // No raw camelCase headers remain; redundant `paid`, `createdAt`, `refundState`, `id` condensed.
    expect(formatted.headers).toEqual([
      'رقم الإيصال',
      'التاريخ',
      'الحالة',
      'العميل',
      'المستخدم',
      'طريقة الدفع',
      'العملة',
      'الصافي ($)',
      'المطلوب',
      'المستلم',
      'الباقي',
    ])
    // USD minor 1650 -> 16.50; SYP minor 1425 -> 1,425; localized enums & timestamps
    expect(formatted.rows[0]).toEqual([
      'BH-20261229-15',
      '2026-12-29 01:20',
      'مكتمل',
      '212',
      'Ahmad',
      'آجل',
      'USD',
      '16.50',
      '16.50',
      '16.50',
      '0.00',
    ])
    expect(formatted.rows[1]).toEqual([
      'BH-20261220-10',
      '2026-12-20 02:03',
      'مسترد',
      '',
      'Ahmad',
      'نقداً، محفظة',
      'SYP',
      '9.69',
      '1,425',
      '1,425',
      '0',
    ])
  })

  it('keeps all columns for Excel with clean English headers and numeric values', async () => {
    const { formatExportTable } = await import('../../src/lib/exportFormat')
    const formatted = formatExportTable(
      {
        headers: ['id', 'sku', 'nameEn', 'nameAr', 'unit', 'costUsd', 'salePriceUsd', 'active'],
        rows: [['3', 'pepsi', 'Pepsi', 'بيبسي', 'piece', '1.00', '1.50', '1']],
      },
      { lang: 'en', mode: 'xlsx' },
    )
    expect(formatted.headers).toEqual([
      '#',
      'SKU',
      'English Name',
      'Arabic Name',
      'Unit',
      'Cost ($)',
      'Price ($)',
      'Active',
    ])
    expect(formatted.rows[0]).toEqual(['3', 'pepsi', 'Pepsi', 'بيبسي', 'Piece', '1.00', '1.50', 'Yes'])
  })

  it('renders a landscape Arabic PDF for wide multi-section tables', async () => {
    const { generateReportPdf } = await import('../../src/lib/reportPdf')
    const blob = await generateReportPdf({
      title: 'تصدير كل البيانات',
      subtitle: 'نسخة كاملة من بيانات المتجر',
      rtl: true,
      tables: [
        {
          heading: 'المبيعات',
          header: ['رقم الإيصال', 'التاريخ', 'الحالة', 'المستخدم', 'طريقة الدفع', 'العملة', 'الصافي ($)', 'المطلوب'],
          rows: [
            ['BH-20261229-15', '2026-12-29 01:20', 'مكتمل', 'Ahmad', 'نقداً', 'USD', '16.50', '16.50'],
          ],
        },
        {
          heading: 'المرتجعات',
          header: ['رقم الإيصال', 'التاريخ', 'الصافي ($)'],
          rows: [],
        },
      ],
    })
    expect(blob.type).toBe('application/pdf')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const header = new TextDecoder('latin1').decode(bytes.subarray(0, 8))
    expect(header.startsWith('%PDF-')).toBe(true)
    expect(bytes.length).toBeGreaterThan(2000)
  })
})

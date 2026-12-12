// Temporary: write the Arabic thermal receipt HTML for a visual check.
import { build } from 'esbuild'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile } from 'node:fs/promises'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolvePath(HERE, '..')
const ENTRY = resolvePath(ROOT, 'server', 'dist', 'receipt-html-bundle.mjs')

await build({
  stdin: {
    contents: `export { receiptHtml } from './src/lib/receipt.ts';`,
    resolveDir: ROOT,
    loader: 'ts',
  },
  outfile: ENTRY,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  resolveExtensions: ['.ts', '.tsx', '.mjs', '.js', '.json'],
  external: ['node:*'],
  logLevel: 'error',
})

const { receiptHtml } = await import(`file://${ENTRY.replace(/\\/g, '/')}`)

const fixture = {
  shopNameEn: 'Barhomnz',
  shopNameAr: 'برهومنز',
  shopPhone: '+963 912 000 000',
  shopAddress: 'إدلب، عبارة البلور',
  receiptNo: 'BH-20261213-7',
  businessDate: '2026-12-13',
  businessTime: '19:42',
  timeZone: 'Asia/Damascus',
  createdAt: '2026-12-13T16:42:00.000Z',
  currency: 'TL',
  paymentMethod: 'cash',
  items: [
    { nameAr: 'منشفة قطنية كبيرة', nameEn: 'Large Cotton Towel', sku: 'A-0001', qty: 2, lineTotalMinor: 30000 },
    { nameAr: 'طقم شاي زجاجي', nameEn: 'Glass Tea Set', sku: 'A-0002', qty: 1, lineTotalMinor: 45500 },
  ],
  subtotalUsdCents: 1961,
  convertedSubtotalMinor: 75500,
  discountPaymentMinor: 5500,
  totalDueMinor: 70000,
  rateUnitsPerUsd: '38.50',
  tenderedMinor: 100000,
  changeMinor: 30000,
  shamcashReceiptNo: null,
}

await writeFile(resolvePath(ROOT, 'tmp-receipt.html'), receiptHtml(fixture, { lang: 'ar' }), 'utf8')
console.log('wrote tmp-receipt.html')

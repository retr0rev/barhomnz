// Temporary: render the Arabic daily report to a PDF for inspection.
import { build } from 'esbuild'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile } from 'node:fs/promises'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolvePath(HERE, '..')
const ENTRY = resolvePath(ROOT, 'server', 'dist', 'report-sample-bundle.mjs')
const OUT = process.argv[2] ?? resolvePath(ROOT, 'report-sample.pdf')

await build({
  stdin: {
    contents: `
      export { generateDailyPdf } from './src/lib/reportPdf.ts';
      export { ar } from './src/i18n/ar.ts';
    `,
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

const { generateDailyPdf, ar } = await import(`file://${ENTRY.replace(/\\/g, '/')}`)

const report = {
  date: '2026-12-13',
  receiptCount: 3,
  buckets: [
    {
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      grossDueMinor: 4000,
      discountPaymentMinor: 0,
      refundsDueMinor: 0,
      netDueMinor: 4000,
      grossUsdCents: 4000,
      discountUsdCents: 0,
      refundsUsdCents: 0,
      netUsdCents: 4000,
      count: 2,
    },
    {
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      grossDueMinor: 211750,
      discountPaymentMinor: 19250,
      refundsDueMinor: 0,
      netDueMinor: 211750,
      grossUsdCents: 6000,
      discountUsdCents: 500,
      refundsUsdCents: 0,
      netUsdCents: 5500,
      count: 1,
    },
  ],
  totalsUsd: {
    grossUsdCents: 9500,
    discountUsdCents: 500,
    refundsUsdCents: 0,
    netUsdCents: 9500,
    receiptCount: 3,
  },
}

const s = ar.reports
const blob = await generateDailyPdf(report, '2026-12-13', {
  title: s.tabDaily,
  dateLabel: s.date,
  totalsHeading: s.pdfTotals,
  receiptsLabel: s.receipts,
  grossLabel: s.gross,
  discountLabel: s.discount,
  refundsLabel: s.refunds,
  netLabel: s.net,
  bucketsHeading: s.pdfBuckets,
  bucketHeader: [s.method, s.currency, s.gross, s.discount, s.refunds, s.net, s.netUsd, s.count],
  methodCash: 'نقداً',
  methodShamcash: 'شام كاش',
}, { rtl: true })
await writeFile(OUT, Buffer.from(await blob.arrayBuffer()))
console.log('wrote', OUT)

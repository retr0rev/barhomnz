/**
 * Render a sample receipt PDF to disk for visual inspection.
 *
 * Bundles `src/lib/pdf.ts` with esbuild (it imports TypeScript and the
 * Arabic shaping libs), then calls `generateReceiptPdf` with a realistic
 * Arabic+English fixture — the same path the Download PDF button uses.
 *
 *   node scripts/sample-pdf.mjs [outfile.pdf]
 */
import { build } from 'esbuild';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');
const ENTRY = resolvePath(ROOT, 'server', 'dist', 'pdf-sample-bundle.mjs');
const OUT = process.argv[2] ?? resolvePath(ROOT, 'receipt-sample.pdf');

await build({
  stdin: {
    contents: `export { generateReceiptPdf } from './src/lib/pdf.ts';`,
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
});

const mod = await import(`file://${ENTRY.replace(/\\/g, '/')}`);

const fixture = {
  shopNameEn: 'Barhomnz',
  shopNameAr: 'برهومنز',
  shopPhone: '+963 912 000 000',
  shopAddress: 'إدلب، عبارة البلور',
  receiptNo: 'BH-20261210-4',
  businessDate: '2026-12-10',
  businessTime: '05:35',
  timeZone: 'Asia/Damascus',
  createdAt: '2026-12-10T05:35:00.000Z',
  currency: 'TL',
  paymentMethod: 'cash',
  items: [
    {
      nameEn: 'Cotton Towel',
      nameAr: 'منشفة قطنية',
      sku: 'AB-12',
      qty: 2,
      lineTotalMinor: 30000,
    },
    {
      nameEn: 'Assorted Household Tools',
      nameAr: 'أدوات منزلية متنوعة',
      sku: 'TL-90',
      qty: 1,
      lineTotalMinor: 45500,
    },
    {
      nameEn: 'Glass Tea Set',
      nameAr: 'طقم شاي زجاجي',
      sku: 'GL-07',
      qty: 3,
      lineTotalMinor: 60000,
    },
  ],
  subtotalUsdCents: 3523,
  convertedSubtotalMinor: 135500,
  discountPaymentMinor: 5500,
  totalDueMinor: 130000,
  rateUnitsPerUsd: '38.50',
  tenderedMinor: 150000,
  changeMinor: 20000,
  shamcashReceiptNo: null,
};

const lang = process.argv.includes('--en') ? 'en' : 'ar';
const blob = await mod.generateReceiptPdf(fixture, { lang });
const bytes = new Uint8Array(await blob.arrayBuffer());
await writeFile(OUT, bytes);
console.log(`wrote ${OUT} (${(bytes.length / 1024).toFixed(1)} KB)`);

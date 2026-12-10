/**
 * Render a receipt PDF from a real `GET /api/sales/:id` payload.
 *
 * This exercises the exact production path the Download PDF button uses:
 * receiptFromSale() builds the receipt DTO from the sale, then
 * generateReceiptPdf() draws it.
 *
 *   node scripts/sample-from-sale.mjs <sale.json> [out.pdf]
 */
import { build } from 'esbuild';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFile, readFile } from 'node:fs/promises';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');
const ENTRY = resolvePath(ROOT, 'server', 'dist', 'sale-pdf-bundle.mjs');

const input = process.argv[2];
const out = process.argv[3] ?? resolvePath(ROOT, 'receipt-from-sale.pdf');
if (!input) {
  console.error('usage: node scripts/sample-from-sale.mjs <sale.json> [out.pdf]');
  process.exit(1);
}

await build({
  stdin: {
    contents: `
      export { generateReceiptPdf } from './src/lib/pdf.ts';
      export { saleToReceiptDto } from './src/lib/receiptFromSale.ts';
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
});

const mod = await import(`file://${ENTRY.replace(/\\/g, '/')}`);
const sale = JSON.parse(await readFile(input, 'utf8'));

const dto = mod.saleToReceiptDto(sale);
const blob = await mod.generateReceiptPdf(dto, { lang: 'en' });
const bytes = new Uint8Array(await blob.arrayBuffer());
await writeFile(out, bytes);
console.log(`wrote ${out} (${(bytes.length / 1024).toFixed(1)} KB)`);
console.log(`receipt: ${dto.receiptNo}  address: ${dto.shopAddress ?? '(none)'}`);

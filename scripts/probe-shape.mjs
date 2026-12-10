/**
 * Probe: does the shaping path behave the same once bundled (platform=node,
 * format=esm) the way pdf.ts is bundled for the app?
 */
import { build } from 'esbuild';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');
const ENTRY = resolvePath(ROOT, 'server', 'dist', 'probe-shape.mjs');

await build({
  stdin: {
    contents: `
      export async function probe(text) {
        const reshaperImport = await import('arabic-reshaper');
        const bidiImport = await import('bidi-js');
        const reshaper = (reshaperImport.default ?? reshaperImport);
        const bidi = (bidiImport.default)();
        const reshaped = reshaper.convertArabic(text);
        const levels = bidi.getEmbeddingLevels(reshaped);
        return {
          reshaped,
          reordered: bidi.getReorderedString(reshaped, levels),
          bidiType: typeof bidiImport.default,
          bidiHasMethod: typeof bidi.getEmbeddingLevels,
          reshaperKeys: Object.keys(reshaperImport),
        };
      }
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
const result = await mod.probe('برهومنز');
console.log(JSON.stringify(result, null, 2));
console.log('\nreordered is reversed?', Array.from(result.reordered).reverse().join('') === Array.from(result.reshaped).join(''));

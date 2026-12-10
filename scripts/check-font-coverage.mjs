/**
 * Check whether a TTF actually contains the Arabic presentation forms
 * (U+FE70–U+FEFF) that `arabic-reshaper` produces.
 *
 * jsPDF draws glyphs by code point and runs no OpenType shaping, so if
 * the font's cmap has no entry for the shaped code points the text cannot
 * render even though the string is in the right order.
 *
 * Minimal TrueType cmap reader (formats 4 and 12), no dependencies.
 */
import { readFile } from 'node:fs/promises';

const file = process.argv[2] ?? 'public/fonts/NotoSansArabic-Regular.ttf';
const buf = await readFile(file);

const numTables = buf.readUInt16BE(4);
let cmapOffset = null;
for (let i = 0; i < numTables; i += 1) {
  const rec = 12 + i * 16;
  const tag = buf.toString('ascii', rec, rec + 4);
  if (tag === 'cmap') cmapOffset = buf.readUInt32BE(rec + 8);
}
if (cmapOffset === null) {
  console.error('no cmap table');
  process.exit(1);
}

const numSub = buf.readUInt16BE(cmapOffset + 2);
const subtables = [];
for (let i = 0; i < numSub; i += 1) {
  const off = cmapOffset + 4 + i * 8;
  subtables.push({
    platform: buf.readUInt16BE(off),
    encoding: buf.readUInt16BE(off + 2),
    offset: cmapOffset + buf.readUInt32BE(off + 4),
  });
}

function covered(cmap) {
  const set = new Set();
  const format = buf.readUInt16BE(cmap);

  if (format === 4) {
    const segX2 = buf.readUInt16BE(cmap + 6);
    const endBase = cmap + 14;
    const startBase = endBase + segX2 + 2;
    for (let s = 0; s < segX2; s += 2) {
      const end = buf.readUInt16BE(endBase + s);
      const start = buf.readUInt16BE(startBase + s);
      for (let c = start; c <= end && c !== 0xffff; c += 1) set.add(c);
    }
  } else if (format === 12) {
    const nGroups = buf.readUInt32BE(cmap + 12);
    for (let g = 0; g < nGroups; g += 1) {
      const off = cmap + 16 + g * 12;
      const start = buf.readUInt32BE(off);
      const end = buf.readUInt32BE(off + 4);
      for (let c = start; c <= end; c += 1) set.add(c);
    }
  }
  return set;
}

// Prefer a full Unicode subtable.
const best = subtables.find((t) => t.platform === 3 && (t.encoding === 10 || t.encoding === 1));
const set = covered(best ? best.offset : subtables[0].offset);

const probes = {
  'base beh U+0628': 0x0628,
  'base lam U+0644': 0x0644,
  'base meem U+0645': 0x0645,
  'pres beh final U+FEB0': 0xfeb0,
  'pres lam final U+FEDE': 0xfede,
  'pres meem final U+FEE2': 0xfee2,
  'pres alef-hamza iso U+FE87': 0xfe87,
};

console.log(`font: ${file}`);
console.log(`glyphs mapped: ${set.size}`);
for (const [label, cp] of Object.entries(probes)) {
  console.log(`  ${label.padEnd(28)} ${set.has(cp) ? 'YES' : 'NO'}`);
}

let present = 0;
for (let c = 0xfe70; c <= 0xfeff; c += 1) if (set.has(c)) present += 1;
console.log(`presentation forms U+FE70–FEFF covered: ${present}/144`);

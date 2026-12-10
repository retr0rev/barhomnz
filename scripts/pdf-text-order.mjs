/**
 * Decode the text actually drawn in a PDF, in left-to-right visual order.
 *
 * jsPDF embeds a subset font with a ToUnicode CMap. Reading the content
 * stream back through that map gives the exact glyph sequence painted on
 * the page — the only trustworthy way to prove Arabic is not reversed.
 *
 *   node scripts/pdf-text-order.mjs receipt-sample.pdf
 */
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const file = process.argv[2] ?? 'receipt-sample.pdf';
const raw = readFileSync(file);
const latin = raw.toString('latin1');

// ---- 1. Split into indirect objects ---------------------------------------
const objects = new Map();
const objRe = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
let m;
while ((m = objRe.exec(latin)) !== null) {
  objects.set(Number(m[1]), {
  body: m[2],
  start: m.index + m[0].indexOf('obj') + 3,
});
}

function streamOf(obj) {
  const body = obj.body;
  const s = body.indexOf('stream');
  if (s === -1) return null;
  let dataStart = s + 'stream'.length;
  if (body[dataStart] === '\r') dataStart += 1;
  if (body[dataStart] === '\n') dataStart += 1;
  const e = body.indexOf('endstream', dataStart);
  let bytes = raw.subarray(obj.start + dataStart, obj.start + (e === -1 ? body.length : e));
  if (/FlateDecode/.test(body.slice(0, s))) {
    try {
      bytes = inflateSync(bytes);
    } catch {
      return null;
    }
  }
  return bytes.toString('latin1');
}

// ---- 2. Build GID -> Unicode maps from every ToUnicode CMap ---------------
const maps = [];
for (const [, obj] of objects) {
  const text = streamOf(obj);
  if (!text || !/beginbfchar|beginbfrange/.test(text)) continue;
  const map = new Map();
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(parseInt(pair[1], 16), String.fromCharCode(parseInt(pair[2], 16)));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const tri of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = parseInt(tri[1], 16);
      const hi = parseInt(tri[2], 16);
      const dst = parseInt(tri[3], 16);
      for (let g = lo; g <= hi; g += 1) map.set(g, String.fromCharCode(dst + (g - lo)));
    }
  }
  if (map.size > 0) maps.push(map);
}

// ---- 3. Walk the content streams, decoding text runs ----------------------
const runs = [];
for (const [, obj] of objects) {
  const text = streamOf(obj);
  if (!text || !/\bTj\b|\bTJ\b/.test(text)) continue;

  for (const op of text.matchAll(/\[((?:[^\[\]\\]|\\.)*)\]\s*TJ|(<[0-9A-Fa-f\s]+>|\((?:\\.|[^)\\])*\))\s*Tj/g)) {
    let hexPayload = '';
    if (op[2] !== undefined) {
      hexPayload = op[2].startsWith('<') ? op[2].slice(1, -1) : '';
    } else {
      for (const piece of (op[1] ?? '').matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
        hexPayload += piece[1];
      }
    }
    hexPayload = hexPayload.replace(/\s+/g, '');
    if (hexPayload.length < 4) continue;

    const gids = [];
    for (let i = 0; i + 4 <= hexPayload.length; i += 4) {
      gids.push(parseInt(hexPayload.slice(i, i + 4), 16));
    }

    let decoded = null;
    let used = -1;
    for (let index = 0; index < maps.length; index += 1) {
      const map = maps[index];
      const hit = gids.filter((g) => map.has(g)).length;
      if (hit > gids.length * 0.8) {
        decoded = gids.map((g) => map.get(g) ?? '?').join('');
        used = index;
        break;
      }
    }
    if (decoded !== null) runs.push({ text: decoded, mapIndex: used });
  }
}

// ---- 4. Report ------------------------------------------------------------
console.log(`text runs found: ${runs.length}\n`);
let arabicRuns = 0;
for (const run of runs) {
  const hasArabic = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(run.text);
  if (!hasArabic) continue;
  arabicRuns += 1;
  const codepoints = Array.from(run.text)
    .map((ch) => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'))
    .join(' ');
  console.log(`run ${arabicRuns}:`);
  console.log(`  visual L->R : ${Array.from(run.text).join(' ')}`);
  console.log(`  as unicode  : ${Array.from(run.text).join('')}`);
  console.log(`  codepoints  : ${codepoints}`);
  console.log(`  reversed    : ${Array.from(run.text).reverse().join('')}`);
}
console.log(`\narabic runs: ${arabicRuns}`);

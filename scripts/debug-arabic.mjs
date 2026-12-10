/**
 * Diagnostic: what does the Arabic pipeline actually produce?
 * Prints logical vs shaped text as code points so direction bugs are visible.
 */
const reshaperMod = await import('arabic-reshaper');
const bidiMod = await import('bidi-js');

const reshaper = reshaperMod.default ?? reshaperMod;
const bidi = bidiMod.default();

const samples = ['برهومنز', 'منشفة قطنية', 'شكراً لزيارتكم', 'إيصال رقم'];

const hex = (s) =>
  Array.from(s)
    .map((ch) => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'))
    .join(' ');

for (const text of samples) {
  const reshaped = reshaper.convertArabic(text);
  const levels = bidi.getEmbeddingLevels(reshaped);
  const reordered = bidi.getReorderedString(reshaped, levels);

  console.log('---', text);
  console.log('  logical  :', Array.from(text).join(''));
  console.log('  reshaped :', Array.from(reshaped).join(''));
  console.log('  reordered:', Array.from(reordered).join(''));
  console.log('  reversed?', Array.from(reordered).reverse().join('') === Array.from(reshaped).join(''));
  console.log('  levels   :', JSON.stringify(levels.levels));
  console.log('  hex reord:', hex(reordered));
}

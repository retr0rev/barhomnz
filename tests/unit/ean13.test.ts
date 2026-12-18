import { describe, expect, it } from 'vitest';
import {
  EAN13_PREFIX,
  buildEan13,
  ean13CheckDigit,
  generateEan13Candidate,
  isValidEan13,
} from '../../server/api/_lib/ean13';

describe('EAN-13 helpers', () => {
  it('computes known check digits', () => {
    expect(ean13CheckDigit('400638133393')).toBe(1);
    expect(buildEan13('400638133393')).toBe('4006381333931');
    expect(ean13CheckDigit('978030640615')).toBe(7);
    expect(buildEan13('978030640615')).toBe('9780306406157');
    expect(ean13CheckDigit('000000000000')).toBe(0);
  });

  it('rejects malformed prefixes', () => {
    expect(() => ean13CheckDigit('12345')).toThrow();
    expect(() => ean13CheckDigit('12345678901a')).toThrow();
  });

  it('validates complete EAN-13 codes', () => {
    expect(isValidEan13('4006381333931')).toBe(true);
    expect(isValidEan13('9780306406157')).toBe(true);
    expect(isValidEan13('4006381333932')).toBe(false);
    expect(isValidEan13('400638133393')).toBe(false);
    expect(isValidEan13('40063813339310')).toBe(false);
  });

  it('generates valid 200-prefixed candidates', () => {
    const candidate = generateEan13Candidate(() => 0.5);
    expect(candidate).toHaveLength(13);
    expect(candidate.startsWith(EAN13_PREFIX)).toBe(true);
    expect(candidate.startsWith('200555555555')).toBe(true);
    expect(isValidEan13(candidate)).toBe(true);

    for (const seed of [0, 0.1, 0.25, 0.37, 0.73, 0.999999]) {
      const value = generateEan13Candidate(() => seed);
      expect(value).toHaveLength(13);
      expect(value.startsWith('200')).toBe(true);
      expect(isValidEan13(value)).toBe(true);
    }
  });

  it('clamps out-of-range random values to digits', () => {
    const candidate = generateEan13Candidate(() => 1);
    expect(candidate).toBe(buildEan13('200999999999'));
    expect(isValidEan13(candidate)).toBe(true);
  });
});

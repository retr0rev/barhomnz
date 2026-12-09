import { describe, expect, it } from 'vitest';
import {
  allocateByLargestRemainder,
  convertUsdCentsToPaymentMinor,
  netUsdCentsFromPaymentMinor,
} from '../../shared/money';
import type { FxRate } from '../../shared/types';

const tlRate = (unitsPerUsd: string): FxRate => ({
  id: 1,
  currency: 'TL',
  effectiveDate: '2026-12-09',
  unitsPerUsd,
});

const sypRate = (unitsPerUsd: string): FxRate => ({
  id: 2,
  currency: 'SYP',
  effectiveDate: '2026-12-09',
  unitsPerUsd,
});

describe('convertUsdCentsToPaymentMinor', () => {
  it('converts the TL vector: $60.00 at 38.50 → 231000 minor (1,231.00 TL)', () => {
    expect(convertUsdCentsToPaymentMinor(6000, tlRate('38.50'), 'TL')).toBe(231000);
  });

  it('converts the SYP vector: $10.00 at 14500 → 145000 (145,000 SYP)', () => {
    expect(convertUsdCentsToPaymentMinor(1000, sypRate('14500'), 'SYP')).toBe(145000);
  });

  it('is the identity for USD with a null rate', () => {
    expect(convertUsdCentsToPaymentMinor(12345, null, 'USD')).toBe(12345);
  });

  it('rounds half-up on an exact .5 (rate "2.5", 1c → 2.5 minor → 3)', () => {
    expect(convertUsdCentsToPaymentMinor(1, tlRate('2.5'), 'TL')).toBe(3);
  });

  it('rounds half-up for SYP whole pounds (1c at rate "50" → 0.5 → 1)', () => {
    expect(convertUsdCentsToPaymentMinor(1, sypRate('50'), 'SYP')).toBe(1);
  });

  it('throws for a non-USD currency without a rate (never silently reuse)', () => {
    expect(() => convertUsdCentsToPaymentMinor(100, null, 'TL')).toThrow(/Missing FX rate/);
    expect(() => convertUsdCentsToPaymentMinor(100, null, 'SYP')).toThrow(/Missing FX rate/);
  });

  it('throws when a USD conversion is given a rate', () => {
    expect(() => convertUsdCentsToPaymentMinor(100, tlRate('38.50'), 'USD')).toThrow(
      /null rate/,
    );
  });

  it('throws on a rate for the wrong currency', () => {
    expect(() => convertUsdCentsToPaymentMinor(100, sypRate('14500'), 'TL')).toThrow(
      /does not match/,
    );
  });

  it('throws on non-integer cent input', () => {
    expect(() => convertUsdCentsToPaymentMinor(10.5, tlRate('38.50'), 'TL')).toThrow(
      /safe integer/,
    );
  });
});

describe('netUsdCentsFromPaymentMinor', () => {
  it('converts the TL vector back: 211750 minor at 38.50 → 5500c ($55.00)', () => {
    expect(netUsdCentsFromPaymentMinor(211750, tlRate('38.50'), 'TL')).toBe(5500);
  });

  it('converts the SYP vector back: 137750 at 14500 → 950c', () => {
    expect(netUsdCentsFromPaymentMinor(137750, sypRate('14500'), 'SYP')).toBe(950);
  });

  it('is the identity for USD with a null rate', () => {
    expect(netUsdCentsFromPaymentMinor(5500, null, 'USD')).toBe(5500);
  });

  it('round-trips the TL vector subtotal exactly', () => {
    const minor = convertUsdCentsToPaymentMinor(6000, tlRate('38.50'), 'TL');
    expect(netUsdCentsFromPaymentMinor(minor, tlRate('38.50'), 'TL')).toBe(6000);
  });

  it('rounds half-up on an exact .5 cent (2 minor at rate "4" → 0.5c → 1c)', () => {
    expect(netUsdCentsFromPaymentMinor(2, tlRate('4'), 'TL')).toBe(1);
  });

  it('throws for TL without a rate', () => {
    expect(() => netUsdCentsFromPaymentMinor(100, null, 'TL')).toThrow(/Missing FX rate/);
  });
});

describe('allocateByLargestRemainder', () => {
  it('allocates [1000,1000,1000] total 100 → [34,33,33] (index tie-break)', () => {
    expect(allocateByLargestRemainder([1000, 1000, 1000], 100)).toEqual([34, 33, 33]);
  });

  it('always sums exactly to the total', () => {
    const cases: Array<[number[], number]> = [
      [[1000, 1000, 1000], 100],
      [[1, 1, 1], 2],
      [[999, 1, 500, 250], 777],
      [[333, 333, 334], 1000],
      [[5], 42],
      [[10, 20, 30], 0],
    ];
    for (const [lines, total] of cases) {
      const allocated = allocateByLargestRemainder(lines, total);
      expect(allocated.reduce((sum, value) => sum + value, 0)).toBe(total);
      expect(allocated).toHaveLength(lines.length);
    }
  });

  it('breaks equal-remainder ties by lowest index', () => {
    expect(allocateByLargestRemainder([1, 1, 1], 2)).toEqual([1, 1, 0]);
    expect(allocateByLargestRemainder([1, 1, 1], 1)).toEqual([1, 0, 0]);
  });

  it('allocates nothing for a zero total, even with zero weights', () => {
    expect(allocateByLargestRemainder([500, 500], 0)).toEqual([0, 0]);
    expect(allocateByLargestRemainder([0, 0], 0)).toEqual([0, 0]);
    expect(allocateByLargestRemainder([], 0)).toEqual([]);
  });

  it('throws when allocating a nonzero total over zero weights or no lines', () => {
    expect(() => allocateByLargestRemainder([0, 0], 5)).toThrow(/zero/);
    expect(() => allocateByLargestRemainder([], 5)).toThrow(/zero lines/);
  });

  it('throws on negative or non-integer inputs', () => {
    expect(() => allocateByLargestRemainder([-1, 2], 10)).toThrow(/non-negative/);
    expect(() => allocateByLargestRemainder([1.5, 2], 10)).toThrow(/safe integer/);
    expect(() => allocateByLargestRemainder([1, 2], -10)).toThrow(/non-negative/);
  });
});

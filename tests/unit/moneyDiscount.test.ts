import { describe, expect, it } from 'vitest';
import { allocateDiscountByLine } from '../../shared/money';

describe('allocateDiscountByLine', () => {
  it('returns zeros for a zero discount (and an empty list for zero lines)', () => {
    expect(allocateDiscountByLine([100, 200, 300], 0)).toEqual([0, 0, 0]);
    expect(allocateDiscountByLine([0, 0], 0)).toEqual([0, 0]);
    expect(allocateDiscountByLine([], 0)).toEqual([]);
  });

  it('allocates to a single line, clamping above its gross', () => {
    expect(allocateDiscountByLine([500], 120)).toEqual([120]);
    expect(allocateDiscountByLine([500], 500)).toEqual([500]);
    expect(allocateDiscountByLine([500], 900)).toEqual([500]);
    expect(allocateDiscountByLine([0], 10)).toEqual([0]);
  });

  it('rounds half-up per non-last line and gives the remainder to the last line', () => {
    expect(allocateDiscountByLine([100, 100, 100], 100)).toEqual([33, 33, 34]);
    // 2 × 3 / 4 = 1.5 rounds half-up to 2; the last line absorbs the rest.
    expect(allocateDiscountByLine([3, 1], 2)).toEqual([2, 0]);
    expect(allocateDiscountByLine([1, 1], 1)).toEqual([1, 0]);
  });

  it('applies percent-style rounding across uneven lines', () => {
    // 10% of 1000 across 333/333/334: 33.3 → 33, 33.3 → 33, last 34.
    expect(allocateDiscountByLine([333, 333, 334], 100)).toEqual([33, 33, 34]);
    // 10% of 500 across 199/199/102: 19.9 → 20 each, last 10.
    expect(allocateDiscountByLine([199, 199, 102], 50)).toEqual([20, 20, 10]);
    // 10% of 4000 is exact.
    expect(allocateDiscountByLine([1250, 750, 2000], 400)).toEqual([125, 75, 200]);
  });

  it('clamps a discount larger than the invoice gross', () => {
    expect(allocateDiscountByLine([100, 200], 500)).toEqual([100, 200]);
    expect(allocateDiscountByLine([10, 20, 30], 1000)).toEqual([10, 20, 30]);
    expect(allocateDiscountByLine([0, 0], 5)).toEqual([0, 0]);
  });

  it('caps shares so rounding never produces a negative last line', () => {
    // Each non-last exact share is 0.5 (rounds up to 1): the running
    // remaining discount caps the rest instead of over-allocating.
    expect(allocateDiscountByLine([1, 1, 1, 1], 2)).toEqual([1, 1, 0, 0]);
  });

  it('keeps total and per-line bounds for assorted vectors', () => {
    const vectors: Array<[number[], number]> = [
      [[7, 3, 11, 5, 13], 0],
      [[7, 3, 11, 5, 13], 1],
      [[7, 3, 11, 5, 13], 2],
      [[7, 3, 11, 5, 13], 17],
      [[7, 3, 11, 5, 13], 39],
      [[7, 3, 11, 5, 13], 1000],
      [[1, 1, 1, 1, 1], 4],
      [[999, 1, 1], 500],
      [[1, 1, 999], 500],
    ];
    for (const [gross, discount] of vectors) {
      const grossSum = gross.reduce((sum, value) => sum + value, 0);
      const allocated = allocateDiscountByLine(gross, discount);
      const expectedTotal = Math.min(discount, grossSum);
      expect(allocated).toHaveLength(gross.length);
      expect(allocated.reduce((sum, value) => sum + value, 0)).toBe(expectedTotal);
      allocated.forEach((share, index) => {
        expect(Number.isInteger(share)).toBe(true);
        expect(share).toBeGreaterThanOrEqual(0);
        expect(share).toBeLessThanOrEqual(gross[index]);
      });
    }
  });

  it('throws on negative inputs', () => {
    expect(() => allocateDiscountByLine([-1, 5], 1)).toThrow(RangeError);
    expect(() => allocateDiscountByLine([5], -1)).toThrow(RangeError);
  });

  it('throws on non-integer or non-finite inputs', () => {
    expect(() => allocateDiscountByLine([10.5], 1)).toThrow(/safe integer/);
    expect(() => allocateDiscountByLine([10], 1.5)).toThrow(/safe integer/);
    expect(() => allocateDiscountByLine([10], Number.NaN)).toThrow(/safe integer/);
    expect(() => allocateDiscountByLine([10], Number.POSITIVE_INFINITY)).toThrow(/safe integer/);
    expect(() => allocateDiscountByLine([Number.MAX_SAFE_INTEGER + 1], 1)).toThrow(
      /safe integer/,
    );
  });

  it('throws when a nonzero discount is allocated over zero lines', () => {
    expect(() => allocateDiscountByLine([], 1)).toThrow(RangeError);
  });
});

import { describe, expect, it } from 'vitest';
import { PricingError, priceSale, type PriceLineInput } from '../../server/api/_lib/pricing';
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

function line(overrides: Partial<PriceLineInput> = {}): PriceLineInput {
  return {
    productId: 1,
    sku: 'SKU-1',
    nameEn: 'Widget',
    nameAr: 'أداة',
    qty: 1,
    unitPriceUsdCents: 6000,
    unitCostUsdCents: 1000,
    onHand: 20,
    ...overrides,
  };
}

function thrownPricingError(fn: () => unknown): PricingError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PricingError);
    return error as PricingError;
  }
  throw new Error('expected the function to throw a PricingError');
}

describe('priceSale', () => {
  it('prices the TL vector: 6000c at 38.50 → 231000 due, net 6000c, no discount', () => {
    const priced = priceSale({
      lines: [line()],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
    });

    expect(priced.subtotalUsdCents).toBe(6000);
    expect(priced.convertedSubtotalMinor).toBe(231000);
    expect(priced.totalDueMinor).toBe(231000);
    expect(priced.netUsdCents).toBe(6000);
    expect(priced.discountPaymentMinor).toBe(0);
    expect(priced.discountUsdCents).toBe(0);
    expect(priced.lines[0]).toMatchObject({
      unitPriceUsdCents: 6000,
      grossUsdCents: 6000,
      discountUsdCents: 0,
      netUsdCents: 6000,
      profitUsdCents: 5000,
    });
    expect(priced.warnings).toEqual([]);
  });

  it('prices the SYP vector: 1000c at 14500 → 145000 due, profit 600c', () => {
    const priced = priceSale({
      lines: [line({ unitPriceUsdCents: 1000, unitCostUsdCents: 400 })],
      paymentCurrency: 'SYP',
      rate: sypRate('14500'),
    });

    expect(priced.subtotalUsdCents).toBe(1000);
    expect(priced.convertedSubtotalMinor).toBe(145000);
    expect(priced.totalDueMinor).toBe(145000);
    expect(priced.lines[0].profitUsdCents).toBe(600);
  });

  it('sums manual prices across lines (2×1500 + 1×2500 = 5500)', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', qty: 2, unitPriceUsdCents: 1500 }),
        line({ productId: 2, sku: 'B', qty: 1, unitPriceUsdCents: 2500 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
    });

    expect(priced.subtotalUsdCents).toBe(5500);
    expect(priced.convertedSubtotalMinor).toBe(5500);
    expect(priced.totalDueMinor).toBe(5500);
    expect(priced.lines.map((l) => l.profitUsdCents)).toEqual([1000, 1500]);
  });

  it('rejects a price equal to cost and a price below cost', () => {
    for (const unitPriceUsdCents of [1000, 999]) {
      const error = thrownPricingError(() =>
        priceSale({
          lines: [line({ unitPriceUsdCents })],
          paymentCurrency: 'USD',
          rate: null,
        }),
      );
      expect(error.code).toBe('PRICE_NOT_ABOVE_COST');
      expect(error.details).toMatchObject({ productId: 1 });
    }
  });

  it('accepts exactly one cent above cost', () => {
    const priced = priceSale({
      lines: [line({ unitPriceUsdCents: 1001 })],
      paymentCurrency: 'USD',
      rate: null,
    });
    expect(priced.lines[0].profitUsdCents).toBe(1);
  });

  it('guards stock cumulatively across duplicate lines', () => {
    const error = thrownPricingError(() =>
      priceSale({
        lines: [line({ qty: 3, onHand: 5 }), line({ qty: 3, onHand: 5 })],
        paymentCurrency: 'USD',
        rate: null,
      }),
    );
    expect(error.code).toBe('INSUFFICIENT_STOCK');
    expect(error.details).toEqual({ productId: 1 });
  });

  it('rejects a non-positive or fractional quantity', () => {
    for (const qty of [0, -1, 1.5]) {
      const error = thrownPricingError(() =>
        priceSale({
          lines: [line({ qty })],
          paymentCurrency: 'USD',
          rate: null,
        }),
      );
      expect(error.code).toBe('INVALID_QTY');
    }
  });

  it('rejects a missing or sub-1 non-USD rate', () => {
    const missing = thrownPricingError(() =>
      priceSale({ lines: [line()], paymentCurrency: 'TL', rate: null }),
    );
    expect(missing.code).toBe('RATE_INVALID');

    const subOne = thrownPricingError(() =>
      priceSale({ lines: [line()], paymentCurrency: 'TL', rate: tlRate('0.99') }),
    );
    expect(subOne.code).toBe('RATE_INVALID');
  });

  it('rejects a negative manual price (schema catches it first)', () => {
    const error = thrownPricingError(() =>
      priceSale({
        lines: [line({ unitPriceUsdCents: -1 })],
        paymentCurrency: 'USD',
        rate: null,
      }),
    );
    expect(error.code).toBe('INVALID_LINE');
  });
});

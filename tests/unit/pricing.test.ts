import { describe, expect, it } from 'vitest';
import { PricingError, priceSale, type PriceLineInput } from '../../functions/api/_lib/pricing';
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

describe('priceSale', () => {
  it('prices the TL vector: subtotal 6000c at 38.50, discount 19250 → due 211750, net 5500c, USD discount 500c', () => {
    const priced = priceSale({
      lines: [line()],
      discountPaymentMinor: 19250,
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
    });

    expect(priced.subtotalUsdCents).toBe(6000);
    expect(priced.convertedSubtotalMinor).toBe(231000);
    expect(priced.discountPaymentMinor).toBe(19250);
    expect(priced.totalDueMinor).toBe(211750);
    expect(priced.netUsdCents).toBe(5500);
    expect(priced.discountUsdCents).toBe(500);
    expect(priced.warnings).toEqual([]);

    expect(priced.lines).toHaveLength(1);
    expect(priced.lines[0].grossUsdCents).toBe(6000);
    expect(priced.lines[0].discountUsdCents).toBe(500);
    expect(priced.lines[0].netUsdCents).toBe(5500);
    expect(priced.lines[0].profitUsdCents).toBe(4500);
  });

  it('prices the SYP vector: subtotal 1000c at 14500, discount 7250 → due 137750, net 950c', () => {
    const priced = priceSale({
      lines: [line({ unitPriceUsdCents: 1000, unitCostUsdCents: 400 })],
      discountPaymentMinor: 7250,
      paymentCurrency: 'SYP',
      rate: sypRate('14500'),
    });

    expect(priced.subtotalUsdCents).toBe(1000);
    expect(priced.convertedSubtotalMinor).toBe(145000);
    expect(priced.totalDueMinor).toBe(137750);
    expect(priced.netUsdCents).toBe(950);
    expect(priced.discountUsdCents).toBe(50);
    expect(priced.lines[0].netUsdCents).toBe(950);
    expect(priced.lines[0].profitUsdCents).toBe(550);
  });

  it('allocates a USD discount across 3 equal lines by largest remainder (100 → 34/33/33)', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', unitPriceUsdCents: 1000, unitCostUsdCents: 100 }),
        line({ productId: 2, sku: 'B', unitPriceUsdCents: 1000, unitCostUsdCents: 100 }),
        line({ productId: 3, sku: 'C', unitPriceUsdCents: 1000, unitCostUsdCents: 100 }),
      ],
      discountPaymentMinor: 100,
      paymentCurrency: 'USD',
      rate: null,
    });

    expect(priced.subtotalUsdCents).toBe(3000);
    expect(priced.convertedSubtotalMinor).toBe(3000);
    expect(priced.totalDueMinor).toBe(2900);
    expect(priced.netUsdCents).toBe(2900);
    expect(priced.discountUsdCents).toBe(100);
    expect(priced.lines.map((l) => l.discountUsdCents)).toEqual([34, 33, 33]);
    expect(priced.lines.map((l) => l.netUsdCents)).toEqual([966, 967, 967]);
    expect(priced.lines.map((l) => l.profitUsdCents)).toEqual([866, 867, 867]);
  });

  it('warns BELOW_COST when a line nets below its cost snapshot', () => {
    const priced = priceSale({
      lines: [line({ unitPriceUsdCents: 500, unitCostUsdCents: 1000 })],
      discountPaymentMinor: 0,
      paymentCurrency: 'USD',
      rate: null,
    });

    expect(priced.lines[0].netUsdCents).toBe(500);
    expect(priced.lines[0].profitUsdCents).toBe(-500);
    expect(priced.warnings).toEqual(['BELOW_COST']);
  });

  it('throws DISCOUNT_EXCEEDS_SUBTOTAL when the discount beats the converted subtotal', () => {
    let caught: unknown;
    try {
      priceSale({
        lines: [line()],
        discountPaymentMinor: 231001,
        paymentCurrency: 'TL',
        rate: tlRate('38.50'),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PricingError);
    expect((caught as PricingError).code).toBe('DISCOUNT_EXCEEDS_SUBTOTAL');
    expect((caught as PricingError).details).toEqual({
      discountPaymentMinor: 231001,
      convertedSubtotalMinor: 231000,
    });
  });

  it('throws INSUFFICIENT_STOCK with the product id when qty exceeds on hand', () => {
    let caught: unknown;
    try {
      priceSale({
        lines: [line({ productId: 42, qty: 5, onHand: 3 })],
        discountPaymentMinor: 0,
        paymentCurrency: 'USD',
        rate: null,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PricingError);
    expect((caught as PricingError).code).toBe('INSUFFICIENT_STOCK');
    expect((caught as PricingError).details).toEqual({ productId: 42 });
  });

  it('guards cumulative stock across duplicate lines for the same product', () => {
    expect(() =>
      priceSale({
        lines: [line({ qty: 6, onHand: 10 }), line({ qty: 6, onHand: 10 })],
        discountPaymentMinor: 0,
        paymentCurrency: 'USD',
        rate: null,
      }),
    ).toThrow(/INSUFFICIENT_STOCK/);
  });

  it('allocates zero discounts as all-zero line discounts with no warnings', () => {
    const priced = priceSale({
      lines: [line({ unitPriceUsdCents: 2000, unitCostUsdCents: 500 })],
      discountPaymentMinor: 0,
      paymentCurrency: 'USD',
      rate: null,
    });

    expect(priced.discountUsdCents).toBe(0);
    expect(priced.lines[0].discountUsdCents).toBe(0);
    expect(priced.lines[0].netUsdCents).toBe(2000);
    expect(priced.lines[0].profitUsdCents).toBe(1500);
    expect(priced.warnings).toEqual([]);
  });

  it('throws RATE_INVALID for a sub-1 rate (0.5)', () => {
    let caught: unknown;
    try {
      priceSale({
        lines: [line()],
        discountPaymentMinor: 0,
        paymentCurrency: 'TL',
        rate: tlRate('0.5'),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PricingError);
    expect((caught as PricingError).code).toBe('RATE_INVALID');
    expect((caught as PricingError).details).toEqual({
      currency: 'TL',
      unitsPerUsd: '0.5',
    });
  });

  it('accepts a rate of exactly 1 (USD→TL edge) with sane identity totals', () => {
    const priced = priceSale({
      lines: [line()],
      discountPaymentMinor: 500,
      paymentCurrency: 'TL',
      rate: tlRate('1'),
    });

    expect(priced.subtotalUsdCents).toBe(6000);
    expect(priced.convertedSubtotalMinor).toBe(6000);
    expect(priced.totalDueMinor).toBe(5500);
    expect(priced.netUsdCents).toBe(5500);
    expect(priced.discountUsdCents).toBe(500);
    expect(priced.lines[0].profitUsdCents).toBe(4500);
    expect(priced.warnings).toEqual([]);
  });

  it('throws INVALID_QTY for a non-positive or non-integer quantity', () => {
    expect(() =>
      priceSale({
        lines: [line({ qty: 0 })],
        discountPaymentMinor: 0,
        paymentCurrency: 'USD',
        rate: null,
      }),
    ).toThrow(/INVALID_QTY/);
    expect(() =>
      priceSale({
        lines: [line({ qty: 1.5 })],
        discountPaymentMinor: 0,
        paymentCurrency: 'USD',
        rate: null,
      }),
    ).toThrow(/INVALID_QTY/);
  });
});

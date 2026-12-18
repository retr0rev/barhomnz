import { describe, expect, it } from 'vitest';
import {
  PricingError,
  priceSale,
  type PriceLineInput,
} from '../../server/api/_lib/pricing';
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
    unit: 'piece',
    unitFactor: 1,
    unitPriceMinor: 6000,
    unitCostUsdCents: 1000,
    onHand: 20,
    ...overrides,
  };
}

function caught(fn: () => unknown): PricingError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PricingError);
    return error as PricingError;
  }
  throw new Error('expected PricingError');
}

describe('priceSale V2 — legacy no-discount vectors', () => {
  it('keeps the TL legacy vector identical (2310 TL at 38.50)', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 231000 })],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
    });
    expect(priced.subtotalUsdCents).toBe(6000);
    expect(priced.convertedSubtotalMinor).toBe(231000);
    expect(priced.discountPaymentMinor).toBe(0);
    expect(priced.totalDueMinor).toBe(231000);
    expect(priced.netUsdCents).toBe(6000);
    expect(priced.discountUsdCents).toBe(0);
    expect(priced.taxUsdCents).toBe(0);
    expect(priced.taxPaymentMinor).toBe(0);
    expect(priced.taxInclusive).toBe(false);
    expect(priced.lines[0]).toMatchObject({
      lineTotalMinor: 231000,
      grossUsdCents: 6000,
      discountUsdCents: 0,
      netUsdCents: 6000,
      profitUsdCents: 5000,
      taxRateBp: 0,
      taxPaymentMinor: 0,
      chargedMinor: 231000,
      netLineTotalMinor: 231000,
      netExTaxUsdCents: 6000,
      allocatedDiscountPaymentMinor: 0,
    });
  });

  it('keeps the SYP legacy vector identical (145000 SYP at 14500)', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      paymentCurrency: 'SYP',
      rate: sypRate('14500'),
    });
    expect(priced.subtotalUsdCents).toBe(1000);
    expect(priced.totalDueMinor).toBe(145000);
    expect(priced.lines[0].profitUsdCents).toBe(600);
    expect(priced.taxUsdCents).toBe(0);
  });

  it('keeps the dozen legacy vector identical (2 dozen at 5000 TL)', () => {
    const priced = priceSale({
      lines: [
        line({
          qty: 2,
          unit: 'dozen',
          unitFactor: 12,
          unitPriceMinor: 500000,
          unitCostUsdCents: 1000,
          onHand: 24,
        }),
      ],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
    });
    expect(priced.lines[0]).toMatchObject({
      unit: 'dozen',
      unitFactor: 12,
      qty: 2,
      baseQty: 24,
      lineTotalMinor: 1000000,
      grossUsdCents: 25974,
      profitUsdCents: 1974,
    });
    expect(priced.subtotalUsdCents).toBe(25974);
    expect(priced.totalDueMinor).toBe(1000000);
  });

  it('keeps the multi-line USD legacy vector identical', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', qty: 2, unitPriceMinor: 1500 }),
        line({ productId: 2, sku: 'B', qty: 1, unitPriceMinor: 2500 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
    });
    expect(priced.subtotalUsdCents).toBe(5500);
    expect(priced.convertedSubtotalMinor).toBe(5500);
    expect(priced.totalDueMinor).toBe(5500);
    expect(priced.lines.map((l) => l.profitUsdCents)).toEqual([1000, 1500]);
  });
});

describe('priceSale V2 — discount allocation', () => {
  it('allocates the invoice discount across lines half-up with the last line absorbing', () => {
    // gross [100, 100, 100], discount 100 → [33, 33, 34].
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', unitPriceMinor: 100, unitCostUsdCents: 10 }),
        line({ productId: 2, sku: 'B', unitPriceMinor: 100, unitCostUsdCents: 10 }),
        line({ productId: 3, sku: 'C', unitPriceMinor: 100, unitCostUsdCents: 10 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 100,
    });
    expect(priced.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual([33, 33, 34]);
    expect(priced.lines.map((l) => l.lineNetMinor)).toEqual([67, 67, 66]);
    expect(priced.lines.map((l) => l.chargedMinor)).toEqual([67, 67, 66]);
    // USD discount allocation uses largest remainder: ties go to the lowest index.
    expect(priced.lines.map((l) => l.discountUsdCents)).toEqual([34, 33, 33]);
    expect(priced.lines.map((l) => l.netUsdCents)).toEqual([66, 67, 67]);
    expect(priced.convertedSubtotalMinor).toBe(300);
    expect(priced.discountPaymentMinor).toBe(100);
    expect(priced.totalDueMinor).toBe(200);
    expect(priced.subtotalUsdCents).toBe(300);
    expect(priced.discountUsdCents).toBe(100);
    expect(priced.netUsdCents).toBe(200);
    expect(priced.lines.reduce((sum, l) => sum + l.lineNetMinor, 0)).toBe(priced.totalDueMinor);
  });

  it('allocates an uneven USD discount by line gross and clamps to gross', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', qty: 2, unitPriceMinor: 5000, unitCostUsdCents: 2000 }),
        line({ productId: 2, sku: 'B', qty: 1, unitPriceMinor: 4000, unitCostUsdCents: 1000 }),
        line({ productId: 3, sku: 'C', qty: 1, unitPriceMinor: 2000, unitCostUsdCents: 500 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 3000,
    });
    expect(priced.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual([1875, 750, 375]);
    expect(priced.lines.map((l) => l.lineNetMinor)).toEqual([8125, 3250, 1625]);
    expect(priced.lines.map((l) => l.netUsdCents)).toEqual([8125, 3250, 1625]);
    expect(priced.lines.map((l) => l.profitUsdCents)).toEqual([4125, 2250, 1125]);
    expect(priced.subtotalUsdCents).toBe(16000);
    expect(priced.discountUsdCents).toBe(3000);
    expect(priced.netUsdCents).toBe(13000);
    expect(priced.totalDueMinor).toBe(13000);

    const clamped = priceSale({
      lines: [line({ unitPriceMinor: 6000 })],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 999999,
    });
    expect(clamped.discountPaymentMinor).toBe(6000);
    expect(clamped.totalDueMinor).toBe(0);
    expect(clamped.netUsdCents).toBe(0);
    expect(clamped.lines[0].lineNetMinor).toBe(0);
  });

  it('rounds TL line USD values and largest-remainder discount shares', () => {
    // 50 TL at 38.50 → 129.87c → 130c per unit; total 100 TL = 25974? no:
    // 50 TL minor = 5000; 2 lines of 5000 = 10000 minor → 259.74c → 260c.
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', unitPriceMinor: 5000, unitCostUsdCents: 50 }),
        line({ productId: 2, sku: 'B', unitPriceMinor: 5000, unitCostUsdCents: 50 }),
      ],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
      discountTotalMinor: 3000,
    });
    expect(priced.lines.map((l) => l.unitPriceUsdCents)).toEqual([130, 130]);
    expect(priced.lines.map((l) => l.grossUsdCents)).toEqual([130, 130]);
    expect(priced.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual([1500, 1500]);
    expect(priced.lines.map((l) => l.lineNetMinor)).toEqual([3500, 3500]);
    expect(priced.lines.map((l) => l.discountUsdCents)).toEqual([39, 39]);
    expect(priced.lines.map((l) => l.netUsdCents)).toEqual([91, 91]);
    expect(priced.subtotalUsdCents).toBe(260); // netUsd(10000)
    expect(priced.discountUsdCents).toBe(78); // netUsd(3000) = 77.92 → 78
    expect(priced.netUsdCents).toBe(182);
    expect(priced.totalDueMinor).toBe(7000);
    expect(priced.convertedSubtotalMinor).toBe(10000);
  });

  it('rounds SYP discounts and subtotals to USD cents half-up', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      paymentCurrency: 'SYP',
      rate: sypRate('14500'),
      discountTotalMinor: 5000,
    });
    expect(priced.lines[0].lineNetMinor).toBe(140000);
    expect(priced.lines[0].grossUsdCents).toBe(1000);
    // 5000 SYP / 14500 = $0.3448 → 34.48 USD cents → half-up 34c.
    expect(priced.lines[0].discountUsdCents).toBe(34);
    expect(priced.lines[0].netUsdCents).toBe(966);
    expect(priced.subtotalUsdCents).toBe(1000);
    expect(priced.discountUsdCents).toBe(34);
    expect(priced.netUsdCents).toBe(966);
    expect(priced.totalDueMinor).toBe(140000);
  });
});

describe('priceSale V2 — tax inclusive / exclusive', () => {
  it('computes inclusive tax out of the line net', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 11500, unitCostUsdCents: 1000 })],
      paymentCurrency: 'USD',
      rate: null,
      taxRateBp: 1500,
      taxInclusive: true,
    });
    expect(priced.taxInclusive).toBe(true);
    expect(priced.lines[0].taxRateBp).toBe(1500);
    expect(priced.lines[0].lineNetMinor).toBe(11500);
    expect(priced.lines[0].taxPaymentMinor).toBe(1500);
    expect(priced.lines[0].chargedMinor).toBe(11500);
    expect(priced.lines[0].taxUsdCents).toBe(1500);
    expect(priced.lines[0].netExTaxUsdCents).toBe(10000);
    expect(priced.lines[0].profitUsdCents).toBe(10500);
    expect(priced.convertedSubtotalMinor).toBe(11500);
    expect(priced.totalDueMinor).toBe(11500);
    expect(priced.subtotalUsdCents).toBe(11500);
    expect(priced.netUsdCents).toBe(11500);
    expect(priced.taxUsdCents).toBe(1500);
    expect(priced.taxPaymentMinor).toBe(1500);
  });

  it('applies discount before inclusive tax', () => {
    const priced = priceSale({
      lines: [line({ qty: 2, unitPriceMinor: 11500, unitCostUsdCents: 1000 })],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 1500,
      taxRateBp: 1500,
      taxInclusive: true,
    });
    expect(priced.lines[0].lineNetMinor).toBe(21500);
    expect(priced.lines[0].taxPaymentMinor).toBe(2804); // 21500×1500/11500 = 2804.35
    expect(priced.lines[0].chargedMinor).toBe(21500);
    expect(priced.lines[0].netExTaxUsdCents).toBe(21500 - 2804);
    expect(priced.convertedSubtotalMinor).toBe(23000);
    expect(priced.discountPaymentMinor).toBe(1500);
    expect(priced.totalDueMinor).toBe(21500);
    expect(priced.netUsdCents).toBe(21500);
  });

  it('adds exclusive tax on top of the discounted line net', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', unitPriceMinor: 12000, unitCostUsdCents: 1000 }),
        line({ productId: 2, sku: 'B', unitPriceMinor: 5000, unitCostUsdCents: 500, taxRateBp: 1000 }),
        line({ productId: 3, sku: 'C', unitPriceMinor: 3000, unitCostUsdCents: 500, taxRateBp: 0 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 2000,
      taxRateBp: 1500,
      taxInclusive: false,
    });
    // discount [2000, 5000, 3000] gross 20000 → [1200, 500, 300]
    expect(priced.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual([1200, 500, 300]);
    expect(priced.lines.map((l) => l.taxRateBp)).toEqual([1500, 1000, 0]);
    expect(priced.lines.map((l) => l.lineNetMinor)).toEqual([10800, 4500, 2700]);
    expect(priced.lines.map((l) => l.taxPaymentMinor)).toEqual([1620, 450, 0]);
    expect(priced.lines.map((l) => l.chargedMinor)).toEqual([12420, 4950, 2700]);
    expect(priced.lines.map((l) => l.netExTaxUsdCents)).toEqual([10800, 4500, 2700]);
    expect(priced.taxPaymentMinor).toBe(2070);
    expect(priced.taxUsdCents).toBe(2070);
    expect(priced.convertedSubtotalMinor).toBe(20000 + 2070);
    expect(priced.discountPaymentMinor).toBe(2000);
    expect(priced.totalDueMinor).toBe(20070);
    expect(priced.totalDueMinor).toBe(priced.convertedSubtotalMinor - priced.discountPaymentMinor);
    expect(priced.subtotalUsdCents).toBe(22070);
    expect(priced.discountUsdCents).toBe(2000);
    expect(priced.netUsdCents).toBe(20070);
  });

  it('converts TL and SYP tax to USD cents per line', () => {
    const tl = priceSale({
      lines: [line({ unitPriceMinor: 231000, unitCostUsdCents: 1000 })],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
      taxRateBp: 1500,
    });
    expect(tl.lines[0].taxPaymentMinor).toBe(34650);
    expect(tl.lines[0].chargedMinor).toBe(265650);
    expect(tl.convertedSubtotalMinor).toBe(265650);
    expect(tl.totalDueMinor).toBe(265650);
    expect(tl.lines[0].taxUsdCents).toBe(900);
    expect(tl.lines[0].netUsdCents).toBe(6000);
    expect(tl.lines[0].profitUsdCents).toBe(5000);
    expect(tl.subtotalUsdCents).toBe(6900);
    expect(tl.netUsdCents).toBe(6900);
    expect(tl.taxUsdCents).toBe(900);

    const syp = priceSale({
      lines: [line({ unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      paymentCurrency: 'SYP',
      rate: sypRate('14500'),
      taxRateBp: 1000,
    });
    expect(syp.lines[0].taxPaymentMinor).toBe(14500);
    expect(syp.lines[0].chargedMinor).toBe(159500);
    expect(syp.convertedSubtotalMinor).toBe(159500);
    expect(syp.totalDueMinor).toBe(159500);
    expect(syp.lines[0].taxUsdCents).toBe(100);
    expect(syp.lines[0].netUsdCents).toBe(1000);
    expect(syp.lines[0].profitUsdCents).toBe(600);
    expect(syp.subtotalUsdCents).toBe(1100);
    expect(syp.netUsdCents).toBe(1100);
    expect(syp.taxUsdCents).toBe(100);
  });

  it('rejects a tax rate outside 0..10000 bp', () => {
    expect(
      caught(() =>
        priceSale({
          lines: [line()],
          paymentCurrency: 'USD',
          rate: null,
          taxRateBp: 10001,
        }),
      ).code,
    ).toBe('INVALID_LINE');
  });
});

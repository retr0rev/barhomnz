import { describe, expect, it } from 'vitest';
import { priceSale, type PriceLineInput } from '../../server/api/_lib/pricing';
import { calcCartTotals } from '../../src/lib/saleCalc';
import type { PromotionRule } from '../../shared/promotions';
import type { FxRate } from '../../shared/types';

const tlRate: FxRate = {
  id: 1,
  currency: 'TL',
  effectiveDate: '2026-12-19',
  unitsPerUsd: '38.50',
};
const sypRate: FxRate = {
  id: 2,
  currency: 'SYP',
  effectiveDate: '2026-12-19',
  unitsPerUsd: '14500',
};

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
    unitCostUsdCents: 100,
    onHand: 20,
    ...overrides,
  };
}

function rule(overrides: Partial<PromotionRule> = {}): PromotionRule {
  return {
    id: 1,
    name: 'Promo',
    type: 'percent_off',
    targetType: 'all',
    productId: null,
    categoryId: null,
    percentBp: 1000,
    amountUsdCents: 0,
    minQty: 1,
    buyQty: 1,
    getQty: 1,
    active: true,
    startsAt: null,
    endsAt: null,
    ...overrides,
  };
}

describe('priceSale v3 — legacy parity when promotions are empty or ineligible', () => {
  it('equals the no-promo result when promotions is omitted, empty, or ineligible', () => {
    const scenarios = [
      {
        lines: [line({ unitPriceMinor: 231000 })],
        paymentCurrency: 'TL' as const,
        rate: tlRate,
      },
      {
        lines: [
          line({ productId: 1, sku: 'A', qty: 2, unitPriceMinor: 1500 }),
          line({ productId: 2, sku: 'B', qty: 1, unitPriceMinor: 2500 }),
        ],
        paymentCurrency: 'USD' as const,
        rate: null,
      },
      {
        lines: [
          line({ productId: 1, sku: 'A', unitPriceMinor: 12000 }),
          line({ productId: 2, sku: 'B', unitPriceMinor: 5000, taxRateBp: 1000 }),
        ],
        paymentCurrency: 'USD' as const,
        rate: null,
        discountTotalMinor: 2000,
        taxRateBp: 1500,
        taxInclusive: false,
      },
      {
        lines: [line({ unitPriceMinor: 11500 })],
        paymentCurrency: 'USD' as const,
        rate: null,
        discountTotalMinor: 1500,
        taxRateBp: 1500,
        taxInclusive: true,
      },
      {
        lines: [line({ unitPriceMinor: 145000, unitCostUsdCents: 400 })],
        paymentCurrency: 'SYP' as const,
        rate: sypRate,
        discountTotalMinor: 5000,
      },
    ];
    const ineligible: PromotionRule[] = [
      rule({ id: 1, active: false, percentBp: 5000 }),
      rule({ id: 2, percentBp: 0 }),
      rule({ id: 3, type: 'amount_off', amountUsdCents: 0 }),
      rule({ id: 4, startsAt: Date.now() + 60_000, percentBp: 5000 }),
      rule({ id: 5, endsAt: Date.now() - 60_000, percentBp: 5000 }),
      rule({ id: 6, percentBp: 5000, minQty: 100 }),
      rule({ id: 7, targetType: 'product', productId: 999, percentBp: 5000 }),
      rule({ id: 8, targetType: 'category', categoryId: 999, percentBp: 5000 }),
    ];
    for (const scenario of scenarios) {
      const legacy = priceSale({ ...scenario });
      const empty = priceSale({ ...scenario, promotions: [] });
      const ignored = priceSale({ ...scenario, promotions: ineligible });
      expect(empty).toEqual(legacy);
      expect(ignored).toEqual(legacy);
      expect(legacy.promoDiscountPaymentMinor).toBe(0);
      expect(legacy.promoDiscountUsdCents).toBe(0);
      expect(legacy.appliedPromotions).toEqual([]);
      for (const pricedLine of legacy.lines) {
        expect(pricedLine.promoDiscountMinor).toBe(0);
        expect(pricedLine.promoDiscountUsdCents).toBe(0);
        expect(pricedLine.promotionId).toBeNull();
        expect(pricedLine.promotionName).toBeNull();
        expect(pricedLine.promotionType).toBeNull();
      }
    }
  });

  it('keeps the legacy USD discount allocation vector identical with promotions: []', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', unitPriceMinor: 100, unitCostUsdCents: 10 }),
        line({ productId: 2, sku: 'B', unitPriceMinor: 100, unitCostUsdCents: 10 }),
        line({ productId: 3, sku: 'C', unitPriceMinor: 100, unitCostUsdCents: 10 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 100,
      promotions: [],
    });
    expect(priced.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual([33, 33, 34]);
    expect(priced.lines.map((l) => l.discountUsdCents)).toEqual([34, 33, 33]);
    expect(priced.discountPaymentMinor).toBe(100);
    expect(priced.totalDueMinor).toBe(200);
    expect(priced.subtotalUsdCents).toBe(300);
    expect(priced.discountUsdCents).toBe(100);
    expect(priced.netUsdCents).toBe(200);
  });
});

describe('priceSale v3 — promotion types and manual discount', () => {
  it('applies percent_off before the manual discount on a USD line', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, qty: 2, unitPriceMinor: 1000, unitCostUsdCents: 300 })],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 100,
      promotions: [rule({ id: 5, name: '10%', percentBp: 1000 })],
    });
    expect(priced.convertedSubtotalMinor).toBe(2000);
    expect(priced.subtotalUsdCents).toBe(2000);
    expect(priced.discountPaymentMinor).toBe(300);
    expect(priced.promoDiscountPaymentMinor).toBe(200);
    expect(priced.discountUsdCents).toBe(300);
    expect(priced.promoDiscountUsdCents).toBe(200);
    expect(priced.totalDueMinor).toBe(1700);
    expect(priced.netUsdCents).toBe(1700);
    expect(priced.appliedPromotions).toEqual([
      { promotionId: 5, name: '10%', type: 'percent_off', discountMinor: 200 },
    ]);

    const l = priced.lines[0];
    expect(l.promoDiscountMinor).toBe(200);
    expect(l.allocatedDiscountPaymentMinor).toBe(300);
    expect(l.lineNetMinor).toBe(1700);
    expect(l.promoDiscountUsdCents).toBe(200);
    expect(l.discountUsdCents).toBe(300);
    expect(l.netUsdCents).toBe(1700);
    expect(l.profitUsdCents).toBe(1100);
    expect(l.promotionId).toBe(5);
    expect(l.promotionName).toBe('10%');
    expect(l.promotionType).toBe('percent_off');
  });

  it('allocates the manual discount over post-promo bases', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, unitPriceMinor: 1000 }),
        line({ productId: 2, unitPriceMinor: 1000 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 150,
      promotions: [
        rule({
          id: 1,
          name: 'Half',
          targetType: 'product',
          productId: 1,
          percentBp: 5000,
        }),
      ],
    });
    expect(priced.lines.map((l) => l.promoDiscountMinor)).toEqual([500, 0]);
    expect(priced.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual([550, 100]);
    expect(priced.lines.map((l) => l.lineNetMinor)).toEqual([450, 900]);
    expect(priced.lines.map((l) => l.promoDiscountUsdCents)).toEqual([500, 0]);
    expect(priced.lines.map((l) => l.discountUsdCents)).toEqual([575, 75]);
    expect(priced.lines.map((l) => l.netUsdCents)).toEqual([425, 925]);
    expect(priced.lines.map((l) => l.promotionId)).toEqual([1, null]);
    expect(priced.discountPaymentMinor).toBe(650);
    expect(priced.promoDiscountPaymentMinor).toBe(500);
    expect(priced.totalDueMinor).toBe(1350);
    expect(priced.subtotalUsdCents).toBe(2000);
    expect(priced.discountUsdCents).toBe(650);
    expect(priced.promoDiscountUsdCents).toBe(500);
    expect(priced.netUsdCents).toBe(1350);
    expect(priced.appliedPromotions).toEqual([
      { promotionId: 1, name: 'Half', type: 'percent_off', discountMinor: 500 },
    ]);
  });

  it('converts amount_off USD cents into TL and accounts in USD', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, unitPriceMinor: 231000, unitCostUsdCents: 1000 })],
      paymentCurrency: 'TL',
      rate: tlRate,
      promotions: [rule({ id: 2, name: '$1 off', type: 'amount_off', amountUsdCents: 100 })],
    });
    expect(priced.promoDiscountPaymentMinor).toBe(3850);
    expect(priced.discountPaymentMinor).toBe(3850);
    expect(priced.promoDiscountUsdCents).toBe(100);
    expect(priced.discountUsdCents).toBe(100);
    expect(priced.totalDueMinor).toBe(227150);
    expect(priced.convertedSubtotalMinor).toBe(231000);
    expect(priced.subtotalUsdCents).toBe(6000);
    expect(priced.netUsdCents).toBe(5900);
    const l = priced.lines[0];
    expect(l.promoDiscountMinor).toBe(3850);
    expect(l.promoDiscountUsdCents).toBe(100);
    expect(l.discountUsdCents).toBe(100);
    expect(l.netUsdCents).toBe(5900);
    expect(l.profitUsdCents).toBe(4900);
    expect(l.promotionType).toBe('amount_off');
  });

  it('applies buy_x_get_y in SYP and accounts in USD', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, qty: 3, unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      paymentCurrency: 'SYP',
      rate: sypRate,
      promotions: [
        rule({ id: 3, name: '2+1', type: 'buy_x_get_y', buyQty: 2, getQty: 1 }),
      ],
    });
    expect(priced.lines[0].promoDiscountMinor).toBe(145000);
    expect(priced.lines[0].promoDiscountUsdCents).toBe(1000);
    expect(priced.promoDiscountPaymentMinor).toBe(145000);
    expect(priced.promoDiscountUsdCents).toBe(1000);
    expect(priced.totalDueMinor).toBe(290000);
    expect(priced.subtotalUsdCents).toBe(3000);
    expect(priced.discountUsdCents).toBe(1000);
    expect(priced.netUsdCents).toBe(2000);
    expect(priced.lines[0].profitUsdCents).toBe(800);
    expect(priced.lines[0].promotionType).toBe('buy_x_get_y');
    expect(priced.appliedPromotions).toEqual([
      { promotionId: 3, name: '2+1', type: 'buy_x_get_y', discountMinor: 145000 },
    ]);
  });

  it('picks the single best promotion per line and respects targets', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, unitPriceMinor: 1000 }),
        line({ productId: 2, categoryId: 5, unitPriceMinor: 1000 }),
        line({ productId: 3, categoryId: 6, unitPriceMinor: 1000 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
      promotions: [
        rule({ id: 1, name: 'Ten', percentBp: 1000 }),
        rule({ id: 2, name: 'Two', type: 'amount_off', amountUsdCents: 200 }),
        rule({ id: 4, name: 'Cat', targetType: 'category', categoryId: 5, percentBp: 3000 }),
      ],
    });
    expect(priced.lines.map((l) => l.promoDiscountMinor)).toEqual([200, 300, 200]);
    expect(priced.lines.map((l) => l.promotionId)).toEqual([2, 4, 2]);
    expect(priced.lines.map((l) => l.promotionName)).toEqual(['Two', 'Cat', 'Two']);
    expect(priced.appliedPromotions).toEqual([
      { promotionId: 2, name: 'Two', type: 'amount_off', discountMinor: 400 },
      { promotionId: 4, name: 'Cat', type: 'percent_off', discountMinor: 300 },
    ]);
    expect(priced.discountPaymentMinor).toBe(700);
    expect(priced.promoDiscountPaymentMinor).toBe(700);
  });

  it('clamps the manual discount to the post-promo total', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, unitPriceMinor: 1000 })],
      paymentCurrency: 'USD',
      rate: null,
      discountTotalMinor: 9999,
      promotions: [rule({ id: 1, percentBp: 5000 })],
    });
    expect(priced.lines[0].promoDiscountMinor).toBe(500);
    expect(priced.lines[0].allocatedDiscountPaymentMinor).toBe(1000);
    expect(priced.lines[0].lineNetMinor).toBe(0);
    expect(priced.discountPaymentMinor).toBe(1000);
    expect(priced.promoDiscountPaymentMinor).toBe(500);
    expect(priced.totalDueMinor).toBe(0);
    expect(priced.netUsdCents).toBe(0);
  });

  it('clamps amount_off to the line gross', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, unitPriceMinor: 500 })],
      paymentCurrency: 'USD',
      rate: null,
      promotions: [rule({ id: 1, type: 'amount_off', amountUsdCents: 10_000 })],
    });
    expect(priced.lines[0].promoDiscountMinor).toBe(500);
    expect(priced.lines[0].lineNetMinor).toBe(0);
    expect(priced.promoDiscountPaymentMinor).toBe(500);
    expect(priced.totalDueMinor).toBe(0);
    expect(priced.netUsdCents).toBe(0);
    expect(priced.lines[0].netUsdCents).toBe(0);
  });
});

describe('priceSale v3 — tax on post-promo net', () => {
  it('computes tax inclusive on the post-promo net', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, unitPriceMinor: 1000 })],
      paymentCurrency: 'USD',
      rate: null,
      taxRateBp: 1500,
      taxInclusive: true,
      promotions: [rule({ id: 1, percentBp: 1000 })],
    });
    expect(priced.lines[0].promoDiscountMinor).toBe(100);
    expect(priced.lines[0].lineNetMinor).toBe(900);
    expect(priced.lines[0].taxPaymentMinor).toBe(117);
    expect(priced.lines[0].chargedMinor).toBe(900);
    expect(priced.lines[0].netExTaxUsdCents).toBe(783);
    expect(priced.convertedSubtotalMinor).toBe(1000);
    expect(priced.totalDueMinor).toBe(900);
    expect(priced.discountPaymentMinor).toBe(100);
    expect(priced.promoDiscountPaymentMinor).toBe(100);
    expect(priced.subtotalUsdCents).toBe(1000);
    expect(priced.discountUsdCents).toBe(100);
    expect(priced.netUsdCents).toBe(900);
    expect(priced.taxUsdCents).toBe(117);
    expect(priced.taxPaymentMinor).toBe(117);
  });

  it('computes tax exclusive on the post-promo, post-manual net', () => {
    const priced = priceSale({
      lines: [line({ productId: 1, unitPriceMinor: 1000 })],
      paymentCurrency: 'USD',
      rate: null,
      taxRateBp: 1000,
      taxInclusive: false,
      discountTotalMinor: 100,
      promotions: [rule({ id: 1, percentBp: 1000 })],
    });
    expect(priced.lines[0].promoDiscountMinor).toBe(100);
    expect(priced.lines[0].allocatedDiscountPaymentMinor).toBe(200);
    expect(priced.lines[0].lineNetMinor).toBe(800);
    expect(priced.lines[0].taxPaymentMinor).toBe(80);
    expect(priced.lines[0].chargedMinor).toBe(880);
    expect(priced.lines[0].netExTaxUsdCents).toBe(800);
    expect(priced.convertedSubtotalMinor).toBe(1080);
    expect(priced.discountPaymentMinor).toBe(200);
    expect(priced.promoDiscountPaymentMinor).toBe(100);
    expect(priced.totalDueMinor).toBe(880);
    expect(priced.subtotalUsdCents).toBe(1080);
    expect(priced.discountUsdCents).toBe(200);
    expect(priced.promoDiscountUsdCents).toBe(100);
    expect(priced.netUsdCents).toBe(880);
    expect(priced.taxUsdCents).toBe(80);
    expect(priced.taxPaymentMinor).toBe(80);
  });
});

describe('priceSale v3 — parity with the client calculator', () => {
  it('matches calcCartTotals on USD, TL and SYP tickets with promotions', () => {
    const scenarios = [
      {
        currency: 'USD' as const,
        rate: null as FxRate | null,
        lines: [
          line({ productId: 1, unitPriceMinor: 1000 }),
          line({ productId: 2, unitPriceMinor: 1000 }),
        ],
        discountTotalMinor: 150,
        taxRateBp: 1500,
        taxInclusive: false,
        promotions: [
          rule({ id: 1, name: 'Half', targetType: 'product', productId: 1, percentBp: 5000 }),
        ],
      },
      {
        currency: 'TL' as const,
        rate: tlRate,
        lines: [
          line({ productId: 1, qty: 1, unitPriceMinor: 231000, unitCostUsdCents: 500 }),
          line({ productId: 2, qty: 2, unitPriceMinor: 19250, unitCostUsdCents: 100 }),
        ],
        discountTotalMinor: 5000,
        taxRateBp: 1000,
        taxInclusive: true,
        promotions: [
          rule({ id: 2, name: '$1 off', type: 'amount_off', amountUsdCents: 100 }),
          rule({ id: 3, name: 'Cat', targetType: 'category', categoryId: 7, percentBp: 500 }),
        ],
      },
      {
        currency: 'SYP' as const,
        rate: sypRate,
        lines: [line({ productId: 1, qty: 3, unitPriceMinor: 145000, unitCostUsdCents: 400 })],
        discountTotalMinor: 0,
        taxRateBp: 0,
        taxInclusive: false,
        promotions: [
          rule({ id: 4, name: '2+1', type: 'buy_x_get_y', buyQty: 2, getQty: 1 }),
        ],
      },
    ];
    for (const scenario of scenarios) {
      const server = priceSale({
        lines: scenario.lines.map((l, i) => (i === 1 ? { ...l, categoryId: 7 } : l)),
        paymentCurrency: scenario.currency,
        rate: scenario.rate,
        discountTotalMinor: scenario.discountTotalMinor,
        taxRateBp: scenario.taxRateBp,
        taxInclusive: scenario.taxInclusive,
        promotions: scenario.promotions,
      });
      const client = calcCartTotals(
        scenario.lines.map((l, i) => ({
          productId: l.productId,
          categoryId: i === 1 ? 7 : null,
          qty: l.qty,
          unitFactor: l.unitFactor,
          unitPriceMinor: l.unitPriceMinor,
          unitCostUsdCents: l.unitCostUsdCents,
          taxRateBp: l.taxRateBp ?? null,
        })),
        {
          currency: scenario.currency,
          rate: scenario.rate ? { unitsPerUsd: scenario.rate.unitsPerUsd } : null,
          discountTotalMinor: scenario.discountTotalMinor,
          taxRateBp: scenario.taxRateBp,
          taxInclusive: scenario.taxInclusive,
          promotions: scenario.promotions,
        },
      );
      expect(server.convertedSubtotalMinor).toBe(client.convertedSubtotalMinor);
      expect(server.discountPaymentMinor).toBe(client.discountPaymentMinor);
      expect(server.promoDiscountPaymentMinor).toBe(client.promoDiscountPaymentMinor);
      expect(server.totalDueMinor).toBe(client.totalDueMinor);
      expect(server.subtotalUsdCents).toBe(client.subtotalUsdCents);
      expect(server.discountUsdCents).toBe(client.discountUsdCents);
      expect(server.promoDiscountUsdCents).toBe(client.promoDiscountUsdCents);
      expect(server.netUsdCents).toBe(client.netUsdCents);
      expect(server.taxUsdCents).toBe(client.taxUsdCents);
      expect(server.taxPaymentMinor).toBe(client.taxPaymentMinor);
      expect(server.appliedPromotions).toEqual(client.appliedPromotions);
      expect(server.lines.map((l) => l.promoDiscountMinor)).toEqual(
        client.lines.map((l) => l.promoDiscountMinor),
      );
      expect(server.lines.map((l) => l.allocatedDiscountPaymentMinor)).toEqual(
        client.lines.map((l) => l.allocatedDiscountMinor),
      );
      expect(server.lines.map((l) => l.discountUsdCents)).toEqual(
        client.lines.map((l) => l.allocatedDiscountUsdCents),
      );
      expect(server.lines.map((l) => l.netUsdCents)).toEqual(
        client.lines.map((l) => l.netLineTotalUsdCents),
      );
      expect(server.lines.map((l) => l.taxUsdCents)).toEqual(
        client.lines.map((l) => l.taxUsdCents),
      );
      expect(server.lines.map((l) => l.lineNetMinor)).toEqual(
        client.lines.map((l) => l.lineNetMinor),
      );
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  computeReturnLines,
  type PriorReturnItem,
  type ReturnSaleItem,
} from '../../server/api/_lib/returns';

const item = (overrides: Partial<ReturnSaleItem> = {}): ReturnSaleItem => ({
  id: 1,
  productId: 10,
  sku: 'A-1',
  nameEn: 'Item',
  nameAr: 'صنف',
  qty: 3,
  unitPriceUsdCents: 333,
  unitCostUsdCents: 200,
  netLineTotalUsdCents: 1000,
  netLineTotalMinor: 1000,
  ...overrides,
});

describe('computeReturnLines V2 — legacy vectors', () => {
  it('returns zero tax and identical legacy values when tax inputs are omitted', () => {
    const result = computeReturnLines([item()], []);
    expect(result.lines[0]).toMatchObject({
      saleItemId: 1,
      productId: 10,
      qty: 3,
      refundUsdCents: 1000,
      refundPaymentMinor: 1000,
      taxUsdCents: 0,
      taxPaymentMinor: 0,
      costUsdCents: 600,
      restock: true,
    });
    expect(result.refundUsdCents).toBe(1000);
    expect(result.refundPaymentMinor).toBe(1000);
    expect(result.taxUsdCents).toBe(0);
    expect(result.taxPaymentMinor).toBe(0);
    expect(result.fullyReturned).toBe(true);
  });

  it('keeps the legacy partial cumulative allocation unchanged', () => {
    const first = computeReturnLines([item()], [], [{ saleItemId: 1, qty: 1, restock: true }]);
    expect(first.lines[0].refundUsdCents).toBe(333);
    expect(first.lines[0].taxUsdCents).toBe(0);
    expect(first.fullyReturned).toBe(false);

    const prior: PriorReturnItem = {
      saleItemId: 1,
      qty: 2,
      refundUsdCents: 666,
      refundPaymentMinor: 666,
    };
    const third = computeReturnLines([item()], [prior], [
      { saleItemId: 1, qty: 1, restock: true },
    ]);
    expect(third.lines[0].refundUsdCents).toBe(334);
    expect(third.lines[0].taxUsdCents).toBe(0);
    expect(third.fullyReturned).toBe(true);
  });
});

describe('computeReturnLines V2 — tax allocation', () => {
  it('allocates tax proportionally across partial returns like the net amounts', () => {
    const taxed = item({ qty: 4, netLineTotalUsdCents: 4000, netLineTotalMinor: 4000, taxUsdCents: 600, taxPaymentMinor: 600 });

    const full = computeReturnLines([taxed], []);
    expect(full.lines[0]).toMatchObject({
      qty: 4,
      refundUsdCents: 4000,
      refundPaymentMinor: 4000,
      taxUsdCents: 600,
      taxPaymentMinor: 600,
    });
    expect(full.taxUsdCents).toBe(600);
    expect(full.taxPaymentMinor).toBe(600);

    const first = computeReturnLines([taxed], [], [{ saleItemId: 1, qty: 2, restock: true }]);
    expect(first.lines[0]).toMatchObject({
      refundUsdCents: 2000,
      taxUsdCents: 300,
      taxPaymentMinor: 300,
    });
    expect(first.taxUsdCents).toBe(300);

    const second = computeReturnLines(
      [taxed],
      [
        {
          saleItemId: 1,
          qty: 2,
          refundUsdCents: 2000,
          refundPaymentMinor: 2000,
          taxUsdCents: 300,
          taxPaymentMinor: 300,
        },
      ],
      [{ saleItemId: 1, qty: 2, restock: true }],
    );
    expect(second.lines[0]).toMatchObject({
      refundUsdCents: 2000,
      taxUsdCents: 300,
      taxPaymentMinor: 300,
    });
    expect(second.fullyReturned).toBe(true);
  });

  it('gives the rounding remainder to the final unit so cumulative tax equals the line tax', () => {
    const taxed = item({
      qty: 3,
      unitPriceUsdCents: 1000,
      netLineTotalUsdCents: 3000,
      netLineTotalMinor: 3000,
      taxUsdCents: 1000,
      taxPaymentMinor: 1000,
    });
    const first = computeReturnLines([taxed], [], [{ saleItemId: 1, qty: 1, restock: true }]);
    expect(first.lines[0].taxUsdCents).toBe(333);
    expect(first.lines[0].taxPaymentMinor).toBe(333);

    const second = computeReturnLines(
      [taxed],
      [
        {
          saleItemId: 1,
          qty: 1,
          refundUsdCents: 1000,
          refundPaymentMinor: 1000,
          taxUsdCents: 333,
          taxPaymentMinor: 333,
        },
      ],
      [{ saleItemId: 1, qty: 1, restock: true }],
    );
    expect(second.lines[0].taxUsdCents).toBe(333);

    const third = computeReturnLines(
      [taxed],
      [
        {
          saleItemId: 1,
          qty: 2,
          refundUsdCents: 2000,
          refundPaymentMinor: 2000,
          taxUsdCents: 666,
          taxPaymentMinor: 666,
        },
      ],
      [{ saleItemId: 1, qty: 1, restock: true }],
    );
    expect(third.lines[0].taxUsdCents).toBe(334);
    expect(third.taxUsdCents).toBe(334);
    expect(third.fullyReturned).toBe(true);
  });

  it('computes separate USD and payment-minor tax shares independently', () => {
    const taxed = item({
      qty: 2,
      netLineTotalUsdCents: 1000,
      netLineTotalMinor: 38500,
      taxUsdCents: 150,
      taxPaymentMinor: 5775,
    });
    const partial = computeReturnLines([taxed], [], [
      { saleItemId: 1, qty: 1, restock: true },
    ]);
    expect(partial.lines[0]).toMatchObject({
      refundUsdCents: 500,
      refundPaymentMinor: 19250,
      taxUsdCents: 75,
      taxPaymentMinor: 2887, // floor(5775 / 2)
    });
    expect(partial.taxUsdCents).toBe(75);
    expect(partial.taxPaymentMinor).toBe(2887);
  });
});

describe('computeReturnLines V2 — restock default', () => {
  it('applies the default restock flag to auto-expanded lines', () => {
    const keep = computeReturnLines([item()], [], undefined, false);
    expect(keep.lines[0].restock).toBe(false);
    const defaultAuto = computeReturnLines([item()], []);
    expect(defaultAuto.lines[0].restock).toBe(true);
  });

  it('respects an explicit per-line restock over the default', () => {
    const result = computeReturnLines(
      [item({ qty: 2 })],
      [],
      [{ saleItemId: 1, qty: 1, restock: true }],
      false,
    );
    expect(result.lines[0].restock).toBe(true);
    expect(result.fullyReturned).toBe(false);
  });
});

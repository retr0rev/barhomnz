import { describe, expect, it } from 'vitest';
import {
  cogsReversalForReturn,
  computeReturnLines,
  ReturnError,
  returnWindowAllowed,
  returnWindowDays,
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

const prior = (overrides: Partial<PriorReturnItem> = {}): PriorReturnItem => ({
  saleItemId: 1,
  qty: 1,
  refundUsdCents: 333,
  refundPaymentMinor: 333,
  ...overrides,
});

function caught(fn: () => unknown): ReturnError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReturnError);
    return error as ReturnError;
  }
  throw new Error('expected ReturnError');
}

describe('computeReturnLines', () => {
  it('returns all remaining quantities when no lines are specified', () => {
    const result = computeReturnLines([item()], []);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({
      saleItemId: 1,
      productId: 10,
      qty: 3,
      refundUsdCents: 1000,
      refundPaymentMinor: 1000,
      costUsdCents: 600,
      restock: true,
    });
    expect(result.refundUsdCents).toBe(1000);
    expect(result.refundPaymentMinor).toBe(1000);
    expect(result.fullyReturned).toBe(true);
  });

  it('allocates partial refunds by remaining value so cumulative returns equal the line net', () => {
    const first = computeReturnLines([item()], [], [{ saleItemId: 1, qty: 1, restock: true }]);
    expect(first.lines[0].refundUsdCents).toBe(333);
    expect(first.fullyReturned).toBe(false);

    const second = computeReturnLines(
      [item()],
      [prior()],
      [{ saleItemId: 1, qty: 1, restock: true }],
    );
    expect(second.lines[0].refundUsdCents).toBe(333);

    const third = computeReturnLines(
      [item()],
      [prior({ qty: 2, refundUsdCents: 666, refundPaymentMinor: 666 })],
      [{ saleItemId: 1, qty: 1, restock: true }],
    );
    expect(third.lines[0].refundUsdCents).toBe(334);
    expect(third.fullyReturned).toBe(true);
  });

  it('keeps non-restocked lines out of stock but still reverses their cost', () => {
    const result = computeReturnLines(
      [item()],
      [],
      [{ saleItemId: 1, qty: 2, restock: false }],
    );
    expect(result.lines[0].restock).toBe(false);
    expect(result.lines[0].costUsdCents).toBe(400);
    expect(result.fullyReturned).toBe(false);
  });

  it('returns only the still-returnable quantities when lines are omitted', () => {
    const fullyReturned = [prior({ qty: 3, refundUsdCents: 1000, refundPaymentMinor: 1000 })];
    const result = computeReturnLines([item()], fullyReturned);
    expect(result.lines).toEqual([]);
    expect(result.fullyReturned).toBe(true);
    expect(
      caught(() =>
        computeReturnLines([item()], fullyReturned, [
          { saleItemId: 1, qty: 1, restock: true },
        ]),
      ).code,
    ).toBe('ALREADY_REFUNDED');
  });

  it('rejects quantities above the remaining amount, duplicates and unknown lines', () => {
    expect(
      caught(() =>
        computeReturnLines([item()], [prior()], [{ saleItemId: 1, qty: 3, restock: true }]),
      ).code,
    ).toBe('RETURN_QTY_EXCEEDS');
    expect(
      caught(() =>
        computeReturnLines([item()], [], [
          { saleItemId: 1, qty: 1, restock: true },
          { saleItemId: 1, qty: 1, restock: true },
        ]),
      ).code,
    ).toBe('INVALID_RETURN_LINES');
    expect(
      caught(() =>
        computeReturnLines([item()], [], [{ saleItemId: 99, qty: 1, restock: true }]),
      ).code,
    ).toBe('INVALID_RETURN_LINES');
  });

  it('handles two sale lines for the same product independently by saleItemId', () => {
    const firstLine = item({
      id: 1,
      productId: 10,
      qty: 1,
      unitPriceUsdCents: 1000,
      netLineTotalUsdCents: 1000,
      netLineTotalMinor: 1000,
    });
    const secondLine = item({
      id: 2,
      productId: 10,
      qty: 2,
      unitPriceUsdCents: 600,
      netLineTotalUsdCents: 1200,
      netLineTotalMinor: 1200,
    });
    const result = computeReturnLines(
      [firstLine, secondLine],
      [],
      [
        { saleItemId: 1, qty: 1, restock: true },
        { saleItemId: 2, qty: 1, restock: true },
      ],
    );
    expect(result.lines.map((line) => [line.saleItemId, line.refundUsdCents])).toEqual([
      [1, 1000],
      [2, 600],
    ]);
    expect(result.fullyReturned).toBe(false);
    expect(result.refundUsdCents).toBe(1600);
  });
});

describe('cogsReversalForReturn', () => {
  it('reverses cost only when the returned item goes back into stock', () => {
    expect(cogsReversalForReturn(400, true)).toBe(400);
    expect(cogsReversalForReturn(400, false)).toBe(0);
  });
});

describe('return window', () => {
  it('parses the setting with a 14-day default and 0 = unlimited', () => {
    expect(returnWindowDays(null)).toBe(14);
    expect(returnWindowDays('30')).toBe(30);
    expect(returnWindowDays('0')).toBe(0);
    expect(returnWindowDays('abc')).toBe(14);
  });

  it('allows returns up to and including the window, blocks after it', () => {
    expect(returnWindowAllowed('2026-12-01', '2026-12-15', 14)).toBe(true);
    expect(returnWindowAllowed('2026-12-01', '2026-12-16', 14)).toBe(false);
    expect(returnWindowAllowed('2026-12-01', '2027-06-01', 0)).toBe(true);
    expect(returnWindowAllowed('2026-12-10', '2026-12-09', 14)).toBe(true);
  });
});

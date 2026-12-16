import { describe, expect, it } from 'vitest';
import {
  businessDateInTz,
  computeExpectedFromRows,
  type ShiftMathPaymentRow,
} from '../../server/api/_lib/shiftMath';

describe('businessDateInTz', () => {
  // Asia/Damascus is UTC+3 year-round (Syria dropped DST in 2022), so
  // 21:30Z is 00:30 the next local day.
  it('rolls 2026-12-09T21:30:00Z over to 2026-12-10 in Asia/Damascus', () => {
    expect(businessDateInTz(new Date('2026-12-09T21:30:00Z'), 'Asia/Damascus')).toBe(
      '2026-12-10',
    );
  });

  it('keeps 2026-12-09T10:00:00Z on 2026-12-09 in Asia/Damascus (13:00 local)', () => {
    expect(businessDateInTz(new Date('2026-12-09T10:00:00Z'), 'Asia/Damascus')).toBe(
      '2026-12-09',
    );
  });

  it('resolves the same instant to 2026-12-09 in America/New_York (05:00 local)', () => {
    expect(businessDateInTz(new Date('2026-12-09T10:00:00Z'), 'America/New_York')).toBe(
      '2026-12-09',
    );
  });

  it('flips exactly at the midnight boundary (20:59:59Z vs 21:00:00Z)', () => {
    expect(businessDateInTz(new Date('2026-12-09T20:59:59Z'), 'Asia/Damascus')).toBe(
      '2026-12-09',
    );
    expect(businessDateInTz(new Date('2026-12-09T21:00:00Z'), 'Asia/Damascus')).toBe(
      '2026-12-10',
    );
  });
});

/*
 * Reconciliation fixture: all three currencies × both methods × sale/refund.
 *
 * Floats            USD 10,000c   TL 100,000    SYP 50,000
 * Cash sales        USD  2,500c   TL 231,000    SYP 145,000
 * ShamCash sales    USD  1,200c   TL  38,500    SYP  29,000
 * Cash refunds      USD    500c   TL  31,000    SYP  15,000
 * ShamCash refunds  USD    200c   TL   5,000    SYP   3,000
 *
 * expectedCash     = float + cash sales − cash refunds
 * USD 10,000 + 2,500 −   500 = 12,000
 * TL 100,000 + 231,000 − 31,000 = 300,000
 * SYP 50,000 + 145,000 − 15,000 = 180,000
 *
 * expectedShamCash = shamcash sales − shamcash refunds
 * USD 1,200 −   200 = 1,000
 * TL  38,500 − 5,000 = 33,500
 * SYP 29,000 − 3,000 = 26,000
 */
const row = (
  method: ShiftMathPaymentRow['method'],
  currency: ShiftMathPaymentRow['currency'],
  totalDueMinor: number,
): ShiftMathPaymentRow => ({ method, currency, totalDueMinor });

describe('computeExpectedFromRows', () => {
  const fixture = {
    floats: { USD: 10000, TL: 100000, SYP: 50000 },
    sales: [
      row('cash', 'USD', 2500),
      row('shamcash', 'USD', 1200),
      row('cash', 'TL', 231000),
      row('shamcash', 'TL', 38500),
      row('cash', 'SYP', 145000),
      row('shamcash', 'SYP', 29000),
    ],
    refunds: [
      row('cash', 'USD', 500),
      row('shamcash', 'USD', 200),
      row('cash', 'TL', 31000),
      row('shamcash', 'TL', 5000),
      row('cash', 'SYP', 15000),
      row('shamcash', 'SYP', 3000),
    ],
  };

  it('keeps cash and ShamCash buckets per currency (never merged)', () => {
    expect(computeExpectedFromRows(fixture)).toEqual({
      USD: { expectedCash: 12000, expectedShamCash: 1000 },
      TL: { expectedCash: 300000, expectedShamCash: 33500 },
      SYP: { expectedCash: 180000, expectedShamCash: 26000 },
    });
  });

  it('returns the opening floats when the shift has no sales or refunds', () => {
    expect(
      computeExpectedFromRows({ floats: { USD: 12345, TL: 0, SYP: 7000 }, sales: [], refunds: [] }),
    ).toEqual({
      USD: { expectedCash: 12345, expectedShamCash: 0 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 7000, expectedShamCash: 0 },
    });
  });

  it('lets ShamCash go negative when an earlier-shift sale is refunded (no clamp)', () => {
    expect(
      computeExpectedFromRows({
        floats: { USD: 0, TL: 0, SYP: 0 },
        sales: [],
        refunds: [row('shamcash', 'USD', 1500)],
      }),
    ).toEqual({
      USD: { expectedCash: 0, expectedShamCash: -1500 },
      TL: { expectedCash: 0, expectedShamCash: 0 },
      SYP: { expectedCash: 0, expectedShamCash: 0 },
    });
  });

  it('deducts cash and ShamCash expenses from the matching currency buckets', () => {
    expect(
      computeExpectedFromRows({
        floats: { USD: 10000, TL: 100000, SYP: 50000 },
        sales: [
          row('cash', 'USD', 2500),
          row('shamcash', 'USD', 1200),
          row('cash', 'TL', 231000),
        ],
        refunds: [row('cash', 'USD', 500)],
        expenses: [
          row('cash', 'USD', 1500),
          row('shamcash', 'USD', 200),
          row('cash', 'TL', 31000),
          row('shamcash', 'SYP', 3000),
        ],
      }),
    ).toEqual({
      USD: { expectedCash: 10500, expectedShamCash: 1000 },
      TL: { expectedCash: 300000, expectedShamCash: 0 },
      SYP: { expectedCash: 50000, expectedShamCash: -3000 },
    })
  })

  it('rejects an unknown currency instead of silently dropping the row', () => {
    expect(() =>
      computeExpectedFromRows({
        floats: { USD: 0, TL: 0, SYP: 0 },
        sales: [row('cash', 'EUR' as never, 100)],
        refunds: [],
      }),
    ).toThrow(/Unknown currency/);
  });
});

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildDailyLedger,
  buildSalesSeries,
  computeCategoryBreakdown,
  computeHourly,
  computePaymentBreakdown,
  computeTopProducts,
  effectiveLowStockThreshold,
  roundDiv,
  stockStatus,
  summarizeLedger,
  type OverviewRefundItemRow,
  type OverviewRefundRow,
  type OverviewSaleLineRow,
  type OverviewSalePaymentRow,
  type OverviewSaleRow,
  type ProductCategoryInfo,
} from '../../server/api/reports';

describe('effective low-stock threshold', () => {
  it('prefers per-product threshold, then reorder point, then global', () => {
    expect(effectiveLowStockThreshold(4, 10, 2)).toBe(4);
    expect(effectiveLowStockThreshold(null, 10, 2)).toBe(10);
    expect(effectiveLowStockThreshold(null, 0, 2)).toBe(2);
    expect(effectiveLowStockThreshold(null, 0, 0)).toBe(0);
  });

  it('preserves legacy stock status behavior with threshold 0', () => {
    expect(stockStatus(5, 0)).toBe('in');
    expect(stockStatus(0, 0)).toBe('out');
    expect(stockStatus(2, 3)).toBe('low');
    expect(stockStatus(3, 3)).toBe('low');
    expect(stockStatus(4, 3)).toBe('in');
    expect(stockStatus(-1, 3)).toBe('out');
  });
});

describe('roundDiv', () => {
  it('rounds half up on magnitude', () => {
    expect(roundDiv(5, 2)).toBe(3);
    expect(roundDiv(-5, 2)).toBe(-3);
    expect(roundDiv(4, 3)).toBe(1);
    expect(roundDiv(5, 0)).toBe(0);
  });
});

const sale = (over: Partial<OverviewSaleRow> = {}): OverviewSaleRow => ({
  id: 1,
  businessDate: '2026-01-10',
  createdAt: '2026-01-10T09:00:00Z',
  netUsdCents: 10000,
  taxUsdCents: 1000,
  discountUsdCents: 500,
  paymentMethod: 'cash',
  ...over,
});

const saleLine = (over: Partial<OverviewSaleLineRow> = {}): OverviewSaleLineRow => ({
  saleId: 1,
  businessDate: '2026-01-10',
  productId: 7,
  sku: 'P-007',
  nameEn: 'Coffee',
  nameAr: 'قهوة',
  baseQty: 2,
  unitCostUsdCents: 3000,
  netLineTotalUsdCents: 10000,
  netExTaxUsdCents: 9000,
  taxUsdCents: 1000,
  ...over,
});

const refund = (over: Partial<OverviewRefundRow> = {}): OverviewRefundRow => ({
  id: 1,
  businessDate: '2026-01-11',
  createdAt: '2026-01-11T10:00:00Z',
  netUsdCents: 5000,
  taxUsdCents: 500,
  paymentMethod: 'cash',
  refundMethod: 'card',
  ...over,
});

const refundItem = (over: Partial<OverviewRefundItemRow> = {}): OverviewRefundItemRow => ({
  refundId: 1,
  businessDate: '2026-01-11',
  productId: 7,
  sku: 'P-007',
  nameEn: 'Coffee',
  nameAr: 'قهوة',
  qty: 1,
  refundUsdCents: 5000,
  taxUsdCents: 500,
  costUsdCents: 3000,
  restock: true,
  ...over,
});

describe('buildDailyLedger + summarizeLedger', () => {
  it('computes the API.md period stats formulas', () => {
    const ledger = buildDailyLedger(
      [sale()],
      [saleLine()],
      [refund()],
      [refundItem()],
      [{ businessDate: '2026-01-11', amountUsdCents: 1000 }],
    );
    const summary = summarizeLedger(ledger);
    expect(summary).toEqual({
      revenue: 5000,
      grossSales: 10000,
      refunds: 5000,
      orders: 1,
      avgOrder: 5000,
      cogs: 3000,
      tax: 500,
      expenses: 1000,
      discounts: 500,
      itemsSold: 1,
      // subtotal = revenue - tax = 4500; profit = 4500 - 3000 - 1000 = 500
      subtotal: 4500,
      profit: 500,
      // roundDiv(500 * 10000, 4500) = 1111
      marginBp: 1111,
    });
  });

  it('does not reverse COGS for non-restocked refund lines', () => {
    const ledger = buildDailyLedger(
      [sale()],
      [saleLine()],
      [refund()],
      [refundItem({ restock: false })],
      [],
    );
    const summary = summarizeLedger(ledger);
    expect(summary.cogs).toBe(6000);
    expect(summary.profit).toBe(4500 - 6000);
  });

  it('matches legacy net-based behavior when tax is 0', () => {
    const ledger = buildDailyLedger(
      [sale({ netUsdCents: 4000, taxUsdCents: 0 })],
      [saleLine({ netLineTotalUsdCents: 4000, netExTaxUsdCents: null, taxUsdCents: 0, baseQty: 2, unitCostUsdCents: 500 })],
      [refund({ netUsdCents: 4000, taxUsdCents: 0, refundMethod: null })],
      [refundItem({ refundUsdCents: 4000, taxUsdCents: 0, costUsdCents: 1000, qty: 2 })],
      [],
    );
    const summary = summarizeLedger(ledger);
    expect(summary.grossSales).toBe(4000);
    expect(summary.refunds).toBe(4000);
    expect(summary.revenue).toBe(0);
    expect(summary.tax).toBe(0);
    expect(summary.subtotal).toBe(0);
    expect(summary.cogs).toBe(0);
    expect(summary.profit).toBe(0);
    expect(summary.marginBp).toBe(0);
    expect(summary.itemsSold).toBe(0);
  });
});

describe('buildSalesSeries', () => {
  it('emits one zero-filled point per calendar day with per-day profit', () => {
    const ledger = buildDailyLedger(
      [sale()],
      [saleLine()],
      [],
      [],
      [{ businessDate: '2026-01-10', amountUsdCents: 500 }],
    );
    const series = buildSalesSeries('2026-01-09', '2026-01-11', ledger);
    expect(series).toEqual([
      { date: '2026-01-09', revenue: 0, profit: 0, orders: 0 },
      // 10000 - 1000 - 6000 - 500 = 2500
      { date: '2026-01-10', revenue: 10000, profit: 2500, orders: 1 },
      { date: '2026-01-11', revenue: 0, profit: 0, orders: 0 },
    ]);
  });
});

describe('computeTopProducts', () => {
  it('nets refunds ex-tax and sorts by revenue', () => {
    const lines = [
      saleLine(),
      saleLine({
        saleId: 2,
        productId: 8,
        sku: 'P-008',
        nameEn: 'Tea',
        nameAr: 'شاي',
        baseQty: 1,
        unitCostUsdCents: 100,
        netLineTotalUsdCents: 12000,
        netExTaxUsdCents: 11000,
        taxUsdCents: 1000,
      }),
    ];
    const items = [refundItem({ productId: 7, qty: 1, refundUsdCents: 5000, taxUsdCents: 500 })];
    const top = computeTopProducts(lines, items, 8);
    expect(top).toEqual([
      { productId: 8, nameEn: 'Tea', nameAr: 'شاي', sku: 'P-008', qty: 1, revenue: 11000 },
      { productId: 7, nameEn: 'Coffee', nameAr: 'قهوة', sku: 'P-007', qty: 1, revenue: 4500 },
    ]);
    expect(computeTopProducts(lines, items, 1)).toHaveLength(1);
  });
});

describe('computeCategoryBreakdown', () => {
  it('groups by current category with uncategorized fallback and shares', () => {
    const categories = new Map<number, ProductCategoryInfo | null>([
      [7, { categoryId: 1, nameEn: 'Beverages', nameAr: 'مشروبات', color: '#2B7A9B' }],
      [8, null],
    ]);
    const lines = [
      saleLine(),
      saleLine({
        saleId: 2,
        productId: 8,
        sku: 'P-008',
        nameEn: 'Tea',
        nameAr: 'شاي',
        baseQty: 1,
        netLineTotalUsdCents: 3000,
        netExTaxUsdCents: 3000,
        taxUsdCents: 0,
      }),
    ];
    const slices = computeCategoryBreakdown(lines, [], categories);
    // Beverages 9000, uncategorized 3000; total positive 12000.
    expect(slices[0]).toEqual({
      categoryId: 1,
      nameEn: 'Beverages',
      nameAr: 'مشروبات',
      color: '#2B7A9B',
      revenue: 9000,
      share: 0.75,
    });
    expect(slices[1]).toEqual({
      categoryId: null,
      nameEn: 'غير مصنف',
      nameAr: 'غير مصنف',
      color: '#94A3B8',
      revenue: 3000,
      share: 0.25,
    });
  });
});

describe('computePaymentBreakdown', () => {
  it('uses sale_payments rows, legacy fallback, and subtracts refunds by method', () => {
    const sales = [
      sale({ id: 1, netUsdCents: 10000, paymentMethod: 'cash' }),
      sale({ id: 2, netUsdCents: 4000, paymentMethod: 'shamcash' }),
    ];
    const payments: OverviewSalePaymentRow[] = [
      { saleId: 1, method: 'cash', usdCents: 6000 },
      { saleId: 1, method: 'card', usdCents: 4000 },
    ];
    const refunds = [
      refund({ id: 1, netUsdCents: 1500, paymentMethod: 'cash', refundMethod: 'card' }),
      refund({ id: 2, netUsdCents: 0, paymentMethod: 'shamcash', refundMethod: null }),
    ];
    const slices = computePaymentBreakdown(sales, payments, refunds);
    expect(slices).toEqual([
      { method: 'cash', amount: 6000, count: 1 },
      { method: 'shamcash', amount: 4000, count: 1 },
      { method: 'card', amount: 2500, count: 1 },
    ]);
  });
});

describe('computeHourly', () => {
  it('buckets by local hour of created_at and subtracts refunds revenue', () => {
    const sales = [
      sale({
        id: 1,
        createdAt: '2026-01-10T05:30:00Z',
        netUsdCents: 700,
      }),
      sale({
        id: 2,
        createdAt: '2026-01-10T05:45:00Z',
        netUsdCents: 300,
      }),
    ];
    const refunds = [
      refund({
        id: 1,
        createdAt: '2026-01-10T05:50:00Z',
        netUsdCents: 200,
        refundMethod: 'cash',
      }),
    ];
    const utc = computeHourly(sales, refunds, 'UTC');
    expect(utc).toHaveLength(24);
    expect(utc[5]).toEqual({ hour: 5, orders: 2, revenue: 800 });
    expect(utc[0]).toEqual({ hour: 0, orders: 0, revenue: 0 });

    // Asia/Damascus is UTC+3 in January.
    const damascus = computeHourly(sales, refunds, 'Asia/Damascus');
    expect(damascus[8]).toEqual({ hour: 8, orders: 2, revenue: 800 });
  });
});

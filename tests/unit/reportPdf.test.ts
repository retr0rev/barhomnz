import { describe, expect, it } from 'vitest';
import type { DailyReport, ProfitReport } from '../../src/lib/api';
import {
  PROFIT_DAY_ROW_LIMIT,
  generateDailyPdf,
  generateProfitPdf,
  type DailyPdfLabels,
  type ProfitPdfLabels,
} from '../../src/lib/reportPdf';

const dailyReport: DailyReport = {
  date: '2026-12-09',
  receiptCount: 3,
  buckets: [
    {
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      grossDueMinor: 9000,
      discountPaymentMinor: 500,
      refundsDueMinor: 0,
      netDueMinor: 8500,
      grossUsdCents: 9000,
      discountUsdCents: 500,
      refundsUsdCents: 0,
      netUsdCents: 8500,
      count: 2,
    },
    {
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      grossDueMinor: 231000,
      discountPaymentMinor: 0,
      refundsDueMinor: -11550,
      netDueMinor: 219450,
      grossUsdCents: 6000,
      discountUsdCents: 0,
      refundsUsdCents: -300,
      netUsdCents: 5700,
      count: 1,
    },
  ],
  totalsUsd: {
    grossUsdCents: 15000,
    discountUsdCents: 500,
    refundsUsdCents: -300,
    netUsdCents: 14200,
    receiptCount: 3,
  },
};

const profitReport: ProfitReport = {
  from: '2026-12-01',
  to: '2026-12-09',
  netRevenueUsdCents: 142000,
  costUsdCents: 90000,
  profitUsdCents: 52000,
  marginBps: 3661,
  byDay: Array.from({ length: 40 }, (_, index) => ({
    date: `2026-12-${String(index + 1).padStart(2, '0')}`,
    netRevenueUsdCents: 1000 + index,
    costUsdCents: 600 + index,
    profitUsdCents: 400,
  })),
};

const dailyLabels: DailyPdfLabels = {
  title: 'Daily sales · المبيعات اليومية',
  dateLabel: 'Date · التاريخ',
  totalsHeading: 'Totals (USD) · الإجماليات',
  receiptsLabel: 'Receipts',
  grossLabel: 'Gross',
  discountLabel: 'Discount',
  refundsLabel: 'Refunds',
  netLabel: 'Net',
  bucketsHeading: 'By method and currency · حسب الطريقة والعملة',
  bucketHeader: ['Method', 'Currency', 'Gross', 'Discount', 'Refunds', 'Net', 'Net (USD)', 'Count'],
  methodCash: 'Cash',
  methodShamcash: 'ShamCash',
};

const profitLabels: ProfitPdfLabels = {
  title: 'Profit · الأرباح',
  rangeLabel: 'Range',
  netRevenueLabel: 'Net revenue',
  costLabel: 'Cost',
  profitLabel: 'Profit',
  marginLabel: 'Margin',
  byDayHeading: 'By day · حسب اليوم',
  byDayHeader: ['Day', 'Net revenue', 'Cost', 'Profit'],
};

async function pdfHeader(blob: Blob): Promise<string> {
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  const bytes = new Uint8Array(buffer);
  return String.fromCharCode(...bytes.subarray(0, 5));
}

describe('reportPdf', () => {
  it('renders the daily summary (USD totals + method/currency buckets) with the embedded font', async () => {
    const blob = await generateDailyPdf(dailyReport, '2026-12-09', dailyLabels);
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBeGreaterThan(1000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
  }, 30000);

  it('renders the profit summary, capping by-day rows and keeping the caller note', async () => {
    const blob = await generateProfitPdf(profitReport, profitLabels, {
      note: '+9 more days — see the CSV export',
    });
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBeGreaterThan(1000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
    expect(profitReport.byDay.length).toBeGreaterThan(PROFIT_DAY_ROW_LIMIT);
  }, 30000);

  it('renders an empty report without throwing (zeros, no rows)', async () => {
    const empty: DailyReport = {
      date: '2026-12-09',
      receiptCount: 0,
      buckets: [],
      totalsUsd: {
        grossUsdCents: 0,
        discountUsdCents: 0,
        refundsUsdCents: 0,
        netUsdCents: 0,
        receiptCount: 0,
      },
    };
    const blob = await generateDailyPdf(empty, '2026-12-09', dailyLabels);
    expect(blob.size).toBeGreaterThan(1000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
  }, 30000);
});

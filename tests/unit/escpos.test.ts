// @vitest-environment node
import { describe, expect, it } from 'vitest';
import iconv from 'iconv-lite';
import {
  buildReceiptEscPos,
  buildShiftReportEscPos,
  buildTestReceiptEscPos,
  cutBytes,
  drawerKickBytes,
  encodeEscPosText,
  formatEscPosAmount,
  initBytes,
  shapeArabic,
  type EscPosShiftReport,
  type EscPosShop,
  type ReceiptSaleData,
} from '../../server/print/escpos';

const ESC_INIT = [0x1b, 0x40];
const ESC_CODEPAGE_22 = [0x1b, 0x74, 22];
const ESC_ALIGN = [0x1b, 0x61];
const ESC_BOLD = [0x1b, 0x45];
const CUT = [0x1d, 0x56, 0x66, 0x00];
const KICK = [0x1b, 0x70, 0x00, 0x19, 0xfa];

function hasSeq(buf: Buffer, seq: number[]): boolean {
  outer: for (let index = 0; index <= buf.length - seq.length; index += 1) {
    for (let offset = 0; offset < seq.length; offset += 1) {
      if (buf[index + offset] !== seq[offset]) continue outer;
    }
    return true;
  }
  return false;
}

function startsWithSeq(buf: Buffer, seq: number[]): boolean {
  if (buf.length < seq.length) return false;
  return seq.every((byte, index) => buf[index] === byte);
}

function endsWithSeq(buf: Buffer, seq: number[]): boolean {
  if (buf.length < seq.length) return false;
  const offset = buf.length - seq.length;
  return seq.every((byte, index) => buf[offset + index] === byte);
}

const shop: EscPosShop = {
  nameAr: 'برهومنز',
  nameEn: 'Barhomnz',
  tagline: 'كل ما تحتاجه',
  address: 'إدلب، عبارة البلور',
  phone: '0999123456',
  taxNumber: 'TAX-123',
  footer: 'شكراً لتعاملكم معنا',
};

describe('escpos control bytes and encoding', () => {
  it('exposes the drawer kick, cut and init byte sequences', () => {
    expect([...drawerKickBytes()]).toEqual(KICK);
    expect([...cutBytes()]).toEqual(CUT);

    const cp1256Init = initBytes();
    expect([...cp1256Init]).toEqual([...ESC_INIT, ...ESC_CODEPAGE_22]);
    expect([...initBytes({ encoding: 'cp1256', codepage: 17 })]).toEqual([
      0x1b, 0x40, 0x1b, 0x74, 17,
    ]);

    const utf8Init = initBytes({ encoding: 'utf8' });
    expect([...utf8Init]).toEqual(ESC_INIT);
    expect(hasSeq(utf8Init, [0x1b, 0x74])).toBe(false);
  });

  it('shapes Arabic to presentation forms and produces non-empty text', () => {
    const shaped = shapeArabic('مرحبا');
    expect(shaped.length).toBeGreaterThan(0);
    expect(shaped).not.toBe('مرحبا');

    const cp1256 = encodeEscPosText('مرحبا', { encoding: 'cp1256' });
    expect(cp1256.length).toBeGreaterThan(0);
    const decoded = iconv.decode(cp1256, 'cp1256');
    expect(decoded).toMatch(/[\u0600-\u06FF]/);
    expect(decoded).not.toContain('?');

    const utf8 = encodeEscPosText('مرحبا', { encoding: 'utf8' });
    expect(utf8.length).toBeGreaterThan(0);
    expect(utf8.equals(cp1256)).toBe(false);
    expect(utf8.toString('utf8')).toMatch(/[\uFE70-\uFEFF\u0600-\u06FF]/);
  });

  it('formats minor amounts with cp1256-safe currency labels', () => {
    expect(formatEscPosAmount(1250, 'USD')).toBe('$12.50');
    expect(formatEscPosAmount(1250, 'TL')).toBe('TL 12.50');
    expect(formatEscPosAmount(1250, 'SYP')).toBe('SYP 1,250');
    expect(formatEscPosAmount(-100, 'USD')).toBe('-$1.00');
    expect(formatEscPosAmount(0, 'TL')).toBe('TL 0.00');
  });
});

describe('buildTestReceiptEscPos', () => {
  it('builds a cp1256 test receipt with init, codepage, header and cut', () => {
    const bytes = buildTestReceiptEscPos(shop);
    expect(startsWithSeq(bytes, ESC_INIT)).toBe(true);
    expect(hasSeq(bytes, ESC_CODEPAGE_22)).toBe(true);
    expect(hasSeq(bytes, ESC_ALIGN)).toBe(true);
    expect(hasSeq(bytes, ESC_BOLD)).toBe(true);
    expect(endsWithSeq(bytes, CUT)).toBe(true);
    expect(hasSeq(bytes, KICK)).toBe(false);

    const decoded = iconv.decode(bytes, 'cp1256');
    expect(decoded).toContain('Barhomnz');
    expect(decoded).toContain('Test Receipt');
    expect(decoded).toContain('Printer is working');
    expect(decoded).toContain('TAX-123');
    expect(decoded).toContain('0999123456');
    expect(decoded).toMatch(/[\u0600-\u06FF]/);
    expect(decoded).not.toContain('?');
  });

  it('builds a utf8 test receipt without ESC t and with UTF-8 Arabic bytes', () => {
    const bytes = buildTestReceiptEscPos(shop, { encoding: 'utf8', cols: 48 });
    expect(startsWithSeq(bytes, ESC_INIT)).toBe(true);
    expect(hasSeq(bytes, [0x1b, 0x74])).toBe(false);
    expect(endsWithSeq(bytes, CUT)).toBe(true);

    const text = bytes.toString('utf8');
    expect(text).toContain('Test Receipt');
    expect(text).toContain('48 cols');
    expect(text).toContain('utf8');
    expect(text).toMatch(/[\uFE70-\uFEFF\u0600-\u06FF]/);

    const cp1256 = buildTestReceiptEscPos(shop);
    expect(bytes.equals(cp1256)).toBe(false);
  });

  it('appends the drawer kick only when requested', () => {
    const withKick = buildTestReceiptEscPos(shop, { openDrawer: true });
    expect(hasSeq(withKick, KICK)).toBe(true);
    expect(endsWithSeq(withKick, CUT)).toBe(true);
    const kickIndex = withKick.indexOf(Buffer.from(KICK));
    const cutIndex = withKick.indexOf(Buffer.from(CUT));
    expect(kickIndex).toBeGreaterThan(0);
    expect(cutIndex).toBeGreaterThan(kickIndex);
  });
});

const saleData: ReceiptSaleData = {
  receiptNo: 'BH-20261219-7',
  businessDate: '2026-12-19',
  businessTime: '14:30',
  currency: 'TL',
  exchangeRate: '35.0',
  convertedSubtotalMinor: 27000,
  discountPaymentMinor: 2000,
  promoDiscountPaymentMinor: 1000,
  promoNote: 'عرض الخير',
  taxPaymentMinor: 0,
  totalDueMinor: 25000,
  netUsdCents: 1250,
  usdEquivalentMinor: 1250,
  seller: 'Ali',
  note: 'Test note',
  footer: 'Thanks for shopping',
  items: [
    {
      nameAr: null,
      nameEn: 'Test Widget',
      sku: 'SKU-1',
      qty: 2,
      unit: 'piece',
      unitPriceMinor: 13500,
      lineTotalMinor: 27000,
      promoDiscountMinor: 1000,
    },
    {
      nameAr: 'منتج تجريبي',
      nameEn: 'Arabic Item',
      sku: 'SKU-2',
      qty: 1,
      unit: 'piece',
      unitPriceMinor: 0,
      lineTotalMinor: 0,
    },
  ],
  payments: [
    {
      method: 'cash',
      currency: 'TL',
      amountMinor: 15000,
      tenderedMinor: 20000,
      changeMinor: 5000,
      appliedInvoiceMinor: 15000,
    },
    {
      method: 'card',
      currency: 'USD',
      amountMinor: 1000,
      appliedInvoiceMinor: 10000,
    },
  ],
};

describe('buildReceiptEscPos', () => {
  it('includes header, meta, items, totals, USD equivalent, payments, note and footer', () => {
    const bytes = buildReceiptEscPos(saleData, shop);
    expect(startsWithSeq(bytes, ESC_INIT)).toBe(true);
    expect(hasSeq(bytes, ESC_CODEPAGE_22)).toBe(true);
    expect(endsWithSeq(bytes, CUT)).toBe(true);

    const decoded = iconv.decode(bytes, 'cp1256');
    expect(decoded).toContain('Barhomnz');
    expect(decoded).toContain('TAX-123');
    expect(decoded).toContain('BH-20261219-7');
    expect(decoded).toContain('2026-12-19 14:30');
    expect(decoded).toContain('Ali');
    expect(decoded).toContain('Test Widget');
    expect(decoded).toContain('2 piece × TL 135.00');
    expect(decoded).toContain('TL 270.00');
    expect(decoded).toContain('TL 20.00'); // discount
    expect(decoded).toContain('TL 10.00'); // promo discount
    expect(decoded).toContain('TL 250.00'); // total
    expect(decoded).toContain('$12.50'); // USD equivalent
    expect(decoded).toContain('1 USD = 35.0 TL');
    expect(decoded).toContain('TL 150.00'); // cash row
    expect(decoded).toContain('TL 50.00'); // change
    expect(decoded).toContain('USD'); // cross-currency row
    expect(decoded).toContain('$10.00'); // invoice share of USD card row
    expect(decoded).toContain('Test note');
    expect(decoded).toContain('Thanks for shopping');
    expect(decoded).toMatch(/[\u0600-\u06FF]/);
    expect(decoded).not.toContain('?');
  });

  it('supports utf8, optional QR hint and drawer kick', () => {
    const plain = buildReceiptEscPos(saleData, shop, { encoding: 'utf8' });
    expect(hasSeq(plain, [0x1b, 0x74])).toBe(false);
    const text = plain.toString('utf8');
    expect(text).toContain('BH-20261219-7');
    expect(text).toContain('Test Widget');
    expect(text).toContain('Thanks for shopping');
    expect(text).not.toContain('QR: BH|');
    expect(hasSeq(plain, KICK)).toBe(false);

    const withExtras = buildReceiptEscPos(saleData, shop, {
      showQr: true,
      openDrawer: true,
    });
    const decoded = iconv.decode(withExtras, 'cp1256');
    expect(decoded).toContain('QR: BH|BH-20261219-7|2026-12-19|TL|');
    expect(decoded).toContain('Barhomnz');
    expect(hasSeq(withExtras, KICK)).toBe(true);
    expect(endsWithSeq(withExtras, CUT)).toBe(true);
  });
});

const report: EscPosShiftReport = {
  kind: 'z',
  shift: {
    id: 3,
    businessDate: '2026-12-19',
    status: 'closed',
    openedAt: '2026-12-19T08:00:00Z',
    openedBy: 'Ali',
    closedAt: '2026-12-19T20:00:00Z',
    closedBy: 'Omar',
    notes: 'All good',
  },
  generatedAt: '2026-12-19T20:05:00Z',
  totals: {
    salesCount: 4,
    grossSalesUsdCents: 10000,
    discountsUsdCents: 500,
    refundsUsdCents: 1000,
    expensesUsdCents: 200,
    netSalesUsdCents: 8500,
    promoDiscountsUsdCents: 100,
  },
  paymentTotals: [
    { method: 'cash', currency: 'USD', amountMinor: 8000, count: 3 },
    { method: 'shamcash', currency: 'TL', amountMinor: 50000, count: 1 },
  ],
  cashMovements: {
    payIn: { USD: 1000, TL: 0, SYP: 0 },
    payOut: { USD: 200, TL: 0, SYP: 0 },
    drop: { USD: 5000, TL: 0, SYP: 0 },
    noSaleCount: 2,
  },
  opening: { USD: 5000, TL: 10000, SYP: 0 },
  expected: {
    USD: { cash: 8800, shamcash: 0 },
    TL: { cash: 10000, shamcash: 50000 },
    SYP: { cash: 0, shamcash: 0 },
  },
  counted: {
    USD: { cash: 8700, shamcash: 0 },
    TL: { cash: 10000, shamcash: 50000 },
    SYP: { cash: 0, shamcash: 0 },
  },
  variance: {
    USD: { cash: -100, shamcash: 0 },
    TL: { cash: 0, shamcash: 0 },
    SYP: { cash: 0, shamcash: 0 },
  },
  notes: 'All good',
  text: 'تقرير إغلاق الصندوق (Z)\nرقم الوردية: 3',
};

describe('buildShiftReportEscPos', () => {
  it('prints the Z report sections, totals, movements, variance and text content', () => {
    const bytes = buildShiftReportEscPos(report, shop);
    expect(startsWithSeq(bytes, ESC_INIT)).toBe(true);
    expect(endsWithSeq(bytes, CUT)).toBe(true);
    const decoded = iconv.decode(bytes, 'cp1256');
    expect(decoded).toContain('(Z)');
    expect(decoded).toContain('Barhomnz');
    expect(decoded).toContain('3'); // shift id
    expect(decoded).toContain('Ali');
    expect(decoded).toContain('Omar');
    expect(decoded).toContain('$100.00'); // gross
    expect(decoded).toContain('$85.00'); // net
    expect(decoded).toContain('$10.00'); // refunds
    expect(decoded).toContain('$80.00'); // cash payment total
    expect(decoded).toContain('TL 500.00'); // shamcash TL payment total
    expect(decoded).toContain('$50.00'); // opening
    expect(decoded).toContain('$88.00'); // expected
    expect(decoded).toContain('$87.00'); // counted
    expect(decoded).toContain('-$1.00'); // variance
    expect(decoded).toContain('All good');
    expect(decoded).toMatch(/[\u0600-\u06FF]/);
    expect(decoded).not.toContain('?');
  });

  it('prints an X title and omits counted/variance when not closed', () => {
    const xReport: EscPosShiftReport = {
      ...report,
      kind: 'x',
      shift: {
        id: 3,
        businessDate: '2026-12-19',
        status: 'open',
        openedAt: '2026-12-19T08:00:00Z',
        openedBy: 'Ali',
      },
      counted: null,
      variance: null,
      notes: null,
    };
    const decoded = iconv.decode(buildShiftReportEscPos(xReport, shop), 'cp1256');
    expect(decoded).toContain('(X)');
    expect(decoded).not.toContain('$87.00');
    expect(decoded).not.toContain('-$1.00');
  });
});

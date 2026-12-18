import { describe, expect, it, vi } from 'vitest';
import { printReceipt, receiptHtml } from '../../src/lib/receipt';
import { generateReceiptPdf } from '../../src/lib/pdf';
import type { ReceiptDto } from '../../shared/types';

/**
 * Receipt fixtures (Task 13). The TL/ShamCash fixture reuses the Task 2
 * vector (rate "38.50": $60.00 subtotal -> 2310.00 TL, -192.50 TL
 * discount -> 2117.50 TL due, ShamCash no. "0012345" keeps leading zeros).
 */
const usdCashFixture: ReceiptDto = {
  shopNameEn: 'Barhomnz',
  shopNameAr: 'برهومنز',
  shopPhone: '+963 912 000 000',
  shopAddress: 'دمشق، سوريا',
  receiptNo: 'R-2001',
  businessDate: '2026-12-09',
  createdAt: '2026-12-09T14:30:00.000Z',
  currency: 'USD',
  paymentMethod: 'cash',
  items: [
    {
      nameEn: 'Cotton Towel',
      nameAr: 'منشفة قطنية',
      sku: 'AB-12',
      qty: 2,
      lineTotalMinor: 3000,
    },
  ],
  subtotalUsdCents: 3000,
  convertedSubtotalMinor: 3000,
  discountPaymentMinor: 0,
  totalDueMinor: 3000,
  rateUnitsPerUsd: null,
  tenderedMinor: 5000,
  changeMinor: 2000,
  shamcashReceiptNo: null,
};

const tlShamcashFixture: ReceiptDto = {
  shopNameEn: 'Barhomnz',
  shopNameAr: 'برهومنز',
  shopPhone: '+963 912 000 000',
  shopAddress: 'دمشق، سوريا',
  receiptNo: 'R-1001',
  businessDate: '2026-12-09',
  createdAt: '2026-12-09T14:30:00.000Z',
  currency: 'TL',
  paymentMethod: 'shamcash',
  items: [
    {
      nameEn: 'Large Cotton Towel',
      nameAr: 'منشفة قطنية كبيرة',
      sku: 'AB-12',
      qty: 2,
      lineTotalMinor: 101550,
    },
    {
      nameEn: 'Assorted Household Tools',
      nameAr: 'أدوات منزلية متنوعة',
      sku: 'HH-77',
      qty: 1,
      lineTotalMinor: 110200,
    },
  ],
  subtotalUsdCents: 6000,
  convertedSubtotalMinor: 231000,
  discountPaymentMinor: 19250,
  totalDueMinor: 211750,
  rateUnitsPerUsd: '38.50',
  tenderedMinor: null,
  changeMinor: null,
  shamcashReceiptNo: '0012345',
};

async function pdfHeader(blob: Blob): Promise<string> {
  // Same FileReader read-back as pdf.test.ts (jsdom Blob has no arrayBuffer).
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  const bytes = new Uint8Array(buffer);
  return String.fromCharCode(...bytes.subarray(0, 5));
}

describe('receiptHtml', () => {
  it('renders an Arabic receipt by default (80mm, RTL, Arabic labels, day-first date)', () => {
    const html = receiptHtml(usdCashFixture);
    expect(html).toContain('@page { size: 80mm auto; margin: 0 }');
    expect(html).toContain('برهومنز');
    expect(html).toContain('Barhomnz');
    expect(html).toContain('+963 912 000 000');
    expect(html).toContain('دمشق، سوريا');
    expect(html).toContain('R-2001');
    expect(html).toContain('09/12/2026');
    expect(html).toContain('14:30');
    // Item: AR primary, EN secondary, SKU x qty, formatted line total.
    expect(html).toContain('منشفة قطنية');
    expect(html).toContain('Cotton Towel');
    expect(html).toContain('AB-12 × 2');
    expect(html).toContain('30.00 USD');
    expect(html).toContain('الإجمالي المستحق');
    expect(html).toContain('الأصناف');
    expect(html).toContain('شكراً لزيارتكم');
    expect(html).toContain('Thank you');
    expect(html).toContain('نقطة البيع والمخزون');
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).not.toContain('TOTAL DUE');
  });

  it('renders the English variant when asked (labels switch, layout stays 80mm)', () => {
    const html = receiptHtml(usdCashFixture, { lang: 'en' });
    expect(html).toContain('lang="en"');
    expect(html).toContain('dir="ltr"');
    expect(html).toContain('TOTAL DUE');
    expect(html).toContain('ITEMS');
    expect(html).toContain('POS &amp; Inventory');
    expect(html).toContain('09/12/2026');
    expect(html).not.toContain('الإجمالي المستحق');
  });

  it('labels the seller as البائع instead of الكاشير', () => {
    const html = receiptHtml({ ...usdCashFixture, cashier: 'سارة' });
    expect(html).toContain('البائع: سارة');
    expect(html).not.toContain('الكاشير');
  });

  it('omits the discount row when the discount is zero and shows it when > 0', () => {
    const noDiscount = receiptHtml(usdCashFixture);
    expect(noDiscount).not.toContain('الخصم');
    expect(noDiscount).not.toContain('Discount');

    const withDiscount = receiptHtml(tlShamcashFixture);
    expect(withDiscount).toContain('الخصم');
    expect(withDiscount).toContain('-192.50 TL');
  });

  it('shows the rate line + USD echo only for non-USD receipts', () => {
    const usd = receiptHtml(usdCashFixture);
    expect(usd).not.toContain('1 USD =');
    expect(usd).not.toContain('38.50');

    const tl = receiptHtml(tlShamcashFixture);
    expect(tl).toContain('1 USD = 38.50 TL');
    expect(tl).toContain('60.00 USD');
  });

  it('shows the ShamCash receipt number (zeros preserved) iff method is shamcash', () => {
    const shamcash = receiptHtml(tlShamcashFixture);
    expect(shamcash).toContain('شام كاش');
    expect(shamcash).toContain('0012345');
    expect(shamcash).not.toContain('ShamCash');

    const cash = receiptHtml(usdCashFixture);
    expect(cash).toContain('نقداً');
    expect(cash).not.toContain('شام كاش');
    expect(cash).not.toContain('0012345');

    // English mode keeps the English names.
    expect(receiptHtml(tlShamcashFixture, { lang: 'en' })).toContain('ShamCash');
  });

  it('shows tendered/change rows iff they are provided', () => {
    const withTender = receiptHtml(usdCashFixture);
    expect(withTender).toContain('المدفوع');
    expect(withTender).toContain('50.00 USD');
    expect(withTender).toContain('الباقي');
    expect(withTender).toContain('20.00 USD');

    const cashWithoutTender = receiptHtml({
      ...usdCashFixture,
      tenderedMinor: null,
      changeMinor: null,
    });
    expect(cashWithoutTender).not.toContain('المدفوع');
    expect(cashWithoutTender).not.toContain('الباقي');

    const shamcash = receiptHtml(tlShamcashFixture);
    expect(shamcash).not.toContain('المدفوع');
    expect(shamcash).not.toContain('الباقي');
  });

  it('renders the refund header for kind="refund" (and dto.isRefund), with original ref', () => {
    const byKind = receiptHtml(usdCashFixture, {
      kind: 'refund',
      originalReceiptNo: 'R-1999',
    });
    expect(byKind).toContain('استرداد');
    expect(byKind).toContain('R-1999');
    expect(byKind).not.toContain('REFUND');

    const byFlag = receiptHtml({ ...usdCashFixture, isRefund: true });
    expect(byFlag).toContain('استرداد');

    expect(receiptHtml(usdCashFixture, { kind: 'refund', lang: 'en' })).toContain('REFUND');

    const sale = receiptHtml(usdCashFixture);
    expect(sale).not.toContain('استرداد');
    expect(sale).not.toContain('REFUND');
  });

  it('prefers the frozen snake_case dto.shop fields and falls back to settings defaults', () => {
    const nested = receiptHtml({
      ...usdCashFixture,
      shop: {
        shop_name_en: 'Nested EN',
        shop_name_ar: 'اسم متداخل',
        shop_phone: '+963 999 111 222',
        shop_address_en: 'Nested Street',
        shop_address_ar: 'شارع متداخل',
      },
    });
    expect(nested).toContain('اسم متداخل');
    expect(nested).toContain('Nested EN');
    expect(nested).toContain('+963 999 111 222');
    expect(nested).toContain('شارع متداخل');
    expect(nested).toContain('Nested Street');

    const fallback = receiptHtml({
      ...usdCashFixture,
      shopNameEn: '',
      shopNameAr: '',
      shopPhone: null,
      shopAddress: null,
    });
    expect(fallback).toContain('Barhomnz');
    expect(fallback).toContain('برهومنز');
  })

  it('prefers the frozen businessTime (+ timeZone) over the UTC createdAt slice (M4)', () => {
    const html = receiptHtml({
      ...usdCashFixture,
      businessTime: '19:45',
      timeZone: 'Asia/Damascus',
    });
    expect(html).toContain('09/12/2026 19:45');
    expect(html).toContain('Asia/Damascus');
    expect(html).not.toContain('14:30');

    // Older DTOs without businessTime keep the createdAt fallback.
    const legacy = receiptHtml({
      ...usdCashFixture,
      createdAt: '2026-12-09T09:05:00.000Z',
    });
    expect(legacy).toContain('09/12/2026 09:05');
  });

  it('never invents a meta date when the DTO carries none', () => {
    const html = receiptHtml({
      ...usdCashFixture,
      businessDate: '',
      createdAt: '',
    } as unknown as ReceiptDto);
    expect(html).toContain('R-2001');
    expect(html).not.toContain('2026-12-09');
  });

  it('escapes HTML in snapshot text and wraps long unbroken tokens', () => {
    const longToken = `${'منشفةقطنيةكبيرةجداً'.repeat(2)}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`;
    expect(longToken.length).toBeGreaterThan(40);
    const html = receiptHtml({
      ...usdCashFixture,
      items: [
        {
          nameEn: '<script>alert(1)</script>',
          nameAr: longToken,
          sku: 'AB-12',
          qty: 1,
          lineTotalMinor: 100,
        },
      ],
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain(longToken);
    expect(html).toContain('overflow-wrap: anywhere');
  });

  it('honours footerText override, showBothLangs=false, and lang ar', () => {
    const custom = receiptHtml(usdCashFixture, { footerText: 'See you soon' });
    expect(custom).toContain('See you soon');
    expect(custom).not.toContain('شكراً لزيارتكم');

    const arabicOnly = receiptHtml(usdCashFixture, { lang: 'ar', showBothLangs: false });
    expect(arabicOnly).toContain('lang="ar"');
    expect(arabicOnly).toContain('dir="rtl"');
    expect(arabicOnly).toContain('شكراً لزيارتكم');
    expect(arabicOnly).not.toContain('Thank you');
  });
});

describe('printReceipt', () => {
  it('renders the receipt into a print root, prints, then cleans up', async () => {
    const originalPrint = window.print;
    const printSpy = vi.fn();
    // jsdom has no print implementation; spy instead of opening a dialog.
    window.print = printSpy as unknown as typeof window.print;

    try {
      printReceipt(usdCashFixture);

      const root = document.getElementById('bh-print-root');
      const style = document.getElementById('bh-print-style');
      expect(root).not.toBeNull();
      expect(style).not.toBeNull();

      // The receipt content must be in the DOM that actually prints.
      expect(root?.textContent ?? '').toContain('R-2001');
      expect(root?.textContent ?? '').toContain('Barhomnz');

      const css = style?.textContent ?? '';
      // 80mm thermal roll page size is preserved.
      expect(css).toContain('@page { size: 80mm auto; margin: 0 }');
      // Everything except the receipt is hidden when printing.
      expect(css).toContain('body > *:not(#bh-print-root)');
      // The receipt body must not be visible on screen.
      expect(css).toContain('#bh-print-root { display: none !important }');

      // Printing waits a frame + a short delay so layout has settled.
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(printSpy).toHaveBeenCalledTimes(1);

      window.dispatchEvent(new Event('afterprint'));
      expect(document.getElementById('bh-print-root')).toBeNull();
      expect(document.getElementById('bh-print-style')).toBeNull();
    } finally {
      window.print = originalPrint;
      document.getElementById('bh-print-root')?.remove();
      document.getElementById('bh-print-style')?.remove();
    }
  });
});

describe('generateReceiptPdf (Task 13 fixture)', () => {
  it('renders a long unbroken Arabic+Latin token name as PDF bytes (no overflow path)', async () => {
    const longArabicToken = `${'منشفةقطنيةكبيرةجداًمنأجودالأنواع'.repeat(2)}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`;
    const longEnglishToken =
      'SuperExtraLongTowelNameWithoutAnySpacesABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    expect(longArabicToken.length).toBeGreaterThan(40);
    expect(longEnglishToken.length).toBeGreaterThan(40);
    const blob = await generateReceiptPdf({
      ...tlShamcashFixture,
      items: [
        {
          nameEn: longEnglishToken,
          nameAr: longArabicToken,
          sku: 'LONG-SKU-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789',
          qty: 1,
          lineTotalMinor: 211750,
        },
      ],
    });
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBeGreaterThan(5000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
  }, 30000);

  it('renders the refund variant via opts.kind (Task 14 wiring)', async () => {
    const blob = await generateReceiptPdf(usdCashFixture, {
      kind: 'refund',
      originalReceiptNo: 'R-1999',
    });
    expect(blob.size).toBeGreaterThan(5000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
  }, 30000);
});

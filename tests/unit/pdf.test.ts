import { describe, expect, it } from 'vitest';
import { generateReceiptPdf } from '../../src/lib/pdf';
import type { ReceiptDto } from '../../shared/types';

/**
 * Mixed-script fixture (Review Focus #5): Arabic shop/product names, an
 * English SKU, Latin digits, a TL amount, a ticket discount and a
 * ShamCash receipt number — the TL vector from Task 2 (rate "38.50":
 * $60.00 subtotal -> 2310.00 TL, -192.50 TL discount -> 2117.50 TL due).
 */
const tlFixture: ReceiptDto = {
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

/** Second currency path: SYP minor units are whole pounds (0 digits). */
const sypFixture: ReceiptDto = {
  ...tlFixture,
  currency: 'SYP',
  items: [{ nameEn: 'Cotton Towel', nameAr: 'منشفة قطنية', sku: 'AB-12', qty: 1, lineTotalMinor: 137750 }],
  subtotalUsdCents: 1000,
  convertedSubtotalMinor: 145000,
  discountPaymentMinor: 7250,
  totalDueMinor: 137750,
  rateUnitsPerUsd: '14500',
  paymentMethod: 'cash',
  tenderedMinor: 150000,
  changeMinor: 12250,
  shamcashReceiptNo: null,
};

async function pdfHeader(blob: Blob): Promise<string> {
  // jsdom's Blob has no arrayBuffer() and Node's Response stringifies a
  // foreign Blob, so read the bytes back through FileReader instead.
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  const bytes = new Uint8Array(buffer);
  return String.fromCharCode(...bytes.subarray(0, 5));
}

describe('generateReceiptPdf', () => {
  it('renders the mixed AR/EN ShamCash TL fixture as a non-empty PDF', async () => {
    const blob = await generateReceiptPdf(tlFixture);
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBeGreaterThan(5000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
  }, 30000);

  it('renders an SYP cash fixture (0 minor digits) as a non-empty PDF', async () => {
    const blob = await generateReceiptPdf(sypFixture);
    expect(blob.size).toBeGreaterThan(5000);
    await expect(pdfHeader(blob)).resolves.toBe('%PDF-');
  }, 30000);
});

import { describe, expect, it } from 'vitest';
import type { RefundDto } from '../../src/lib/api';
import {
  formatSaleTime,
  refundToReceiptDto,
  saleToReceiptDto,
} from '../../src/lib/receiptFromSale';
import type { ReceiptDto, SaleDto, SaleLineDto } from '../../shared/types';

function line(overrides: Partial<SaleLineDto> = {}): SaleLineDto {
  const qty = overrides.qty ?? 2
  const unitFactor = overrides.unitFactor ?? 1
  const unitPriceUsdCents = overrides.unitPriceUsdCents ?? 1500
  const unitPriceMinor = overrides.unitPriceMinor ?? unitPriceUsdCents
  return {
    id: 1,
    productId: 1,
    sku: 'AB-12',
    nameEn: 'Cotton Towel',
    nameAr: 'منشفة قطنية',
    unit: 'piece',
    unitFactor,
    baseQty: qty * unitFactor,
    qty,
    unitPriceMinor,
    lineTotalMinor: unitPriceMinor * qty,
    unitPriceUsdCents,
    unitCostUsdCents: 900,
    grossLineTotalUsdCents: 3000,
    allocatedDiscountUsdCents: 0,
    netLineTotalUsdCents: 3000,
    profitUsdCents: 1200,
    allocatedDiscountPaymentMinor: 0,
    netLineTotalMinor: 3000,
    ...overrides,
  };
}

function sale(overrides: Partial<SaleDto> = {}): SaleDto {
  return {
    id: 1,
    receiptNo: 'BH-20261209-1',
    shiftId: 7,
    businessDate: '2026-12-09',
    createdAt: '2026-12-09T14:30:00Z',
    status: 'completed',
    subtotalUsdCents: 3000,
    discountUsdCents: 0,
    netUsdCents: 3000,
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    rateId: null,
    rateUnitsPerUsd: null,
    convertedSubtotalMinor: 3000,
    discountPaymentMinor: 0,
    discountCurrency: 'USD',
    totalDueMinor: 3000,
    tenderedMinor: 5000,
    changeMinor: 2000,
    shamcashReceiptNo: null,
    duplicateAcknowledged: false,
    lines: [line()],
    ...overrides,
  };
}

/** Task 2 vector: $60.00 @ 38.50 TL = 2310.00 TL, −192.50 TL, due 2117.50 TL. */
function tlShamcashSale(overrides: Partial<SaleDto> = {}): SaleDto {
  return sale({
    id: 2,
    receiptNo: 'BH-20261209-2',
    paymentMethod: 'shamcash',
    paymentCurrency: 'TL',
    rateId: 4,
    rateUnitsPerUsd: '38.50',
    subtotalUsdCents: 6000,
    netUsdCents: 5500,
    discountUsdCents: 500,
    convertedSubtotalMinor: 231000,
    discountPaymentMinor: 19250,
    discountCurrency: 'TL',
    totalDueMinor: 211750,
    tenderedMinor: null,
    changeMinor: null,
    shamcashReceiptNo: '0012345',
    lines: [
      line({
        productId: 11,
        sku: 'AB-12',
        nameEn: 'Large Cotton Towel',
        nameAr: 'منشفة قطنية كبيرة',
        qty: 2,
        grossLineTotalUsdCents: 4000,
        netLineTotalUsdCents: 3667,
        allocatedDiscountUsdCents: 333,
        profitUsdCents: 1867,
        allocatedDiscountPaymentMinor: 12833,
        netLineTotalMinor: 141167,
      }),
      line({
        productId: 12,
        sku: 'HH-77',
        nameEn: 'Assorted Household Tools',
        nameAr: 'أدوات منزلية متنوعة',
        qty: 1,
        unitPriceUsdCents: 2000,
        grossLineTotalUsdCents: 2000,
        netLineTotalUsdCents: 1833,
        allocatedDiscountUsdCents: 167,
        profitUsdCents: 1133,
        allocatedDiscountPaymentMinor: 6417,
        netLineTotalMinor: 70583,
      }),
    ],
    ...overrides,
  });
}

describe('saleToReceiptDto', () => {
  it('maps a full cash USD sale (totals, tender/change, no ShamCash)', () => {
    const dto = saleToReceiptDto(sale());
    expect(dto.receiptNo).toBe('BH-20261209-1');
    expect(dto.businessDate).toBe('2026-12-09');
    expect(dto.createdAt).toBe('2026-12-09T14:30:00Z');
    expect(dto.currency).toBe('USD');
    expect(dto.paymentMethod).toBe('cash');
    expect(dto.subtotalUsdCents).toBe(3000);
    expect(dto.convertedSubtotalMinor).toBe(3000);
    expect(dto.discountPaymentMinor).toBe(0);
    expect(dto.totalDueMinor).toBe(3000);
    expect(dto.rateUnitsPerUsd).toBeNull();
    expect(dto.tenderedMinor).toBe(5000);
    expect(dto.changeMinor).toBe(2000);
    expect(dto.shamcashReceiptNo).toBeNull();
    expect(dto.isRefund).toBeUndefined();
    expect(dto.items).toEqual([
      {
        nameEn: 'Cotton Towel',
        nameAr: 'منشفة قطنية',
        sku: 'AB-12',
        qty: 2,
        unit: 'piece',
        lineTotalMinor: 3000,
      },
    ]);
    // Shop defaults when the DTO carries no shop snapshot.
    expect(dto.shopNameEn).toBe('Barhomnz');
    expect(dto.shopNameAr).toBe('برهومنز');
  });

  it('maps a ShamCash TL sale with the pinned rate and leading-zero receipt no.', () => {
    const dto = saleToReceiptDto(tlShamcashSale());
    expect(dto.currency).toBe('TL');
    expect(dto.paymentMethod).toBe('shamcash');
    expect(dto.rateUnitsPerUsd).toBe('38.50');
    expect(dto.convertedSubtotalMinor).toBe(231000);
    expect(dto.discountPaymentMinor).toBe(19250);
    expect(dto.totalDueMinor).toBe(211750);
    expect(dto.subtotalUsdCents).toBe(6000);
    expect(dto.tenderedMinor).toBeNull();
    expect(dto.changeMinor).toBeNull();
    expect(dto.shamcashReceiptNo).toBe('0012345');
    expect(dto.items.map((item) => item.lineTotalMinor)).toEqual([141167, 70583]);
    expect(dto.items.reduce((sum, item) => sum + item.lineTotalMinor, 0)).toBe(
      dto.totalDueMinor,
    );
  });

  it('allocates missing line totals proportionally from the gross totals', () => {
    const withoutAllocation = tlShamcashSale().lines.map((source) => {
      const { netLineTotalMinor: _omitted, ...rest } = source;
      return rest as SaleLineDto;
    });
    const dto = saleToReceiptDto(tlShamcashSale({ lines: withoutAllocation }));
    // Gross 4000:2000 of 211750 -> largest remainder, summing exactly.
    expect(dto.items.map((item) => item.lineTotalMinor)).toEqual([141167, 70583]);
    expect(dto.items.reduce((sum, item) => sum + item.lineTotalMinor, 0)).toBe(
      211750,
    );
  });

  it('prefers a runtime receipt snapshot verbatim over the mapped lines', () => {
    const snapshot: ReceiptDto = {
      shopNameEn: 'Snapshot Shop',
      shopNameAr: 'متجر اللقطة',
      shopPhone: '+963 900 000 000',
      shopAddress: 'Snapshot Street',
      receiptNo: 'SNAP-1',
      businessDate: '2026-12-08',
      createdAt: '2026-12-08T09:00:00Z',
      currency: 'TL',
      paymentMethod: 'shamcash',
      items: [
        {
          nameEn: 'Frozen name',
          nameAr: 'اسم مجمّد',
          sku: 'SNAP-SKU',
          qty: 3,
          lineTotalMinor: 1234,
        },
      ],
      subtotalUsdCents: 999,
      convertedSubtotalMinor: 2000,
      discountPaymentMinor: 100,
      totalDueMinor: 1900,
      rateUnitsPerUsd: '38.50',
      tenderedMinor: null,
      changeMinor: null,
      shamcashReceiptNo: '000777',
    };
    const withSnapshot = {
      ...sale(),
      receipt: snapshot,
    } as unknown as SaleDto;

    const dto = saleToReceiptDto(withSnapshot);
    expect(dto.receiptNo).toBe('SNAP-1');
    expect(dto.businessDate).toBe('2026-12-08');
    expect(dto.currency).toBe('TL');
    expect(dto.paymentMethod).toBe('shamcash');
    expect(dto.totalDueMinor).toBe(1900);
    expect(dto.shopNameEn).toBe('Snapshot Shop');
    expect(dto.shopAddress).toBe('Snapshot Street');
    expect(dto.items).toEqual(snapshot.items);
    expect(dto.shamcashReceiptNo).toBe('000777');
  });

  it('reads the shop header attached by the sales API snapshot', () => {
    const withShop = {
      ...sale(),
      shop: {
        shop_name_en: 'Barhomnz Damascus',
        shop_name_ar: 'برهومنز دمشق',
        shop_phone: '+963 911 111 111',
        shop_address_en: 'Old City',
        shop_address_ar: 'المدينة القديمة',
      },
    } as unknown as SaleDto;
    const dto = saleToReceiptDto(withShop);
    expect(dto.shopNameEn).toBe('Barhomnz Damascus');
    expect(dto.shopNameAr).toBe('برهومنز دمشق');
    expect(dto.shopPhone).toBe('+963 911 111 111');
    expect(dto.shopAddress).toBe('Old City');
  });

  it('carries businessTime/timeZone from the runtime snapshot (M4)', () => {
    const withSnapshot = {
      ...sale(),
      receipt: {
        ...saleToReceiptDto(sale()),
        businessTime: '19:45',
        timeZone: 'Asia/Damascus',
      },
    } as unknown as SaleDto;
    const dto = saleToReceiptDto(withSnapshot);
    expect(dto.businessTime).toBe('19:45');
    expect(dto.timeZone).toBe('Asia/Damascus');

    const fromSaleFields = {
      ...sale(),
      businessTime: '08:15',
      timeZone: 'Asia/Damascus',
    } as unknown as SaleDto;
    const direct = saleToReceiptDto(fromSaleFields);
    expect(direct.businessTime).toBe('08:15');
    expect(direct.timeZone).toBe('Asia/Damascus');
  });
});

describe('formatSaleTime (M4)', () => {
  it('prefers the snapshot businessTime over the UTC createdAt slice', () => {
    const withSnapshot = {
      ...sale(),
      createdAt: '2026-12-09T16:45:00Z',
      receipt: { ...saleToReceiptDto(sale()), businessTime: '19:45', items: [] },
    } as unknown as SaleDto;
    expect(formatSaleTime(withSnapshot)).toBe('19:45');
  });

  it('falls back to the sale businessTime, then the createdAt HH:MM slice', () => {
    const direct = { ...sale(), businessTime: '19:45' } as unknown as SaleDto;
    expect(formatSaleTime(direct)).toBe('19:45');
    expect(formatSaleTime(sale())).toBe('14:30');
    expect(formatSaleTime({ ...sale(), createdAt: 'not-a-date' })).toBeNull();
  });
});

describe('refundToReceiptDto', () => {
  const refund: RefundDto = {
    id: 9,
    saleId: 1,
    shiftId: 8,
    subtotalUsdCents: 3000,
    discountUsdCents: 0,
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    rateId: null,
    rateUnitsPerUsd: null,
    convertedSubtotalMinor: 3000,
    discountPaymentMinor: 0,
    totalDueMinor: 3000,
    netUsdCents: 3000,
    externalRef: null,
    reason: null,
    note: null,
    shamcashSentConfirmed: false,
    actor: 'owner@local',
    clientRequestId: 'test-refund-1',
    receiptSnapshot: null,
    items: [],
    createdAt: '2026-12-09T16:00:00Z',
    businessDate: '2026-12-09',
  };

  it('maps the refund variant fields and keeps the original sale lines', () => {
    const dto = refundToReceiptDto(refund, sale());
    expect(dto.isRefund).toBe(true);
    expect(dto.receiptNo).toBe('BH-20261209-1');
    expect(dto.businessDate).toBe('2026-12-09');
    expect(dto.createdAt).toBe('2026-12-09T16:00:00Z');
    expect(dto.currency).toBe('USD');
    expect(dto.paymentMethod).toBe('cash');
    expect(dto.totalDueMinor).toBe(3000);
    expect(dto.tenderedMinor).toBeNull();
    expect(dto.changeMinor).toBeNull();
    expect(dto.items).toEqual(saleToReceiptDto(sale()).items);
  });

  it('honours refund identity fields, shop overrides and refunded sales', () => {
    const tlSale = tlShamcashSale();
    const tlRefund: RefundDto = {
      ...refund,
      saleId: tlSale.id,
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      totalDueMinor: 211750,
      businessDate: '2026-12-10',
      shamcashSentConfirmed: true,
      externalRef: 'SHC-REF-1',
      receiptSnapshot: {
        kind: 'refund',
        isRefund: true,
        originalReceiptNo: tlSale.receiptNo,
        receiptNo: 'REF-BH-20261209-2',
        businessDate: '2026-12-10',
        createdAt: '2026-12-09T16:00:00Z',
        currency: 'TL',
        paymentMethod: 'shamcash',
        shopNameEn: 'Barhomnz',
        shopNameAr: 'برهومنز',
        shopPhone: null,
        shopAddress: null,
        shop: {
          shop_name_en: 'Barhomnz',
          shop_name_ar: 'برهومنز',
          shop_phone: null,
          shop_address_en: null,
          shop_address_ar: null,
        },
        items: [],
        subtotalUsdCents: 6000,
        convertedSubtotalMinor: 231000,
        discountPaymentMinor: 19250,
        totalDueMinor: 211750,
        rateUnitsPerUsd: '38.50',
        tenderedMinor: null,
        changeMinor: null,
        shamcashReceiptNo: '0012345',
        externalRef: 'SHC-REF-1',
      },
    };
    const dto = refundToReceiptDto(tlRefund, { ...tlSale, status: 'refunded' }, {
      nameEn: 'Override Shop',
      address: 'Override Address',
    });
    expect(dto.receiptNo).toBe('REF-BH-20261209-2');
    expect(dto.businessDate).toBe('2026-12-10');
    expect(dto.currency).toBe('TL');
    expect(dto.paymentMethod).toBe('shamcash');
    expect(dto.totalDueMinor).toBe(211750);
    expect(dto.shamcashReceiptNo).toBe('0012345');
    expect(dto.shopNameEn).toBe('Override Shop');
    expect(dto.shopNameAr).toBe('برهومنز');
    expect(dto.shopAddress).toBe('Override Address');
    expect(dto.isRefund).toBe(true);
  });
});

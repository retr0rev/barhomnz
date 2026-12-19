import { describe, expect, it } from 'vitest';
import {
  categoryCreateV2,
  categoryPatchV2,
  heldCartCreate,
  productCreateV2,
  productPatchV2,
  purchaseOrderCreate,
  purchaseOrderReceive,
  supplierCreateV2,
} from '../../shared/v2-catalog';

describe('v2 catalog schemas', () => {
  it('accepts new product fields and validates their bounds', () => {
    const parsed = productCreateV2.safeParse({
      nameEn: 'Mug',
      costUsdCents: 100,
      salePriceUsdCents: 250,
      barcode: '  2001234567890  ',
      description: 'Ceramic',
      taxRateBp: 500,
      isFavorite: true,
      lowStockThreshold: 4,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.barcode).toBe('2001234567890');
      expect(parsed.data.salePriceUsdCents).toBe(250);
    }

    expect(
      productCreateV2.safeParse({ nameEn: 'Mug', costUsdCents: 100, taxRateBp: 10001 }).success,
    ).toBe(false);
    expect(
      productCreateV2.safeParse({ nameEn: 'Mug', costUsdCents: 100, taxRateBp: -1 }).success,
    ).toBe(false);
    expect(
      productCreateV2.safeParse({ nameEn: 'Mug', costUsdCents: 100, barcode: 'x'.repeat(65) })
        .success,
    ).toBe(false);
    expect(
      productPatchV2.safeParse({ lowStockThreshold: null, taxRateBp: null, barcode: '' }).success,
    ).toBe(true);
  });

  it('validates category colour, icon and sort order', () => {
    expect(
      categoryCreateV2.safeParse({ nameEn: 'C', color: '#4F46E5', icon: 'tag', sortOrder: 2 })
        .success,
    ).toBe(true);
    expect(categoryCreateV2.safeParse({ nameEn: 'C', color: 'red' }).success).toBe(false);
    expect(categoryCreateV2.safeParse({ nameEn: 'C', color: '#FFF' }).success).toBe(false);
    expect(categoryCreateV2.safeParse({ nameEn: 'C', icon: 'i'.repeat(41) }).success).toBe(false);
    expect(categoryPatchV2.safeParse({ sortOrder: -3, color: '#000000' }).success).toBe(true);
    expect(categoryCreateV2.safeParse({ color: '#000000' }).success).toBe(false);
  });

  it('validates supplier email/address limits', () => {
    expect(
      supplierCreateV2.safeParse({
        name: 'S',
        email: 'a@b.c',
        address: 'Street',
      }).success,
    ).toBe(true);
    expect(
      supplierCreateV2.safeParse({ name: 'S', email: 'e'.repeat(161) }).success,
    ).toBe(false);
    expect(
      supplierCreateV2.safeParse({ name: 'S', address: 'a'.repeat(241) }).success,
    ).toBe(false);
  });

  it('validates held carts', () => {
    expect(
      heldCartCreate.safeParse({
        label: 'Table 3',
        payload: '{}',
        totalMinor: 0,
        currency: 'SYP',
        itemCount: 0,
      }).success,
    ).toBe(true);
    expect(
      heldCartCreate.safeParse({
        label: 'Table 3',
        payload: '{}',
        totalMinor: 0,
        currency: 'TL',
        itemCount: 0,
      }).success,
    ).toBe(false);
    expect(
      heldCartCreate.safeParse({
        label: '',
        payload: '{}',
        totalMinor: 0,
        currency: 'USD',
        itemCount: 0,
      }).success,
    ).toBe(false);
    expect(
      heldCartCreate.safeParse({
        label: 'x',
        payload: 'x'.repeat(20001),
        totalMinor: 0,
        currency: 'USD',
        itemCount: 0,
      }).success,
    ).toBe(false);
    expect(
      heldCartCreate.safeParse({
        label: 'x',
        payload: '{}',
        totalMinor: 0,
        currency: 'EUR',
        itemCount: 0,
      }).success,
    ).toBe(false);
  });

  it('validates purchase order create and receive payloads', () => {
    expect(
      purchaseOrderCreate.safeParse({
        clientRequestId: 'po-1',
        supplierId: 1,
        expectedAt: '2026-12-20',
        items: [{ productId: 1, qty: 2, unit: 'dozen', unitCostUsdCents: 1200 }],
      }).success,
    ).toBe(true);
    expect(
      purchaseOrderCreate.safeParse({
        clientRequestId: 'po-1',
        supplierId: 1,
        items: [],
      }).success,
    ).toBe(false);
    const receive = purchaseOrderReceive.safeParse({
      clientRequestId: 'recv-1',
      items: [{ purchaseOrderItemId: 1, qty: 0 }],
    });
    expect(receive.success).toBe(true);
    if (receive.success) expect(receive.data.items).toHaveLength(1);
    expect(purchaseOrderReceive.safeParse({ clientRequestId: 'recv-1' }).success).toBe(true);
  });
});

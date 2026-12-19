// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as categoriesApi from '../../server/api/categories';
import * as heldCartsApi from '../../server/api/heldCarts';
import * as inventoryApi from '../../server/api/inventory';
import * as productsApi from '../../server/api/products';
import * as suppliersApi from '../../server/api/suppliers';
import { isValidEan13 } from '../../server/api/_lib/ean13';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe('catalog / inventory / supplier / held-cart handlers', () => {
  it('products: v2 fields, category join, barcode conflicts, generation and adjustments', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const catRes = await categoriesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/categories', 'POST', {
          nameEn: 'Mugs',
          nameAr: 'أكواب',
          color: '#112233',
          icon: 'cup',
          sortOrder: 7,
        }),
      ),
    );
    expect(catRes.status).toBe(201);
    const category = await readJson<{
      id: number;
      color: string;
      icon: string;
      sortOrder: number;
    }>(catRes);
    expect(category).toMatchObject({ color: '#112233', icon: 'cup', sortOrder: 7 });

    const defaultCatRes = await categoriesApi.onRequestPost(
      ctx(db, jsonRequest('http://127.0.0.1/api/categories', 'POST', { nameEn: 'Default' })),
    );
    expect(defaultCatRes.status).toBe(201);
    expect(await readJson(defaultCatRes)).toMatchObject({
      color: '#4F46E5',
      icon: 'package',
      sortOrder: 0,
    });
    const badCat = await categoriesApi.onRequestPost(
      ctx(db, jsonRequest('http://127.0.0.1/api/categories', 'POST', { nameEn: 'Bad', color: 'red' })),
    );
    expect(badCat.status).toBe(400);

    const createRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'SKU-1',
          nameEn: 'Mug',
          nameAr: 'كوب',
          categoryId: category.id,
          costUsdCents: 100,
          onHand: 5,
          reorderPoint: 2,
          salePriceUsdCents: 1500,
          barcode: ' 2001234567890 ',
          description: '  Large mug  ',
          taxRateBp: 500,
          isFavorite: true,
          lowStockThreshold: 3,
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const product = await readJson<{
      id: number;
      salePriceUsdCents: number;
      barcode: string | null;
      description: string | null;
      taxRateBp: number | null;
      isFavorite: boolean;
      lowStockThreshold: number | null;
      categoryNameEn: string | null;
      categoryNameAr: string | null;
      categoryColor: string | null;
      categoryIcon: string | null;
    }>(createRes);
    expect(product).toMatchObject({
      salePriceUsdCents: 1500,
      barcode: '2001234567890',
      description: 'Large mug',
      taxRateBp: 500,
      isFavorite: true,
      lowStockThreshold: 3,
      categoryNameEn: 'Mugs',
      categoryNameAr: 'أكواب',
      categoryColor: '#112233',
      categoryIcon: 'cup',
    });

    // Barcode conflict (different SKU, same barcode).
    const barcodeDup = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'SKU-BARCODE-DUP',
          nameEn: 'Other',
          costUsdCents: 100,
          barcode: '2001234567890',
        }),
      ),
    );
    expect(barcodeDup.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(barcodeDup)).error.code).toBe(
      'BARCODE_CONFLICT',
    );

    // SKU conflict preserved.
    const skuDup = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'sku-1',
          nameEn: 'Other',
          costUsdCents: 100,
        }),
      ),
    );
    expect(skuDup.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(skuDup)).error.code).toBe('SKU_CONFLICT');

    // Barcode generation.
    const barcodeRes = await productsApi.onRequestGenerateBarcode(
      ctx(db, jsonRequest('http://127.0.0.1/api/products/generate-barcode', 'POST', {})),
    );
    expect(barcodeRes.status).toBe(200);
    const generated = await readJson<{ barcode: string }>(barcodeRes);
    expect(generated.barcode).toHaveLength(13);
    expect(generated.barcode.startsWith('200')).toBe(true);
    expect(isValidEan13(generated.barcode)).toBe(true);

    // Patch new fields, clear barcode with blank string.
    const patchRes = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products/' + product.id, 'PATCH', {
          barcode: '   ',
          salePriceUsdCents: 1800,
          taxRateBp: null,
          isFavorite: false,
          lowStockThreshold: null,
        }),
        { id: String(product.id) },
      ),
    );
    expect(patchRes.status).toBe(200);
    expect(await readJson(patchRes)).toMatchObject({
      barcode: null,
      salePriceUsdCents: 1800,
      taxRateBp: null,
      isFavorite: false,
      lowStockThreshold: null,
    });

    // Barcode duplicate through patch.
    const secondRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'SKU-2',
          nameEn: 'Second',
          costUsdCents: 200,
          barcode: '200000000009',
        }),
      ),
    );
    expect(secondRes.status).toBe(201);
    const second = await readJson<{ id: number }>(secondRes);
    const patchBarcodeDup = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products/' + second.id, 'PATCH', {
          barcode: '200000000009',
        }),
        { id: String(second.id) },
      ),
    );
    expect(patchBarcodeDup.status).toBe(200);
    const thirdRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'SKU-3',
          nameEn: 'Third',
          costUsdCents: 200,
          barcode: '200000000017',
        }),
      ),
    );
    const third = await readJson<{ id: number }>(thirdRes);
    const conflictPatch = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products/' + third.id, 'PATCH', {
          barcode: '200000000009',
        }),
        { id: String(third.id) },
      ),
    );
    expect(conflictPatch.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(conflictPatch)).error.code).toBe(
      'BARCODE_CONFLICT',
    );

    // Adjustments accept the widened reasons.
    for (const reason of ['opening', 'other'] as const) {
      const adjustRes = await productsApi.onRequestAdjust(
        ctx(
          db,
          jsonRequest(`http://127.0.0.1/api/products/${product.id}/adjust`, 'POST', {
            clientRequestId: `adj-${reason}`,
            delta: 1,
            reason,
          }),
          { id: String(product.id) },
        ),
      );
      expect(adjustRes.status).toBe(200);
    }
    const badAdjust = await productsApi.onRequestAdjust(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/products/${product.id}/adjust`, 'POST', {
          clientRequestId: 'adj-bad',
          delta: 1,
          reason: 'bogus',
        }),
        { id: String(product.id) },
      ),
    );
    expect(badAdjust.status).toBe(400);

    // Category in use refuses delete.
    const catDelete = await categoriesApi.onRequestDelete(
      ctx(db, jsonRequest(`http://127.0.0.1/api/categories/${category.id}`, 'DELETE', {}), {
        id: String(category.id),
      }),
    );
    expect(catDelete.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(catDelete)).error.code).toBe(
      'CATEGORY_IN_USE',
    );

    // GET products joins category and filters.
    const list = await readJson<
      Array<{ id: number; categoryNameEn: string | null; onHand: number }>
    >(
      await productsApi.onRequestGet(
        ctx(db, new Request('http://127.0.0.1/api/products?q=mug')),
      ),
    );
    expect(list).toHaveLength(1);
    expect(list[0].categoryNameEn).toBe('Mugs');
    expect(list[0].onHand).toBe(7);
  });

  it('inventory: extended KPIs with effective thresholds and movement ledger', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    await db
      .prepare("UPDATE settings SET value = '3' WHERE key = 'low_stock_threshold'")
      .bind()
      .run();

    async function createProduct(body: Record<string, unknown>): Promise<number> {
      const res = await productsApi.onRequestPost(
        ctx(db, jsonRequest('http://127.0.0.1/api/products', 'POST', body)),
      );
      expect(res.status).toBe(201);
      return (await readJson<{ id: number }>(res)).id;
    }

    // A: override threshold 3, stock 5 → not low.
    await createProduct({
      sku: 'A',
      nameEn: 'Alpha',
      costUsdCents: 100,
      onHand: 5,
      lowStockThreshold: 3,
      salePriceUsdCents: 200,
    });
    // B: no override, reorderPoint 4 > global 3, stock 2 → low.
    const bId = await createProduct({
      sku: 'B',
      nameEn: 'Beta',
      costUsdCents: 200,
      onHand: 2,
      reorderPoint: 4,
      salePriceUsdCents: 500,
    });
    // C: out of stock.
    await createProduct({ sku: 'C', nameEn: 'Gamma', costUsdCents: 300, onHand: 0 });
    // D: falls back to global 3, stock 1 → low.
    await createProduct({
      sku: 'D',
      nameEn: 'Delta',
      costUsdCents: 400,
      onHand: 1,
      salePriceUsdCents: 1000,
    });

    const kpiRes = await inventoryApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/inventory/kpis')),
    );
    expect(kpiRes.status).toBe(200);
    const kpis = await readJson<{
      totalSkus: number;
      activeProducts: number;
      lowStockCount: number;
      outOfStockCount: number;
      totalUnits: number;
      stockValueUsdCents: number;
      retailStockValueUsdCents: number;
    }>(kpiRes);
    expect(kpis.totalSkus).toBe(4);
    expect(kpis.activeProducts).toBe(4);
    expect(kpis.lowStockCount).toBe(2);
    expect(kpis.outOfStockCount).toBe(1);
    expect(kpis.totalUnits).toBe(8);
    expect(kpis.stockValueUsdCents).toBe(5 * 100 + 2 * 200 + 0 + 1 * 400);
    expect(kpis.retailStockValueUsdCents).toBe(5 * 200 + 2 * 500 + 0 + 1 * 1000);

    async function adjust(productId: number, key: string, delta: number, reason: string) {
      const res = await productsApi.onRequestAdjust(
        ctx(
          db,
          jsonRequest(`http://127.0.0.1/api/products/${productId}/adjust`, 'POST', {
            clientRequestId: key,
            delta,
            reason,
          }),
          { id: String(productId) },
        ),
      );
      expect(res.status).toBe(200);
    }

    // B starts with the create row (+2 count_correction). Add history:
    await adjust(bId, 'm-open', 10, 'opening');
    await adjust(bId, 'm-dmg', -3, 'damage');
    await adjust(bId, 'm-other', 1, 'other');
    await adjust(bId, 'm-return', -2, 'return_to_supplier');

    const movementRes = await inventoryApi.onRequestMovements(
      ctx(db, new Request(`http://127.0.0.1/api/inventory/movements?productId=${bId}`)),
    );
    expect(movementRes.status).toBe(200);
    const movements = await readJson<
      Array<{
        kind: string;
        rawType: string;
        qtyChange: number;
        qtyBefore: number;
        qtyAfter: number;
        sku: string;
        reason: string | null;
      }>
    >(movementRes);
    expect(movements.map((m) => m.kind)).toEqual([
      'other',
      'adjustment',
      'damage',
      'opening',
      'adjustment',
    ]);
    expect(movements.map((m) => [m.qtyBefore, m.qtyAfter, m.qtyChange])).toEqual([
      [10, 8, -2],
      [9, 10, 1],
      [12, 9, -3],
      [2, 12, 10],
      [0, 2, 2],
    ]);
    expect(movements[0].sku).toBe('B');

    const damageOnly = await readJson<Array<{ kind: string; qtyChange: number }>>(
      await inventoryApi.onRequestMovements(
        ctx(
          db,
          new Request(
            `http://127.0.0.1/api/inventory/movements?productId=${bId}&kind=damage&limit=10`,
          ),
        ),
      ),
    );
    expect(damageOnly).toHaveLength(1);
    expect(damageOnly[0]).toMatchObject({ kind: 'damage', qtyChange: -3 });

    const limited = await readJson<Array<{ kind: string }>>(
      await inventoryApi.onRequestMovements(
        ctx(db, new Request(`http://127.0.0.1/api/inventory/movements?productId=${bId}&limit=2`)),
      ),
    );
    expect(limited.map((m) => m.kind)).toEqual(['other', 'adjustment']);

    const byQuery = await readJson<Array<{ productId: number }>>(
      await inventoryApi.onRequestMovements(
        ctx(db, new Request('http://127.0.0.1/api/inventory/movements?q=beta')),
      ),
    );
    expect(byQuery.length).toBe(5);
    expect(byQuery.every((m) => (m as { productId: number }).productId === bId)).toBe(true);
  });

  it('suppliers: email/address fields and guarded delete', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const createRes = await suppliersApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/suppliers', 'POST', {
          name: 'Supplier One',
          email: ' s@example.com ',
          address: ' Main St ',
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const supplier = await readJson<{
      id: number;
      email: string | null;
      address: string | null;
    }>(createRes);
    expect(supplier).toMatchObject({ email: 's@example.com', address: 'Main St' });

    const patchRes = await suppliersApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/suppliers/${supplier.id}`, 'PATCH', {
          email: 'new@example.com',
          address: '',
        }),
        { id: String(supplier.id) },
      ),
    );
    expect(patchRes.status).toBe(200);
    expect(await readJson(patchRes)).toMatchObject({
      email: 'new@example.com',
      address: null,
    });

    const freeRes = await suppliersApi.onRequestPost(
      ctx(db, jsonRequest('http://127.0.0.1/api/suppliers', 'POST', { name: 'Free Supplier' })),
    );
    const free = await readJson<{ id: number }>(freeRes);
    const deleteFree = await suppliersApi.onRequestDelete(
      ctx(db, jsonRequest(`http://127.0.0.1/api/suppliers/${free.id}`, 'DELETE', {}), {
        id: String(free.id),
      }),
    );
    expect(deleteFree.status).toBe(200);
    expect(await readJson(deleteFree)).toEqual({ deleted: free.id });

    // Referenced by purchase → conflict.
    await insertRow(db, 'purchases', {
      supplier_id: supplier.id,
      received_at: '2026-12-01T00:00:00.000Z',
      total_cost_usd_cents: 100,
      client_request_id: 'purchase-ref-1',
    });
    const deleteUsed = await suppliersApi.onRequestDelete(
      ctx(db, jsonRequest(`http://127.0.0.1/api/suppliers/${supplier.id}`, 'DELETE', {}), {
        id: String(supplier.id),
      }),
    );
    expect(deleteUsed.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(deleteUsed)).error.code).toBe(
      'SUPPLIER_IN_USE',
    );

    // Referenced by purchase order → conflict.
    const supplier2Res = await suppliersApi.onRequestPost(
      ctx(db, jsonRequest('http://127.0.0.1/api/suppliers', 'POST', { name: 'PO Supplier' })),
    );
    const supplier2 = await readJson<{ id: number }>(supplier2Res);
    await insertRow(db, 'purchase_orders', {
      po_no: 'PO-20261218-0001',
      supplier_id: supplier2.id,
      created_at: '2026-12-18T00:00:00.000Z',
    });
    const deletePoUsed = await suppliersApi.onRequestDelete(
      ctx(db, jsonRequest(`http://127.0.0.1/api/suppliers/${supplier2.id}`, 'DELETE', {}), {
        id: String(supplier2.id),
      }),
    );
    expect(deletePoUsed.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(deletePoUsed)).error.code).toBe(
      'SUPPLIER_IN_USE',
    );

    const listRes = await suppliersApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/suppliers')),
    );
    const list = await readJson<Array<{ id: number; email: string | null }>>(listRes);
    expect(list.find((row) => row.id === supplier.id)?.email).toBe('new@example.com');
  });

  it('held carts: create with customer snapshot, list order and idempotent delete', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const customerId = await insertRow(db, 'customers', { name: 'Customer One' });

    const createRes = await heldCartsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/held-carts', 'POST', {
          label: ' Table 1 ',
          customerId,
          payload: '{"lines":[]}',
          totalMinor: 1200,
          currency: 'SYP',
          itemCount: 2,
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const held = await readJson<{
      id: number;
      label: string;
      customerId: number | null;
      customerName: string | null;
      itemCount: number;
    }>(createRes);
    expect(held).toMatchObject({
      label: 'Table 1',
      customerId,
      customerName: 'Customer One',
      itemCount: 2,
    });

    const secondRes = await heldCartsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/held-carts', 'POST', {
          label: 'Walk-in',
          payload: '{}',
          totalMinor: 0,
          currency: 'USD',
          itemCount: 0,
        }),
      ),
    );
    expect(secondRes.status).toBe(201);

    const badCustomer = await heldCartsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/held-carts', 'POST', {
          label: 'Bad',
          customerId: 999999,
          payload: '{}',
          totalMinor: 0,
          currency: 'USD',
          itemCount: 0,
        }),
      ),
    );
    expect(badCustomer.status).toBe(422);
    expect((await readJson<{ error: { code: string } }>(badCustomer)).error.code).toBe(
      'CUSTOMER_NOT_FOUND',
    );

    const list = await readJson<Array<{ id: number; customerName: string | null }>>(
      await heldCartsApi.onRequestGet(ctx(db, new Request('http://127.0.0.1/api/held-carts'))),
    );
    expect(list).toHaveLength(2);
    expect(list[0].id).toBeGreaterThan(list[1].id);
    expect(list.find((row) => row.id === held.id)?.customerName).toBe('Customer One');

    const del1 = await heldCartsApi.onRequestDelete(
      ctx(db, jsonRequest(`http://127.0.0.1/api/held-carts/${held.id}`, 'DELETE', {}), {
        id: String(held.id),
      }),
    );
    expect(del1.status).toBe(200);
    expect(await readJson(del1)).toEqual({ deleted: held.id });
    const del2 = await heldCartsApi.onRequestDelete(
      ctx(db, jsonRequest(`http://127.0.0.1/api/held-carts/${held.id}`, 'DELETE', {}), {
        id: String(held.id),
      }),
    );
    expect(del2.status).toBe(200);
    expect(await readJson(del2)).toEqual({ deleted: held.id });

    const remaining = await readJson<Array<{ id: number }>>(
      await heldCartsApi.onRequestGet(ctx(db, new Request('http://127.0.0.1/api/held-carts'))),
    );
    expect(remaining).toHaveLength(1);
  });
});

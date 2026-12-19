// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as productsApi from '../../server/api/products';
import { getProductDto, type ProductDto } from '../../server/api/products';
import { productCreateV2, productPatchV2 } from '../../shared/v2-catalog';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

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

const baseCreate = {
  sku: 'PRICE-1',
  nameEn: 'Price Product',
  nameAr: 'منتج',
  costUsdCents: 500,
  onHand: 4,
  salePriceUsdCents: 900,
  reorderPoint: 2,
  binLabel: 'B-1',
  description: 'Legacy fields intact',
};

describe('product pricing fields (v3 wholesale + fixed SYP price; TL retired)', () => {
  it('creates with explicit pricing fields and defaults others to null', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const withFieldsRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          ...baseCreate,
          wholesalePriceUsdCents: 750,
          salePriceSypMinor: 150000,
        }),
      ),
    );
    expect(withFieldsRes.status).toBe(201);
    const created = await readJson<ProductDto>(withFieldsRes);
    expect(created).toMatchObject({
      sku: 'PRICE-1',
      costUsdCents: 500,
      salePriceUsdCents: 900,
      wholesalePriceUsdCents: 750,
      salePriceTlMinor: null,
      salePriceSypMinor: 150000,
      hasImage: false,
      imageUpdatedAt: null,
    });
    // Legacy DTO fields stay present/unchanged.
    expect(created).toMatchObject({
      reorderPoint: 2,
      binLabel: 'B-1',
      description: 'Legacy fields intact',
      onHand: 4,
      active: true,
      isFavorite: false,
    });

    // Omitted pricing fields default to null.
    const omittedRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'PRICE-2',
          nameEn: 'Plain',
          costUsdCents: 100,
        }),
      ),
    );
    expect(omittedRes.status).toBe(201);
    expect(await readJson<ProductDto>(omittedRes)).toMatchObject({
      wholesalePriceUsdCents: null,
      salePriceTlMinor: null,
      salePriceSypMinor: null,
      hasImage: false,
      imageUpdatedAt: null,
    });

    // Explicit nulls on create are accepted and stored as null.
    const nullRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'PRICE-3',
          nameEn: 'Nulls',
          costUsdCents: 100,
          wholesalePriceUsdCents: null,
          salePriceTlMinor: null,
          salePriceSypMinor: null,
        }),
      ),
    );
    expect(nullRes.status).toBe(201);
    expect(await readJson<ProductDto>(nullRes)).toMatchObject({
      wholesalePriceUsdCents: null,
      salePriceTlMinor: null,
      salePriceSypMinor: null,
    });

    // List exposes the new fields for all rows.
    const listRes = await productsApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/products')),
    );
    expect(listRes.status).toBe(200);
    const list = await readJson<ProductDto[]>(listRes);
    expect(list.find((row) => row.id === created.id)).toMatchObject({
      wholesalePriceUsdCents: 750,
      salePriceTlMinor: null,
      salePriceSypMinor: 150000,
      hasImage: false,
      imageUpdatedAt: null,
    });

    // getProductDto helper mirrors handler DTOs.
    const helperDto = await getProductDto(db, created.id);
    expect(helperDto).toEqual(created);
    expect(await getProductDto(db, 999999)).toBeNull();
  });

  it('patches pricing fields: set, leave untouched when omitted, clear with null', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const createRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          ...baseCreate,
          wholesalePriceUsdCents: 700,
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const created = await readJson<ProductDto>(createRes);

    // Omitted fields stay unchanged; supplied ones update. A numeric TL
    // fixed price is rejected (Turkish Lira retired).
    const tlAttempt = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/products/${created.id}`, 'PATCH', {
          salePriceTlMinor: 19999,
        }),
        { id: String(created.id) },
      ),
    );
    expect(tlAttempt.status).toBe(400);
    expect((await readJson<{ error: { code: string } }>(tlAttempt)).error.code).toBe(
      'VALIDATION_ERROR',
    );

    const patchSet = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/products/${created.id}`, 'PATCH', {
          salePriceSypMinor: 99000,
        }),
        { id: String(created.id) },
      ),
    );
    expect(patchSet.status).toBe(200);
    expect(await readJson<ProductDto>(patchSet)).toMatchObject({
      wholesalePriceUsdCents: 700,
      salePriceTlMinor: null,
      salePriceSypMinor: 99000,
    });

    // Explicit null clears one field while leaving the others.
    const patchClear = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/products/${created.id}`, 'PATCH', {
          salePriceTlMinor: null,
          wholesalePriceUsdCents: 0,
        }),
        { id: String(created.id) },
      ),
    );
    expect(patchClear.status).toBe(200);
    expect(await readJson<ProductDto>(patchClear)).toMatchObject({
      wholesalePriceUsdCents: 0,
      salePriceTlMinor: null,
      salePriceSypMinor: 99000,
    });

    // Clear remaining fields; legacy fields untouched.
    const patchClearAll = await productsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/products/${created.id}`, 'PATCH', {
          salePriceSypMinor: null,
        }),
        { id: String(created.id) },
      ),
    );
    expect(patchClearAll.status).toBe(200);
    expect(await readJson<ProductDto>(patchClearAll)).toMatchObject({
      wholesalePriceUsdCents: 0,
      salePriceTlMinor: null,
      salePriceSypMinor: null,
      costUsdCents: 500,
      salePriceUsdCents: 900,
      sku: 'PRICE-1',
      binLabel: 'B-1',
    });
  });

  it('rejects negative, fractional and non-numeric pricing values', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const invalidPayloads: Record<string, unknown>[] = [
      { wholesalePriceUsdCents: -1 },
      { salePriceTlMinor: -5 },
      { salePriceSypMinor: -100 },
      { wholesalePriceUsdCents: 1.5 },
      { salePriceTlMinor: 10.25 },
      { salePriceSypMinor: '1000' },
      { wholesalePriceUsdCents: true },
    ];
    for (const [index, extra] of invalidPayloads.entries()) {
      const res = await productsApi.onRequestPost(
        ctx(
          db,
          jsonRequest('http://127.0.0.1/api/products', 'POST', {
            sku: `BAD-${index}`,
            nameEn: 'Bad',
            costUsdCents: 100,
            ...extra,
          }),
        ),
      );
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect((await readJson<{ error: { code: string } }>(res)).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }

    const okRes = await productsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://127.0.0.1/api/products', 'POST', {
          sku: 'PATCH-TARGET',
          nameEn: 'Target',
          costUsdCents: 100,
        }),
      ),
    );
    const product = await readJson<ProductDto>(okRes);

    const invalidPatches: Record<string, unknown>[] = [
      { wholesalePriceUsdCents: -1 },
      { salePriceTlMinor: 2.5 },
      { salePriceSypMinor: -1 },
    ];
    for (const [index, extra] of invalidPatches.entries()) {
      const res = await productsApi.onRequestPatch(
        ctx(
          db,
          jsonRequest(`http://127.0.0.1/api/products/${product.id}`, 'PATCH', extra),
          { id: String(product.id) },
        ),
      );
      expect(res.status, `patch ${index}`).toBe(400);
      expect((await readJson<{ error: { code: string } }>(res)).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }

    // Nothing was persisted by the rejected requests.
    const dto = await getProductDto(db, product.id);
    expect(dto).toMatchObject({
      wholesalePriceUsdCents: null,
      salePriceTlMinor: null,
      salePriceSypMinor: null,
    });

    // Schema-level guard: NaN / Infinity / strings are rejected directly, and
    // nullable values are accepted on both schemas.
    expect(
      productCreateV2.safeParse({
        nameEn: 'NaN',
        costUsdCents: 100,
        wholesalePriceUsdCents: Number.NaN,
      }).success,
    ).toBe(false);
    expect(
      productPatchV2.safeParse({ salePriceTlMinor: Number.POSITIVE_INFINITY }).success,
    ).toBe(false);
    expect(
      productCreateV2.safeParse({
        nameEn: 'Ok',
        costUsdCents: 100,
        wholesalePriceUsdCents: 0,
        salePriceTlMinor: null,
        salePriceSypMinor: 150000,
      }).success,
    ).toBe(true);
    expect(
      productPatchV2.safeParse({
        wholesalePriceUsdCents: null,
        salePriceTlMinor: 500,
        salePriceSypMinor: null,
      }).success,
    ).toBe(false);
    expect(
      productPatchV2.safeParse({
        wholesalePriceUsdCents: null,
        salePriceTlMinor: null,
        salePriceSypMinor: null,
      }).success,
    ).toBe(true);
  });
});

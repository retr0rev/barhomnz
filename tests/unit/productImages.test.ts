// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as productImagesApi from '../../server/api/productImages';
import * as productsApi from '../../server/api/products';
import type { ProductDto } from '../../server/api/products';
import { writeAudit } from '../../server/api/_lib/audit';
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

/* Minimal byte buffers with valid magic bytes (>= 16 bytes total). */
function pngBytes(extra = 12): Uint8Array {
  const bytes = new Uint8Array(4 + extra);
  bytes.set([0x89, 0x50, 0x4e, 0x47], 0);
  for (let index = 4; index < bytes.length; index += 1) bytes[index] = index % 251;
  return bytes;
}

function jpegBytes(extra = 13): Uint8Array {
  const bytes = new Uint8Array(3 + extra);
  bytes.set([0xff, 0xd8, 0xff], 0);
  for (let index = 3; index < bytes.length; index += 1) bytes[index] = (index * 7) % 256;
  return bytes;
}

function webpBytes(extra = 4): Uint8Array {
  const bytes = new Uint8Array(12 + extra);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return bytes;
}

function dataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

async function createProduct(db: DatabaseHandle, sku = 'IMG-1'): Promise<number> {
  const res = await productsApi.onRequestPost(
    ctx(
      db,
      jsonRequest('http://127.0.0.1/api/products', 'POST', {
        sku,
        nameEn: 'Photo Product',
        costUsdCents: 300,
        salePriceUsdCents: 500,
      }),
    ),
  );
  expect(res.status).toBe(201);
  return (await readJson<ProductDto>(res)).id;
}

function putImage(db: DatabaseHandle, id: number, dataUrlValue: string): Promise<Response> {
  return productImagesApi.onRequestPutImage(
    ctx(
      db,
      jsonRequest(`http://127.0.0.1/api/products/${id}/image`, 'PUT', {
        dataUrl: dataUrlValue,
      }),
      { id: String(id) },
    ),
  );
}

function getImage(db: DatabaseHandle, id: number): Promise<Response> {
  return productImagesApi.onRequestGetImage(
    ctx(db, new Request(`http://127.0.0.1/api/products/${id}/image`), { id: String(id) }),
  );
}

function deleteImage(db: DatabaseHandle, id: number): Promise<Response> {
  return productImagesApi.onRequestDeleteImage(
    ctx(
      db,
      jsonRequest(`http://127.0.0.1/api/products/${id}/image`, 'DELETE', {}),
      { id: String(id) },
    ),
  );
}

describe('product images API', () => {
  it('PUT/GET/DELETE lifecycle for PNG, JPEG and WEBP', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const id = await createProduct(db);

    // No image yet.
    const initialGet = await getImage(db, id);
    expect(initialGet.status).toBe(404);
    expect((await readJson<{ error: { code: string } }>(initialGet)).error.code).toBe(
      'PRODUCT_IMAGE_NOT_FOUND',
    );

    for (const [mime, bytes] of [
      ['image/png', pngBytes()],
      ['image/jpeg', jpegBytes()],
      ['image/webp', webpBytes()],
    ] as const) {
      const putRes = await putImage(db, id, dataUrl(mime, bytes));
      expect(putRes.status, mime).toBe(200);
      const dto = await readJson<ProductDto>(putRes);
      expect(dto).toMatchObject({ id, hasImage: true });
      expect(typeof dto.imageUpdatedAt).toBe('string');
      expect(dto.imageUpdatedAt).not.toBeNull();

      const getRes = await getImage(db, id);
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('Content-Type')).toBe(mime);
      expect(getRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(getRes.headers.get('Cache-Control')).toBe(
        'private, max-age=31536000, immutable',
      );
      const received = new Uint8Array(await getRes.arrayBuffer());
      expect(Array.from(received)).toEqual(Array.from(bytes));
    }

    // Product list/get DTOs reflect the image state.
    const listRes = await productsApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/products')),
    );
    const list = await readJson<ProductDto[]>(listRes);
    const listed = list.find((row) => row.id === id);
    expect(listed).toMatchObject({ hasImage: true });
    expect(typeof listed?.imageUpdatedAt).toBe('string');

    // DELETE clears the image and returns the updated DTO.
    const deleteRes = await deleteImage(db, id);
    expect(deleteRes.status).toBe(200);
    expect(await readJson<ProductDto>(deleteRes)).toMatchObject({
      id,
      hasImage: false,
      imageUpdatedAt: null,
    });

    // Deleting again is idempotent (missing row OK).
    const deleteAgain = await deleteImage(db, id);
    expect(deleteAgain.status).toBe(200);
    expect(await readJson<ProductDto>(deleteAgain)).toMatchObject({
      id,
      hasImage: false,
      imageUpdatedAt: null,
    });

    const afterDelete = await getImage(db, id);
    expect(afterDelete.status).toBe(404);
    expect((await readJson<{ error: { code: string } }>(afterDelete)).error.code).toBe(
      'PRODUCT_IMAGE_NOT_FOUND',
    );
  });

  it('returns 404 PRODUCT_NOT_FOUND for unknown products', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const missingGet = await getImage(db, 424242);
    expect(missingGet.status).toBe(404);
    expect((await readJson<{ error: { code: string } }>(missingGet)).error.code).toBe(
      'PRODUCT_NOT_FOUND',
    );

    const missingPut = await putImage(db, 424242, dataUrl('image/png', pngBytes()));
    expect(missingPut.status).toBe(404);
    expect((await readJson<{ error: { code: string } }>(missingPut)).error.code).toBe(
      'PRODUCT_NOT_FOUND',
    );

    const missingDelete = await deleteImage(db, 424242);
    expect(missingDelete.status).toBe(404);
    expect((await readJson<{ error: { code: string } }>(missingDelete)).error.code).toBe(
      'PRODUCT_NOT_FOUND',
    );
  });

  it('rejects invalid data URLs, magic bytes, sizes and malformed JSON', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const id = await createProduct(db, 'IMG-VALIDATION');

    const cases: Array<{ label: string; dataUrl: string; reason: string }> = [
      {
        label: 'not a data URL',
        dataUrl: 'hello world',
        reason: 'INVALID_DATA_URL',
      },
      {
        label: 'unsupported mime',
        dataUrl: `data:image/gif;base64,${Buffer.from(pngBytes()).toString('base64')}`,
        reason: 'INVALID_DATA_URL',
      },
      {
        label: 'non-base64 payload',
        dataUrl: 'data:image/png;base64,@@@@@@@@@@@@@@@@@@@@@@@@',
        reason: 'INVALID_DATA_URL',
      },
      {
        label: 'too small',
        dataUrl: dataUrl('image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])),
        reason: 'IMAGE_TOO_SMALL',
      },
      {
        label: 'PNG magic with JPEG bytes',
        dataUrl: dataUrl('image/png', jpegBytes()),
        reason: 'MAGIC_BYTES_MISMATCH',
      },
      {
        label: 'JPEG magic with PNG bytes',
        dataUrl: dataUrl('image/jpeg', pngBytes()),
        reason: 'MAGIC_BYTES_MISMATCH',
      },
      {
        label: 'WEBP magic with PNG bytes',
        dataUrl: dataUrl('image/webp', pngBytes()),
        reason: 'MAGIC_BYTES_MISMATCH',
      },
      {
        label: 'too large',
        dataUrl: dataUrl(
          'image/png',
          (() => {
            const big = new Uint8Array(700 * 1024 + 1);
            big.set([0x89, 0x50, 0x4e, 0x47], 0);
            return big;
          })(),
        ),
        reason: 'IMAGE_TOO_LARGE',
      },
    ];

    for (const testCase of cases) {
      const res = await putImage(db, id, testCase.dataUrl);
      expect(res.status, testCase.label).toBe(422);
      const body = await readJson<{ error: { code: string; details?: { reason?: string } } }>(
        res,
      );
      expect(body.error.code, testCase.label).toBe('VALIDATION_ERROR');
      expect(body.error.details?.reason, testCase.label).toBe(testCase.reason);
    }

    // No image row was persisted by any rejected request.
    const afterRejects = await getImage(db, id);
    expect(afterRejects.status).toBe(404);

    // Malformed JSON body → 400 VALIDATION_ERROR.
    const malformed = await productImagesApi.onRequestPutImage(
      ctx(
        db,
        new Request(`http://127.0.0.1/api/products/${id}/image`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: '{not json',
        }),
        { id: String(id) },
      ),
    );
    expect(malformed.status).toBe(400);
    expect((await readJson<{ error: { code: string } }>(malformed)).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // Missing/wrong-typed dataUrl → 400 VALIDATION_ERROR.
    const wrongShape = await productImagesApi.onRequestPutImage(
      ctx(
        db,
        jsonRequest(`http://127.0.0.1/api/products/${id}/image`, 'PUT', { dataUrl: 123 }),
        { id: String(id) },
      ),
    );
    expect(wrongShape.status).toBe(400);
    expect((await readJson<{ error: { code: string } }>(wrongShape)).error.code).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('writes audit rows for image update/delete when the audit helper records them', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;
    const id = await createProduct(db, 'IMG-AUDIT');

    // B2 owns `_lib/audit.ts` and may still be a no-op skeleton while agents
    // run in parallel. Probe it; when it persists entries, assert ours.
    await writeAudit(db, { username: 'probe' }, { action: 'test.audit.probe' });
    const probe = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'test.audit.probe'")
      .bind()
      .first<{ n: number }>();
    if (Number(probe?.n ?? 0) === 0) return;

    const putRes = await putImage(db, id, dataUrl('image/png', pngBytes()));
    expect(putRes.status).toBe(200);
    const deleteRes = await deleteImage(db, id);
    expect(deleteRes.status).toBe(200);

    const rows = await db
      .prepare(
        `SELECT action, entity_type, entity_id FROM audit_log
          WHERE action IN ('product.image.update', 'product.image.delete')
          ORDER BY id ASC`,
      )
      .bind()
      .all<{ action: string; entity_type: string | null; entity_id: string | null }>();
    expect(rows.results.map((row) => row.action)).toEqual([
      'product.image.update',
      'product.image.delete',
    ]);
    for (const row of rows.results) {
      expect(row.entity_type).toBe('product');
      expect(String(row.entity_id)).toBe(String(id));
    }
  });
});

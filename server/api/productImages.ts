/**
 * Product images API (v3 Feature 10) — one SQLite BLOB per product.
 *
 * - `GET /api/products/:id/image` — raw image bytes (never JSON-wrapped)
 *   with `Content-Type` = stored mime, an immutable private cache header
 *   and `X-Content-Type-Options: nosniff`. Unknown product →
 *   `404 PRODUCT_NOT_FOUND`; known product without an image →
 *   `404 PRODUCT_IMAGE_NOT_FOUND`.
 * - `PUT /api/products/:id/image` — body `{ dataUrl: string }`, a base64
 *   data URL of type `image/jpeg`, `image/png` or `image/webp`. The
 *   decoded bytes must be 16..700 KiB and start with the magic bytes of
 *   the declared type; anything else → `422 VALIDATION_ERROR`
 *   (`details.reason` says which check failed). Upserts
 *   `product_images(product_id, mime, data, updated_at)`, writes audit
 *   `product.image.update`, returns the updated product DTO.
 * - `DELETE /api/products/:id/image` — removes the image row when
 *   present (an absent image is not an error), writes audit
 *   `product.image.delete`, returns the updated product DTO.
 *
 * Request bodies arrive as JSON via the shared `parseBody` helper, so the
 * global 1 MiB mutation-body cap (`MAX_REQUEST_BODY_BYTES`) applies; the
 * 700 KiB raw-image cap keeps a full `dataUrl` payload (~934 KiB) inside
 * that limit.
 */
import { z } from 'zod';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { getProductDto } from './products';

export interface ProductImagesEnv {
  DB: DatabaseHandle;
}

export interface ProductImagesContext {
  request: Request;
  env: ProductImagesEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

/** Raw image byte bounds (before base64). */
export const MIN_IMAGE_BYTES = 16;
export const MAX_IMAGE_BYTES = 700 * 1024;

/** `data:image/(jpeg|png|webp);base64,<payload>`. */
export const IMAGE_DATA_URL_PATTERN =
  /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;

const imageUploadBody = z.object({
  dataUrl: z.string().min(1),
});

type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp';

interface ProductImageRow {
  mime: string;
  data: unknown;
}

/**
 * Resolve the `:id` segment of `/api/products/:id/image`. Prefers route
 * `params.id`; falls back to the second-to-last URL segment (the last is
 * the literal `image`).
 */
function imageResourceId(context: ProductImagesContext): number | null {
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 2];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function productExists(db: DatabaseHandle, id: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT id FROM products WHERE id = ?')
    .bind(id)
    .first<{ id: number }>();
  return row !== null;
}

/** True when the leading bytes match the declared image type. */
export function magicBytesMatch(mime: string, bytes: Uint8Array): boolean {
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (mime === 'image/webp') {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && // R
      bytes[1] === 0x49 && // I
      bytes[2] === 0x46 && // F
      bytes[3] === 0x46 && // F
      bytes[8] === 0x57 && // W
      bytes[9] === 0x45 && // E
      bytes[10] === 0x42 && // B
      bytes[11] === 0x50 // P
    );
  }
  return false;
}

type DecodeResult =
  | { ok: true; mime: ImageMime; bytes: Uint8Array }
  | { ok: false; reason: string; message: string };

/** Validate + decode a base64 image data URL. */
export function decodeImageDataUrl(dataUrl: string): DecodeResult {
  const match = IMAGE_DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    return {
      ok: false,
      reason: 'INVALID_DATA_URL',
      message: 'dataUrl must be a base64 data URL of type image/jpeg, image/png or image/webp',
    };
  }
  const mime = match[1] as ImageMime;
  const bytes = new Uint8Array(Buffer.from(match[2], 'base64'));
  if (bytes.byteLength < MIN_IMAGE_BYTES) {
    return {
      ok: false,
      reason: 'IMAGE_TOO_SMALL',
      message: `Image must be at least ${MIN_IMAGE_BYTES} bytes`,
    };
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      reason: 'IMAGE_TOO_LARGE',
      message: `Image must be at most ${MAX_IMAGE_BYTES} bytes`,
    };
  }
  if (!magicBytesMatch(mime, bytes)) {
    return {
      ok: false,
      reason: 'MAGIC_BYTES_MISMATCH',
      message: 'Image content does not match the declared image type',
    };
  }
  return { ok: true, mime, bytes };
}

/** Normalize a SQLite BLOB value (Uint8Array/Buffer/ArrayBuffer) to bytes. */
function blobToBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  throw new Error('Unsupported BLOB value');
}

/** Copy into a fresh ArrayBuffer (a valid `Response` body across runtimes). */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** `GET /api/products/:id/image` — raw image bytes. */
export async function onRequestGetImage(context: ProductImagesContext): Promise<Response> {
  const id = imageResourceId(context);
  if (id === null) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }

  const db = dbFromEnv(context.env);
  if (!(await productExists(db, id))) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }

  const row = await db
    .prepare('SELECT mime, data FROM product_images WHERE product_id = ?')
    .bind(id)
    .first<ProductImageRow>();
  if (!row) {
    return fail('PRODUCT_IMAGE_NOT_FOUND', 404, 'Product image not found');
  }

  try {
    const bytes = blobToBytes(row.data);
    return new Response(toArrayBuffer(bytes), {
      status: 200,
      headers: {
        'Content-Type': row.mime,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to read product image');
  }
}

/** `PUT /api/products/:id/image` — upload/replace `{ dataUrl }`. */
export async function onRequestPutImage(context: ProductImagesContext): Promise<Response> {
  const id = imageResourceId(context);
  if (id === null) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }

  const parsed = await parseBody(imageUploadBody, context.request);
  if (!parsed.ok) return parsed.response;

  const decoded = decodeImageDataUrl(parsed.data.dataUrl);
  if (!decoded.ok) {
    return fail('VALIDATION_ERROR', 422, decoded.message, { reason: decoded.reason });
  }

  const db = dbFromEnv(context.env);
  if (!(await productExists(db, id))) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }

  try {
    await db
      .prepare(
        `INSERT INTO product_images (product_id, mime, data, updated_at)
         VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
         ON CONFLICT(product_id) DO UPDATE SET
           mime = excluded.mime,
           data = excluded.data,
           updated_at = excluded.updated_at`,
      )
      .bind(id, decoded.mime, decoded.bytes)
      .run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to save product image');
  }

  await writeAudit(db, context.data.actor ?? context.data, {
    action: 'product.image.update',
    entityType: 'product',
    entityId: id,
    summary: 'Product image updated',
    metadata: { mime: decoded.mime, bytes: decoded.bytes.byteLength },
  });

  const dto = await getProductDto(db, id);
  if (!dto) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }
  return json(dto);
}

/** `DELETE /api/products/:id/image` — remove the image (idempotent). */
export async function onRequestDeleteImage(context: ProductImagesContext): Promise<Response> {
  const id = imageResourceId(context);
  if (id === null) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }

  const db = dbFromEnv(context.env);
  if (!(await productExists(db, id))) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }

  try {
    await db
      .prepare('DELETE FROM product_images WHERE product_id = ?')
      .bind(id)
      .run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete product image');
  }

  await writeAudit(db, context.data.actor ?? context.data, {
    action: 'product.image.delete',
    entityType: 'product',
    entityId: id,
    summary: 'Product image deleted',
  });

  const dto = await getProductDto(db, id);
  if (!dto) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found');
  }
  return json(dto);
}

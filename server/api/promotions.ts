/**
 * Promotions API (Barhomnz 3.0, docs/v3/CONTRACT.md feature 6).
 *
 * Routes (wired by `server/routes.mjs`):
 * - `GET /api/promotions?activeNow=1` — all rules ordered by id, or only
 *   those active now (active flag + current time within [startsAt, endsAt]).
 * - `POST /api/promotions` — create; `201 PromotionDto`.
 * - `PATCH /api/promotions/:id` — partial update; `404 PROMOTION_NOT_FOUND`.
 * - `DELETE /api/promotions/:id` — `{ deleted: id }`; `404 PROMOTION_NOT_FOUND`.
 *
 * DTO (camelCase): `{ id, name, type, targetType, productId, categoryId,
 * percentBp, amountUsdCents, minQty, buyQty, getQty, active, startsAt,
 * endsAt, createdAt, updatedAt }` where `active` is a boolean and the
 * window bounds are integer epoch milliseconds (or null = open).
 *
 * Validation is `400 VALIDATION_ERROR`: type/target enums, target
 * consistency (product/category must exist), `percent_off` percentBp
 * 1..10000, `amount_off` amountUsdCents > 0, `buy_x_get_y` buyQty/getQty
 * >= 1, minQty >= 1, name trimmed 1..120, endsAt >= startsAt.
 *
 * Mutations write audit rows (`promotion.create`, `promotion.update`,
 * `promotion.delete`) with the before/after DTO.
 */
import { z } from 'zod';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { writeAudit, type AuditEntry } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface PromotionsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface PromotionsContext {
  request: Request;
  env: PromotionsEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export type PromotionType = 'percent_off' | 'amount_off' | 'buy_x_get_y';
export type PromotionTargetType = 'all' | 'product' | 'category';

export interface PromotionDto {
  id: number;
  name: string;
  type: PromotionType;
  targetType: PromotionTargetType;
  productId: number | null;
  categoryId: number | null;
  percentBp: number;
  amountUsdCents: number;
  minQty: number;
  buyQty: number;
  getQty: number;
  active: boolean;
  startsAt: number | null;
  endsAt: number | null;
  createdAt: string;
  updatedAt: string;
}

interface PromotionRow {
  id: number;
  name: string;
  type: PromotionType;
  target_type: PromotionTargetType;
  product_id: number | null;
  category_id: number | null;
  percent_bp: number;
  amount_usd_cents: number;
  min_qty: number;
  buy_qty: number;
  get_qty: number;
  active: number;
  starts_at: number | null;
  ends_at: number | null;
  created_at: string;
  updated_at: string;
}

const PROMOTION_SELECT = `
  SELECT id, name, type, target_type, product_id, category_id,
         percent_bp, amount_usd_cents, min_qty, buy_qty, get_qty,
         active, starts_at, ends_at, created_at, updated_at
    FROM promotions`;

const PROMOTION_TYPES = ['percent_off', 'amount_off', 'buy_x_get_y'] as const;
const TARGET_TYPES = ['all', 'product', 'category'] as const;

const safeInt = z
  .number()
  .int()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');
const nonNegativeSafeInt = safeInt.refine((value) => value >= 0, 'must be non-negative');
const positiveSafeInt = safeInt.refine((value) => value > 0, 'must be positive');

const promotionBaseShape = {
  name: z.string().trim().min(1).max(120),
  type: z.enum(PROMOTION_TYPES),
  targetType: z.enum(TARGET_TYPES).optional(),
  productId: positiveSafeInt.nullable().optional(),
  categoryId: positiveSafeInt.nullable().optional(),
  percentBp: nonNegativeSafeInt.refine((value) => value <= 10000, 'must be <= 10000').optional(),
  amountUsdCents: nonNegativeSafeInt.optional(),
  minQty: positiveSafeInt.optional(),
  buyQty: positiveSafeInt.optional(),
  getQty: positiveSafeInt.optional(),
  active: z.boolean().optional(),
  startsAt: safeInt.nullable().optional(),
  endsAt: safeInt.nullable().optional(),
};

const promotionCreateBody = z.object(promotionBaseShape);
const promotionPatchBody = z.object(promotionBaseShape).partial();

interface PromotionValues {
  name: string;
  type: PromotionType;
  targetType: PromotionTargetType;
  productId: number | null;
  categoryId: number | null;
  percentBp: number;
  amountUsdCents: number;
  minQty: number;
  buyQty: number;
  getQty: number;
  active: boolean;
  startsAt: number | null;
  endsAt: number | null;
}

function toDto(row: PromotionRow): PromotionDto {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    targetType: row.target_type,
    productId: row.product_id ?? null,
    categoryId: row.category_id ?? null,
    percentBp: row.percent_bp,
    amountUsdCents: row.amount_usd_cents,
    minQty: row.min_qty,
    buyQty: row.buy_qty,
    getQty: row.get_qty,
    active: row.active === 1,
    startsAt: row.starts_at ?? null,
    endsAt: row.ends_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

function valuesFromRow(row: PromotionRow): PromotionValues {
  return {
    name: row.name,
    type: row.type,
    targetType: row.target_type,
    productId: row.product_id ?? null,
    categoryId: row.category_id ?? null,
    percentBp: row.percent_bp,
    amountUsdCents: row.amount_usd_cents,
    minQty: row.min_qty,
    buyQty: row.buy_qty,
    getQty: row.get_qty,
    active: row.active === 1,
    startsAt: row.starts_at ?? null,
    endsAt: row.ends_at ?? null,
  };
}

function validationError(message: string, details?: unknown): Response {
  return fail('VALIDATION_ERROR', 400, message, details);
}

/**
 * Validate the effective (post-merge) promotion values and normalize the
 * target columns, returning the row values to store or a 400 response.
 */
async function validateValues(
  db: DatabaseHandle,
  values: PromotionValues,
): Promise<{ ok: true; values: PromotionValues } | { ok: false; response: Response }> {
  const name = values.name.trim();
  if (name.length < 1 || name.length > 120) {
    return {
      ok: false,
      response: validationError('name must be 1 to 120 characters', { field: 'name' }),
    };
  }
  if (!PROMOTION_TYPES.includes(values.type)) {
    return { ok: false, response: validationError('type is invalid', { field: 'type' }) };
  }
  if (!TARGET_TYPES.includes(values.targetType)) {
    return {
      ok: false,
      response: validationError('targetType is invalid', { field: 'targetType' }),
    };
  }
  const checkPositiveInt = (value: number, field: string): Response | null =>
    !Number.isSafeInteger(value) || value < 1
      ? validationError(`${field} must be an integer >= 1`, { field })
      : null;

  for (const [value, field] of [
    [values.minQty, 'minQty'],
    [values.buyQty, 'buyQty'],
    [values.getQty, 'getQty'],
  ] as const) {
    const error = checkPositiveInt(value, field);
    if (error) return { ok: false, response: error };
  }
  if (
    !Number.isSafeInteger(values.percentBp) ||
    values.percentBp < 0 ||
    values.percentBp > 10000
  ) {
    return {
      ok: false,
      response: validationError('percentBp must be an integer between 0 and 10000', {
        field: 'percentBp',
      }),
    };
  }
  if (!Number.isSafeInteger(values.amountUsdCents) || values.amountUsdCents < 0) {
    return {
      ok: false,
      response: validationError('amountUsdCents must be a non-negative safe integer', {
        field: 'amountUsdCents',
      }),
    };
  }
  if (values.type === 'percent_off') {
    if (
      !Number.isSafeInteger(values.percentBp) ||
      values.percentBp < 1 ||
      values.percentBp > 10000
    ) {
      return {
        ok: false,
        response: validationError('percentBp must be an integer between 1 and 10000', {
          field: 'percentBp',
        }),
      };
    }
  } else if (values.type === 'amount_off') {
    if (!Number.isSafeInteger(values.amountUsdCents) || values.amountUsdCents <= 0) {
      return {
        ok: false,
        response: validationError('amountUsdCents must be a positive integer', {
          field: 'amountUsdCents',
        }),
      };
    }
  }
  if (values.startsAt !== null && !Number.isSafeInteger(values.startsAt)) {
    return {
      ok: false,
      response: validationError('startsAt must be an integer epoch ms or null', {
        field: 'startsAt',
      }),
    };
  }
  if (values.endsAt !== null && !Number.isSafeInteger(values.endsAt)) {
    return {
      ok: false,
      response: validationError('endsAt must be an integer epoch ms or null', {
        field: 'endsAt',
      }),
    };
  }
  if (
    values.startsAt !== null &&
    values.endsAt !== null &&
    values.endsAt < values.startsAt
  ) {
    return {
      ok: false,
      response: validationError('endsAt must be greater than or equal to startsAt', {
        field: 'endsAt',
      }),
    };
  }

  let productId: number | null = null;
  let categoryId: number | null = null;
  if (values.targetType === 'product') {
    if (values.productId === null || !Number.isSafeInteger(values.productId) || values.productId < 1) {
      return {
        ok: false,
        response: validationError('productId is required for a product-targeted promotion', {
          field: 'productId',
        }),
      };
    }
    const product = await db
      .prepare('SELECT id FROM products WHERE id = ?')
      .bind(values.productId)
      .first<{ id: number }>();
    if (!product) {
      return {
        ok: false,
        response: validationError('productId does not reference an existing product', {
          field: 'productId',
          productId: values.productId,
        }),
      };
    }
    productId = values.productId;
  } else if (values.targetType === 'category') {
    if (
      values.categoryId === null ||
      !Number.isSafeInteger(values.categoryId) ||
      values.categoryId < 1
    ) {
      return {
        ok: false,
        response: validationError('categoryId is required for a category-targeted promotion', {
          field: 'categoryId',
        }),
      };
    }
    const category = await db
      .prepare('SELECT id FROM categories WHERE id = ?')
      .bind(values.categoryId)
      .first<{ id: number }>();
    if (!category) {
      return {
        ok: false,
        response: validationError('categoryId does not reference an existing category', {
          field: 'categoryId',
          categoryId: values.categoryId,
        }),
      };
    }
    categoryId = values.categoryId;
  }

  return {
    ok: true,
    values: {
      ...values,
      name,
      productId,
      categoryId,
    },
  };
}

function resourceId(context: PromotionsContext): number | null {
  const segments = new URL(context.request.url).pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 1];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function fetchPromotion(db: DatabaseHandle, id: number): Promise<PromotionRow | null> {
  return db
    .prepare(`${PROMOTION_SELECT} WHERE id = ?`)
    .bind(id)
    .first<PromotionRow>();
}

async function recordAudit(
  db: DatabaseHandle,
  actor: Actor | undefined,
  entry: AuditEntry,
): Promise<void> {
  try {
    await writeAudit(db, actor ?? null, entry);
  } catch (err) {
    console.error('promotion audit failed', err);
  }
}

function isConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /CHECK constraint failed|FOREIGN KEY constraint failed/i.test(message);
}

/** `GET /api/promotions?activeNow=1` — list all rules or only active now. */
export async function onRequestGet(context: PromotionsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const activeNowParam = (url.searchParams.get('activeNow') ?? '').trim().toLowerCase();
  const activeNow = activeNowParam === '1' || activeNowParam === 'true';

  let rows: PromotionRow[];
  if (activeNow) {
    const now = Date.now();
    const { results } = await db
      .prepare(
        `${PROMOTION_SELECT}
          WHERE active = 1
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (ends_at IS NULL OR ends_at >= ?)
          ORDER BY id ASC`,
      )
      .bind(now, now)
      .all<PromotionRow>();
    rows = results;
  } else {
    const { results } = await db
      .prepare(`${PROMOTION_SELECT} ORDER BY id ASC`)
      .bind()
      .all<PromotionRow>();
    rows = results;
  }
  return json(rows.map(toDto));
}

/** `POST /api/promotions` — create a promotion (201). */
export async function onRequestPost(context: PromotionsContext): Promise<Response> {
  const parsed = await parseBody(promotionCreateBody, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const checked = await validateValues(db, {
    name: data.name,
    type: data.type,
    targetType: data.targetType ?? 'all',
    productId: data.productId ?? null,
    categoryId: data.categoryId ?? null,
    percentBp: data.percentBp ?? 0,
    amountUsdCents: data.amountUsdCents ?? 0,
    minQty: data.minQty ?? 1,
    buyQty: data.buyQty ?? 1,
    getQty: data.getQty ?? 1,
    active: data.active ?? true,
    startsAt: data.startsAt ?? null,
    endsAt: data.endsAt ?? null,
  });
  if (!checked.ok) return checked.response;
  const values = checked.values;

  let id: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO promotions
           (name, type, target_type, product_id, category_id, percent_bp,
            amount_usd_cents, min_qty, buy_qty, get_qty, active, starts_at, ends_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        values.name,
        values.type,
        values.targetType,
        values.productId,
        values.categoryId,
        values.percentBp,
        values.amountUsdCents,
        values.minQty,
        values.buyQty,
        values.getQty,
        values.active ? 1 : 0,
        values.startsAt,
        values.endsAt,
      )
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    if (isConstraintError(err)) {
      return validationError('Promotion violates a database constraint');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create promotion');
  }

  const row = await fetchPromotion(db, id);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create promotion');
  }
  const dto = toDto(row);
  await recordAudit(db, context.data?.actor, {
    action: 'promotion.create',
    entityType: 'promotion',
    entityId: dto.id,
    summary: `إنشاء عرض ${dto.name}`,
    after: dto,
  });
  return json(dto, 201);
}

/** `PATCH /api/promotions/:id` — partial update. */
export async function onRequestPatch(context: PromotionsContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('PROMOTION_NOT_FOUND', 404, 'Promotion not found');
  }
  const db = dbFromEnv(context.env);
  const existing = await fetchPromotion(db, id);
  if (!existing) {
    return fail('PROMOTION_NOT_FOUND', 404, 'Promotion not found', { id });
  }

  const parsed = await parseBody(promotionPatchBody, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const current = valuesFromRow(existing);
  const merged: PromotionValues = {
    name: data.name === undefined ? current.name : data.name,
    type: data.type === undefined ? current.type : data.type,
    targetType: data.targetType === undefined ? current.targetType : data.targetType,
    productId: data.productId === undefined ? current.productId : data.productId,
    categoryId: data.categoryId === undefined ? current.categoryId : data.categoryId,
    percentBp: data.percentBp === undefined ? current.percentBp : data.percentBp,
    amountUsdCents:
      data.amountUsdCents === undefined ? current.amountUsdCents : data.amountUsdCents,
    minQty: data.minQty === undefined ? current.minQty : data.minQty,
    buyQty: data.buyQty === undefined ? current.buyQty : data.buyQty,
    getQty: data.getQty === undefined ? current.getQty : data.getQty,
    active: data.active === undefined ? current.active : data.active,
    startsAt: data.startsAt === undefined ? current.startsAt : data.startsAt,
    endsAt: data.endsAt === undefined ? current.endsAt : data.endsAt,
  };
  const checked = await validateValues(db, merged);
  if (!checked.ok) return checked.response;
  const values = checked.values;
  const before = toDto(existing);

  try {
    await db
      .prepare(
        `UPDATE promotions
            SET name = ?, type = ?, target_type = ?, product_id = ?, category_id = ?,
                percent_bp = ?, amount_usd_cents = ?, min_qty = ?, buy_qty = ?,
                get_qty = ?, active = ?, starts_at = ?, ends_at = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(
        values.name,
        values.type,
        values.targetType,
        values.productId,
        values.categoryId,
        values.percentBp,
        values.amountUsdCents,
        values.minQty,
        values.buyQty,
        values.getQty,
        values.active ? 1 : 0,
        values.startsAt,
        values.endsAt,
        id,
      )
      .run();
  } catch (err) {
    if (isConstraintError(err)) {
      return validationError('Promotion violates a database constraint');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update promotion');
  }

  const row = await fetchPromotion(db, id);
  if (!row) {
    return fail('PROMOTION_NOT_FOUND', 404, 'Promotion not found', { id });
  }
  const after = toDto(row);
  await recordAudit(db, context.data?.actor, {
    action: 'promotion.update',
    entityType: 'promotion',
    entityId: id,
    summary: `تعديل عرض ${after.name}`,
    before,
    after,
  });
  return json(after);
}

/** `DELETE /api/promotions/:id` — remove a promotion. */
export async function onRequestDelete(context: PromotionsContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('PROMOTION_NOT_FOUND', 404, 'Promotion not found');
  }
  const db = dbFromEnv(context.env);
  const existing = await fetchPromotion(db, id);
  if (!existing) {
    return fail('PROMOTION_NOT_FOUND', 404, 'Promotion not found', { id });
  }
  try {
    await db.prepare('DELETE FROM promotions WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete promotion');
  }
  const before = toDto(existing);
  await recordAudit(db, context.data?.actor, {
    action: 'promotion.delete',
    entityType: 'promotion',
    entityId: id,
    summary: `حذف عرض ${before.name}`,
    before,
  });
  return json({ deleted: id });
}

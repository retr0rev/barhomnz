/// <reference types="@cloudflare/workers-types" />
/**
 * Categories API (Task 6 backend).
 *
 * - `GET /api/categories` — active categories only, unless
 *   `?includeInactive=1` is given.
 * - `POST /api/categories` — validated by the shared `categoryCreate`
 *   schema; returns the created DTO with 201.
 * - `PATCH /api/categories/:id` — partial `nameEn`/`nameAr`/`active`
 *   update. Archiving is `active: false`; there is deliberately no
 *   DELETE handler (referenced rows are archived, never deleted).
 *   After merging the patch at least one name must remain, else 422.
 *
 * DTO (camelCase): `{ id, nameEn, nameAr, active }` where names are
 * `null` when unset and `active` is a boolean.
 */
import { z } from 'zod';
import { categoryCreate, parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface CategoriesEnv {
  DB: D1Database;
}

export interface CategoriesContext {
  request: Request;
  env: CategoriesEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface CategoryRow {
  id: number;
  name_en: string | null;
  name_ar: string | null;
  active: number;
}

interface CategoryDto {
  id: number;
  nameEn: string | null;
  nameAr: string | null;
  active: boolean;
}

/** Partial update payload for `PATCH /api/categories/:id`. */
const categoryPatch = z.object({
  nameEn: z.string().trim().max(120).nullable().optional(),
  nameAr: z.string().trim().max(120).nullable().optional(),
  active: z.boolean().optional(),
});

function toDto(row: CategoryRow): CategoryDto {
  return {
    id: row.id,
    nameEn: row.name_en?.trim() ? row.name_en : null,
    nameAr: row.name_ar?.trim() ? row.name_ar : null,
    active: row.active === 1,
  };
}

/** Trim a localized name; empty/missing becomes `null` (DTO + DB form). */
function normalizeName(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * Resolve the `:id` route segment. Prefers the Pages `params.id`
 * (dynamic-route file) and falls back to the last URL path segment so
 * the same handler works however it was routed.
 */
function resourceId(context: CategoriesContext): number | null {
  const fromParams = context.params?.id;
  const candidate =
    fromParams ??
    new URL(context.request.url).pathname.split('/').filter(Boolean).pop();
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function fetchCategory(db: D1Database, id: number): Promise<CategoryRow | null> {
  return db
    .prepare('SELECT id, name_en, name_ar, active FROM categories WHERE id = ?')
    .bind(id)
    .first<CategoryRow>();
}

/**
 * `DELETE /api/categories/:id` — delete a category that no product uses.
 *
 * `products.category_id` references the category, so a category still in
 * use is refused (409) with the count. Move or delete its products first,
 * or deactivate the category (`PATCH { active: false }`) to hide it from
 * the POS without touching the catalogue.
 */
export async function onRequestDelete(context: CategoriesContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchCategory(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }

  const used = await db
    .prepare('SELECT COUNT(*) AS n FROM products WHERE category_id = ?')
    .bind(id)
    .first<{ n: number }>();
  const productCount = Number(used?.n ?? 0);

  if (productCount > 0) {
    return fail(
      'CATEGORY_IN_USE',
      409,
      'This category still has products. Move them to another category first.',
      { products: productCount },
    );
  }

  try {
    await db.prepare('DELETE FROM categories WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete category');
  }

  return json({ deleted: id });
}

export async function onRequestGet(context: CategoriesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const includeInactive = url.searchParams.get('includeInactive') === '1';

  const { results } = includeInactive
    ? await db
        .prepare('SELECT id, name_en, name_ar, active FROM categories ORDER BY id ASC')
        .all<CategoryRow>()
    : await db
        .prepare(
          'SELECT id, name_en, name_ar, active FROM categories WHERE active = 1 ORDER BY id ASC',
        )
        .all<CategoryRow>();

  return json(results.map(toDto));
}

export async function onRequestPost(context: CategoriesContext): Promise<Response> {
  const parsed = await parseBody(categoryCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const nameEn = normalizeName(data.nameEn);
  const nameAr = normalizeName(data.nameAr);
  // `categoryCreate` already enforces >= 1 name (400); this guards the
  // POST contract independently of the schema refine.
  if (!nameEn && !nameAr) {
    return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
  }

  const db = dbFromEnv(context.env);
  let id: number;
  try {
    const result = await db
      .prepare('INSERT INTO categories (name_en, name_ar, active) VALUES (?, ?, ?)')
      .bind(nameEn, nameAr, data.active === false ? 0 : 1)
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/check constraint/i.test(message)) {
      return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create category');
  }

  const row = await fetchCategory(db, id);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create category');
  }
  return json(toDto(row), 201);
}

export async function onRequestPatch(context: CategoriesContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchCategory(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }

  const parsed = await parseBody(categoryPatch, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const nameEn = data.nameEn === undefined ? normalizeName(existing.name_en) : normalizeName(data.nameEn);
  const nameAr = data.nameAr === undefined ? normalizeName(existing.name_ar) : normalizeName(data.nameAr);
  if (!nameEn && !nameAr) {
    return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
  }

  const active = data.active === undefined ? existing.active : data.active ? 1 : 0;

  let row: CategoryRow | null;
  try {
    await db
      .prepare(
        `UPDATE categories
            SET name_en = ?, name_ar = ?, active = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(nameEn, nameAr, active, id)
      .run();
    row = await fetchCategory(db, id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/check constraint/i.test(message)) {
      return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update category');
  }

  if (!row) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }
  return json(toDto(row));
}

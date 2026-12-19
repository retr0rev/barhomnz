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
 * DTO (camelCase): `{ id, nameEn, nameAr, active, color, icon, sortOrder,
 * parentId }` where names and `parentId` are `null` when unset and `active`
 * is a boolean.
 *
 * v2 additions: `color` (`#RRGGBB`, default `#4F46E5`), `icon`
 * (string <= 40, default `package`), `sortOrder` (int, default 0).
 * v4.1 (migration 0020) additions: optional `parentId` for the item tree.
 * The parent must exist, cannot be the category itself and cannot be a
 * descendant (cycle guard). A category with children cannot be deleted
 * (`CATEGORY_HAS_CHILDREN`, 422). The queries tolerate databases where the
 * additive `parent_id` column has not been migrated yet (parentId is null).
 */
import { parseBody } from '../../shared/validation';
import { categoryCreateV2, categoryPatchV2 } from '../../shared/v2-catalog';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface CategoriesEnv {
  DB: DatabaseHandle;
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
  color: string | null;
  icon: string | null;
  sort_order: number;
  parent_id: number | null;
}

interface CategoryDto {
  id: number;
  nameEn: string | null;
  nameAr: string | null;
  active: boolean;
  color: string;
  icon: string;
  sortOrder: number;
  parentId: number | null;
}

const DEFAULT_CATEGORY_COLOR = '#4F46E5';
const DEFAULT_CATEGORY_ICON = 'package';

const parentColumnCache = new WeakMap<object, boolean>();

/** True when migration 0020 added `categories.parent_id`. */
async function hasParentColumn(db: DatabaseHandle): Promise<boolean> {
  const key = db as object;
  const cached = parentColumnCache.get(key);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    const { results } = await db
      .prepare('PRAGMA table_info(categories)')
      .bind()
      .all<{ name: string }>();
    exists = results.some((row) => row.name === 'parent_id');
  } catch {
    exists = false;
  }
  parentColumnCache.set(key, exists);
  return exists;
}

function categorySelect(hasParent: boolean): string {
  const parentExpr = hasParent ? 'parent_id' : 'NULL AS parent_id';
  return `SELECT id, name_en, name_ar, active, color, icon, sort_order, ${parentExpr} FROM categories`;
}

function normalizeIcon(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? '';
  return trimmed || DEFAULT_CATEGORY_ICON;
}

function toDto(row: CategoryRow): CategoryDto {
  return {
    id: row.id,
    nameEn: row.name_en?.trim() ? row.name_en : null,
    nameAr: row.name_ar?.trim() ? row.name_ar : null,
    active: row.active === 1,
    color: row.color?.trim() ? row.color : DEFAULT_CATEGORY_COLOR,
    icon: row.icon?.trim() ? row.icon : DEFAULT_CATEGORY_ICON,
    sortOrder: row.sort_order ?? 0,
    parentId: row.parent_id ?? null,
  };
}

/** Trim a localized name; empty/missing becomes `null` (DTO + DB form). */
function normalizeName(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * Resolve the `:id` route segment. Prefers the route `params.id`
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

async function fetchCategory(
  db: DatabaseHandle,
  id: number,
  hasParent?: boolean,
): Promise<CategoryRow | null> {
  const parentAvailable = hasParent ?? (await hasParentColumn(db));
  return db
    .prepare(`${categorySelect(parentAvailable)} WHERE id = ?`)
    .bind(id)
    .first<CategoryRow>();
}

/**
 * Validate a requested parent for create (selfId null) or patch.
 * Returns an error Response when invalid, otherwise null.
 */
async function validateParentChoice(
  db: DatabaseHandle,
  hasParent: boolean,
  parentId: number,
  selfId: number | null,
): Promise<Response | null> {
  if (!hasParent) {
    return fail(
      'VALIDATION_ERROR',
      422,
      'Category hierarchy is not available on this database yet',
      { parentId },
    );
  }
  if (selfId !== null && parentId === selfId) {
    return fail('INVALID_PARENT', 422, 'A category cannot be its own parent', { parentId });
  }
  const parent = await db
    .prepare('SELECT id FROM categories WHERE id = ?')
    .bind(parentId)
    .first<{ id: number }>();
  if (!parent) {
    return fail('INVALID_PARENT', 422, 'Parent category not found', { parentId });
  }
  if (selfId !== null) {
    // Walk up the ancestor chain: reaching selfId means parent is a descendant.
    let cursor: number | null = parentId;
    const seen = new Set<number>();
    while (cursor !== null && !seen.has(cursor)) {
      if (cursor === selfId) {
        return fail(
          'INVALID_PARENT',
          422,
          'Parent category cannot be a descendant of this category',
          { parentId },
        );
      }
      seen.add(cursor);
      const row: { parent_id: number | null } | null = await db
        .prepare('SELECT parent_id FROM categories WHERE id = ?')
        .bind(cursor)
        .first<{ parent_id: number | null }>();
      cursor = row?.parent_id ?? null;
    }
  }
  return null;
}

/**
 * `DELETE /api/categories/:id` — delete a category that no product uses.
 *
 * `products.category_id` references the category, so a category still in
 * use is refused (409) with the count. Move or delete its products first,
 * or deactivate the category (`PATCH { active: false }`) to hide it from
 * the POS without touching the catalogue.
 * A category that still has child categories is refused with 422
 * `CATEGORY_HAS_CHILDREN` until its children are moved or detached.
 */
export async function onRequestDelete(context: CategoriesContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }

  const db = dbFromEnv(context.env);
  const parentAvailable = await hasParentColumn(db);
  const existing = await fetchCategory(db, id, parentAvailable);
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

  if (parentAvailable) {
    const children = await db
      .prepare('SELECT COUNT(*) AS n FROM categories WHERE parent_id = ?')
      .bind(id)
      .first<{ n: number }>();
    const childCount = Number(children?.n ?? 0);
    if (childCount > 0) {
      return fail(
        'CATEGORY_HAS_CHILDREN',
        422,
        'This category still has subcategories. Move or delete them first.',
        { children: childCount },
      );
    }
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
  const parentAvailable = await hasParentColumn(db);
  const select = categorySelect(parentAvailable);

  const { results } = includeInactive
    ? await db.prepare(`${select} ORDER BY id ASC`).all<CategoryRow>()
    : await db
        .prepare(`${select} WHERE active = 1 ORDER BY id ASC`)
        .all<CategoryRow>();

  return json(results.map(toDto));
}

export async function onRequestPost(context: CategoriesContext): Promise<Response> {
  const parsed = await parseBody(categoryCreateV2, context.request);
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
  const parentAvailable = await hasParentColumn(db);
  const requestedParent = data.parentId ?? null;
  if (requestedParent !== null) {
    if (!parentAvailable) {
      return fail(
        'VALIDATION_ERROR',
        422,
        'Category hierarchy is not available on this database yet',
        { parentId: requestedParent },
      );
    }
    const invalid = await validateParentChoice(db, parentAvailable, requestedParent, null);
    if (invalid) return invalid;
  }

  let id: number;
  try {
    const result = parentAvailable
      ? await db
          .prepare(
            `INSERT INTO categories (name_en, name_ar, active, color, icon, sort_order, parent_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            nameEn,
            nameAr,
            data.active === false ? 0 : 1,
            data.color ?? DEFAULT_CATEGORY_COLOR,
            normalizeIcon(data.icon),
            data.sortOrder ?? 0,
            requestedParent,
          )
          .run()
      : await db
          .prepare(
            `INSERT INTO categories (name_en, name_ar, active, color, icon, sort_order)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            nameEn,
            nameAr,
            data.active === false ? 0 : 1,
            data.color ?? DEFAULT_CATEGORY_COLOR,
            normalizeIcon(data.icon),
            data.sortOrder ?? 0,
          )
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

  const row = await fetchCategory(db, id, parentAvailable);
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
  const parentAvailable = await hasParentColumn(db);
  const existing = await fetchCategory(db, id, parentAvailable);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Category not found');
  }

  const parsed = await parseBody(categoryPatchV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const nameEn = data.nameEn === undefined ? normalizeName(existing.name_en) : normalizeName(data.nameEn);
  const nameAr = data.nameAr === undefined ? normalizeName(existing.name_ar) : normalizeName(data.nameAr);
  if (!nameEn && !nameAr) {
    return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
  }

  const active = data.active === undefined ? existing.active : data.active ? 1 : 0;
  const color =
    data.color === undefined ? existing.color ?? DEFAULT_CATEGORY_COLOR : data.color;
  const icon =
    data.icon === undefined ? normalizeIcon(existing.icon) : normalizeIcon(data.icon);
  const sortOrder =
    data.sortOrder === undefined ? existing.sort_order ?? 0 : data.sortOrder;

  let nextParent: number | null = existing.parent_id ?? null;
  if (data.parentId !== undefined) {
    if (data.parentId === null) {
      nextParent = null;
    } else {
      if (parentAvailable) {
        const invalid = await validateParentChoice(db, parentAvailable, data.parentId, id);
        if (invalid) return invalid;
      }
      nextParent = data.parentId;
    }
  }

  let row: CategoryRow | null;
  try {
    if (parentAvailable) {
      await db
        .prepare(
          `UPDATE categories
              SET name_en = ?, name_ar = ?, active = ?, color = ?, icon = ?,
                  sort_order = ?, parent_id = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(nameEn, nameAr, active, color, icon, sortOrder, nextParent, id)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE categories
              SET name_en = ?, name_ar = ?, active = ?, color = ?, icon = ?,
                  sort_order = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(nameEn, nameAr, active, color, icon, sortOrder, id)
        .run();
    }
    row = await fetchCategory(db, id, parentAvailable);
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

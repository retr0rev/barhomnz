/**
 * Products API (Task 6 backend).
 *
 * - `GET /api/products?q=&categoryId=&active=` — `active` defaults to
 *   `'1'` (active products only); `'0'` lists archived products and
 *   `'all'` applies no active filter. `q` matches SKU / nameEn /
 *   nameAr (case-insensitive substring for ASCII, via `LIKE`).
 * - `POST /api/products` — validated by the shared `productCreate`
 *   schema → 201 DTO. A case-insensitive duplicate SKU is caught from
 *   the DB unique index (`idx_products_sku_nocase`) and returned as
 *   `409 { code: 'SKU_CONFLICT' }`. Opening stock (spec §11 builder
 *   call): when `onHand > 0`, the same `db.batch()` inserts an
 *   `inventory_movements` row of type `adjustment`, reason
 *   `count_correction`, note `opening stock`, actor = the
 *   authenticated actor's email (`context.data.actor.email`,
 *   set by the auth middleware).
 * - `PATCH /api/products/:id` — partial fields, including `active`
 *   (archive) and SKU changes (same 409 handling). `onHand` is NOT
 *   patchable: it is deliberately absent from the patch schema (Zod
 *   strips unknown keys), so a supplied `onHand` is ignored —
 *   quantities change only via purchases, sales/refunds and the
 *   Task 7 adjustment endpoint.
 * - `POST /api/products/:id/adjust` — Task 7 stock adjustment,
 *   validated by the shared `adjustmentCreate` schema
 *   (`{ clientRequestId, delta ≠ 0 int, reason, note? }`). Unknown
 *   product → 404; a resulting `on_hand < 0` → `422 INSUFFICIENT_STOCK`
 *   with no writes. Otherwise one `db.batch()`: `on_hand += delta` + an
 *   `adjustment` `inventory_movements` row (actor =
 *   `ctx.data.actor.email`, reference = the product) keyed by
 *   `client_request_id`. A replayed key returns the current product DTO
 *   (200) without touching stock; the `on_hand >= 0` CHECK aborts the
 *   batch as the concurrent-race backstop. Returns the updated product
 *   DTO.
 *
 * DTO (camelCase): `{ id, sku, nameEn, nameAr, categoryId,
 * costUsdCents, onHand, binLabel, reorderPoint, unit, baseUnit,
 * unitFactors, weightGrams, active, salePriceUsdCents, barcode,
 * description, taxRateBp, isFavorite, lowStockThreshold,
 * categoryNameEn, categoryNameAr, categoryColor, categoryIcon }`.
 *
 * v2 additions: barcode uniqueness maps to `409 BARCODE_CONFLICT`;
 * `POST /api/products/generate-barcode` returns a fresh unique EAN-13.
 */
import type { ProductUnit, SecondaryUnit } from '../../shared/types';
import {
  adjustmentCreate,
  parseBody,
} from '../../shared/validation';
import { productCreateV2, productPatchV2 } from '../../shared/v2-catalog';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { generateEan13Candidate } from './_lib/ean13';
import { periodLockGuard } from './_lib/accountingExtras';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { nextAutoSku } from './_lib/sku';
import {
  DEFAULT_UNIT_FACTORS,
  SECONDARY_UNIT_KEYS,
  baseUnitFor,
  factorsFromSettings,
  isUnitAllowed,
} from './_lib/units';

export interface ProductsEnv {
  DB: DatabaseHandle;
}

export interface ProductsContext {
  request: Request;
  env: ProductsEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface ProductRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  category_id: number | null;
  cost_usd_cents: number;
  on_hand: number;
  bin_label: string | null;
  reorder_point: number;
  unit: string;
  base_unit: string;
  weight_grams: number | null;
  active: number;
  sale_price_usd_cents: number;
  barcode: string | null;
  description: string | null;
  tax_rate_bp: number | null;
  is_favorite: number;
  low_stock_threshold: number | null;
  wholesale_price_usd_cents: number | null;
  sale_price_tl_minor: number | null;
  sale_price_syp_minor: number | null;
  image_product_id: number | null;
  image_updated_at: string | null;
  category_name_en: string | null;
  category_name_ar: string | null;
  category_color: string | null;
  category_icon: string | null;
}

export interface ProductDto {
  id: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  categoryId: number | null;
  costUsdCents: number;
  onHand: number;
  binLabel: string | null;
  reorderPoint: number;
  unit: string;
  baseUnit: 'piece' | 'kg';
  unitFactors: Partial<Record<SecondaryUnit, number>>;
  weightGrams: number | null;
  active: boolean;
  salePriceUsdCents: number;
  wholesalePriceUsdCents: number | null;
  salePriceTlMinor: number | null;
  salePriceSypMinor: number | null;
  hasImage: boolean;
  imageUpdatedAt: string | null;
  barcode: string | null;
  description: string | null;
  taxRateBp: number | null;
  isFavorite: boolean;
  lowStockThreshold: number | null;
  categoryNameEn: string | null;
  categoryNameAr: string | null;
  categoryColor: string | null;
  categoryIcon: string | null;
}

const PRODUCT_SELECT = `
  SELECT p.id, p.sku, p.name_en, p.name_ar, p.category_id, p.cost_usd_cents,
         p.on_hand, p.bin_label, p.reorder_point, p.unit, p.base_unit,
         p.weight_grams, p.active, p.sale_price_usd_cents, p.barcode,
         p.description, p.tax_rate_bp, p.is_favorite, p.low_stock_threshold,
         p.wholesale_price_usd_cents, p.sale_price_tl_minor, p.sale_price_syp_minor,
         pi.product_id AS image_product_id, pi.updated_at AS image_updated_at,
         c.name_en AS category_name_en, c.name_ar AS category_name_ar,
         c.color AS category_color, c.icon AS category_icon
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN product_images pi ON pi.product_id = p.id`;

/**
 * Weight invariant: only kilogram products may carry a reference weight.
 * `requested === undefined` means the field was omitted; when the patch
 * also changes the unit, an omitted weight starts from null instead of
 * resurrecting the previous value.
 */
export function resolveWeightGrams(
  finalUnit: string,
  unitChanged: boolean,
  requested: number | null | undefined,
  existing: number | null,
): number | null {
  if (finalUnit !== 'kg') return null;
  if (requested !== undefined) return requested;
  if (unitChanged) return null;
  return existing;
}

function toDto(
  row: ProductRow,
  factors: Partial<Record<SecondaryUnit, number>> = {},
): ProductDto {
  const baseUnit = row.base_unit === 'kg' ? 'kg' : 'piece';
  const mergedFactors: Partial<Record<SecondaryUnit, number>> =
    baseUnit === 'kg'
      ? {}
      : Object.fromEntries(
          SECONDARY_UNIT_KEYS.map((unit) => [
            unit,
            factors[unit] ?? DEFAULT_UNIT_FACTORS[unit],
          ]),
        );
  return {
    id: row.id,
    sku: row.sku,
    nameEn: row.name_en?.trim() ? row.name_en : null,
    nameAr: row.name_ar?.trim() ? row.name_ar : null,
    categoryId: row.category_id,
    costUsdCents: row.cost_usd_cents,
    onHand: row.on_hand,
    binLabel: row.bin_label?.trim() ? row.bin_label : null,
    reorderPoint: row.reorder_point,
    unit: row.unit,
    baseUnit,
    unitFactors: mergedFactors,
    weightGrams: row.weight_grams,
    active: row.active === 1,
    salePriceUsdCents: row.sale_price_usd_cents,
    wholesalePriceUsdCents: row.wholesale_price_usd_cents ?? null,
    salePriceTlMinor: row.sale_price_tl_minor ?? null,
    salePriceSypMinor: row.sale_price_syp_minor ?? null,
    hasImage: row.image_product_id !== null && row.image_product_id !== undefined,
    imageUpdatedAt: row.image_updated_at ?? null,
    barcode: row.barcode?.trim() ? row.barcode : null,
    description: row.description?.trim() ? row.description : null,
    taxRateBp: row.tax_rate_bp,
    isFavorite: row.is_favorite === 1,
    lowStockThreshold: row.low_stock_threshold,
    categoryNameEn: row.category_name_en?.trim() ? row.category_name_en : null,
    categoryNameAr: row.category_name_ar?.trim() ? row.category_name_ar : null,
    categoryColor: row.category_color ?? null,
    categoryIcon: row.category_icon ?? null,
  };
}

/** Load product_units overrides for a set of product ids. */
async function loadFactorsFor(
  db: DatabaseHandle,
  productIds: number[],
): Promise<Map<number, Partial<Record<SecondaryUnit, number>>>> {
  const result = new Map<number, Partial<Record<SecondaryUnit, number>>>();
  for (let index = 0; index < productIds.length; index += 90) {
    const chunk = productIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT product_id, unit, factor FROM product_units
          WHERE product_id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<{ product_id: number; unit: SecondaryUnit; factor: number }>();
    for (const row of results) {
      const current = result.get(row.product_id) ?? {};
      if ((SECONDARY_UNIT_KEYS as readonly string[]).includes(row.unit)) {
        current[row.unit] = row.factor;
      }
      result.set(row.product_id, current);
    }
  }
  return result;
}

async function loadGlobalFactors(
  db: DatabaseHandle,
): Promise<Record<SecondaryUnit, number>> {
  const { results } = await db
    .prepare(
      `SELECT key, value FROM settings
        WHERE key IN ('unit_factor_dozen', 'unit_factor_set',
                      'unit_factor_pack', 'unit_factor_carton')`,
    )
    .bind()
    .all<{ key: string; value: string }>();
  const values: Record<string, string> = {};
  for (const row of results) values[row.key] = row.value;
  return factorsFromSettings(values);
}

async function productDto(db: DatabaseHandle, row: ProductRow): Promise<ProductDto> {
  const factors = await loadFactorsFor(db, [row.id]);
  return toDto(row, factors.get(row.id) ?? {});
}

/** Load a single product DTO by id (`null` when the product does not exist). */
export async function getProductDto(
  db: DatabaseHandle,
  id: number,
): Promise<ProductDto | null> {
  const row = await fetchProduct(db, id);
  if (!row) return null;
  return productDto(db, row);
}

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/** Escape a user string for use inside a `LIKE ... ESCAPE '\'` pattern. */
function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Resolve the `:id` route segment. Prefers the route `params.id`
 * (dynamic-route file) and falls back to the last URL path segment so
 * the same handler works however it was routed.
 */
function resourceId(context: ProductsContext): number | null {
  const candidate =
    context.params?.id ??
    new URL(context.request.url).pathname.split('/').filter(Boolean).pop();
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function fetchProduct(db: DatabaseHandle, id: number): Promise<ProductRow | null> {
  return db.prepare(`${PRODUCT_SELECT} WHERE p.id = ?`).bind(id).first<ProductRow>();
}

async function categoryExists(db: DatabaseHandle, categoryId: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT id FROM categories WHERE id = ?')
    .bind(categoryId)
    .first<{ id: number }>();
  return row !== null;
}

/** Barcode unique index collision (`idx_products_barcode`). */
function isBarcodeConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unique/i.test(message) && (/products\.barcode/i.test(message) || /idx_products_barcode/i.test(message));
}

/** SKU unique index collision (`idx_products_sku_nocase`). */
function isSkuConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (!/unique/i.test(message)) return false;
  return !isBarcodeConflict(err);
}

/** Unique constraint violation (e.g. `inventory_movements.client_request_id`). */
function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unique constraint failed/i.test(message);
}

/**
 * `DELETE /api/products/:id` — hard delete, allowed only when the product
 * has never been sold or purchased.
 *
 * Why the guard: `sale_items` and `purchase_items` reference the product
 * with a foreign key, so removing a sold item would corrupt old receipts,
 * reports and shift reconciliation. A product that IS referenced must be
 * archived (`PATCH { active: false }`) instead, which hides it from the POS
 * but keeps history intact.
 *
 * A never-sold product (typically one added by mistake) is removed for
 * real, together with its stock movements. That also frees its SKU, which
 * the unique index would otherwise keep occupied forever.
 */
export async function onRequestDelete(context: ProductsContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchProduct(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }

  const saleRows = await db
    .prepare('SELECT COUNT(*) AS n FROM sale_items WHERE product_id = ?')
    .bind(id)
    .first<{ n: number }>();
  const purchaseRows = await db
    .prepare('SELECT COUNT(*) AS n FROM purchase_items WHERE product_id = ?')
    .bind(id)
    .first<{ n: number }>();

  const saleItems = Number(saleRows?.n ?? 0);
  const purchaseItems = Number(purchaseRows?.n ?? 0);

  if (saleItems > 0 || purchaseItems > 0) {
    return fail(
      'PRODUCT_IN_USE',
      409,
      'This product appears on sales or purchases, so it cannot be deleted. Archive it instead.',
      { saleItems, purchaseItems },
    );
  }

  try {
    // Movements are the stock ledger for this product only; with no sales
    // or purchases they are safe to drop alongside it.
    await db.batch([
      db.prepare('DELETE FROM inventory_movements WHERE product_id = ?').bind(id),
      db.prepare('DELETE FROM product_units WHERE product_id = ?').bind(id),
      db.prepare('DELETE FROM stocktake_items WHERE product_id = ?').bind(id),
      db.prepare('DELETE FROM products WHERE id = ?').bind(id),
    ]);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete product');
  }

  return json({ deleted: id });
}

export async function onRequestGet(context: ProductsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const q = url.searchParams.get('q')?.trim() ?? '';

  let categoryId: number | null = null;
  const categoryIdRaw = url.searchParams.get('categoryId');
  if (categoryIdRaw !== null && categoryIdRaw.trim() !== '') {
    const parsed = Number(categoryIdRaw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return fail('VALIDATION_ERROR', 400, 'categoryId must be a positive integer');
    }
    categoryId = parsed;
  }

  // Absent / '1' / 'true' → active only (the Task 5 POS contract);
  // '0' → archived only; 'all' → no active filter.
  const activeRaw = url.searchParams.get('active');
  const activeFilter: number | null = activeRaw === '0' ? 0 : activeRaw === 'all' ? null : 1;

  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (activeFilter !== null) {
    conditions.push('p.active = ?');
    binds.push(activeFilter);
  }
  if (categoryId !== null) {
    conditions.push('p.category_id = ?');
    binds.push(categoryId);
  }
  if (q) {
    const like = `%${escapeLike(q)}%`;
    conditions.push(
      `(p.sku LIKE ? ESCAPE '\\' OR p.name_en LIKE ? ESCAPE '\\' OR p.name_ar LIKE ? ESCAPE '\\')`,
    );
    binds.push(like, like, like);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${PRODUCT_SELECT}${where} ORDER BY p.id ASC`)
    .bind(...binds)
    .all<ProductRow>();

  const factorsByProduct = await loadFactorsFor(
    db,
    results.map((row) => row.id),
  );
  return json(results.map((row) => toDto(row, factorsByProduct.get(row.id) ?? {})));
}

export async function onRequestPost(context: ProductsContext): Promise<Response> {
  const parsed = await parseBody(productCreateV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const nameEn = normalizeText(data.nameEn);
  const nameAr = normalizeText(data.nameAr);
  // `productCreate` already enforces >= 1 name (400); guard anyway.
  if (!nameEn && !nameAr) {
    return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
  }

  const db = dbFromEnv(context.env);
  const categoryId = data.categoryId ?? null;
  if (categoryId !== null && !(await categoryExists(db, categoryId))) {
    return fail('VALIDATION_ERROR', 422, 'Category not found');
  }

  const onHand = data.onHand ?? 0;
  const actorEmail = context.data.actor?.email ?? null;

  // Opening stock creates an inventory adjustment movement dated today.
  if (onHand > 0) {
    const now = new Date();
    for (const date of new Set([
      now.toISOString().slice(0, 10),
      businessDateInTz(now, await storeTimezone(db)),
    ])) {
      const locked = await periodLockGuard(db, date);
      if (locked) return locked;
    }
  }
  const creationUnit: ProductUnit = data.unit ?? 'piece';
  const baseUnit = baseUnitFor(creationUnit);
  if (baseUnit === 'kg' && data.unitFactors && Object.keys(data.unitFactors).length > 0) {
    return fail('INVALID_UNIT_FACTORS', 422, 'Kilogram products use kg as their base unit');
  }
  const globalFactors = await loadGlobalFactors(db);
  const productFactors: Partial<Record<SecondaryUnit, number>> =
    baseUnit === 'kg'
      ? {}
      : {
          ...globalFactors,
          ...(data.unitFactors ?? {}),
        };

  /*
   * Codes are optional. A blank one is generated (`A-0001`) so a shop that
   * does not label its shelves can still create products; a manual code is
   * kept exactly as typed. If a concurrent create takes the generated code
   * first, retry with the next sequence (the unique index is the backstop).
   */
  const requestedSku = normalizeText(data.sku);
  const autoCode = requestedSku === null;
  let sku = requestedSku ?? (await nextAutoSku(db));

  const barcode = normalizeText(data.barcode);

  const buildStatements = (): PreparedStatement[] => {
    const statements: PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO products
             (sku, name_en, name_ar, category_id, cost_usd_cents,
              on_hand, bin_label, reorder_point, unit, base_unit, weight_grams, active,
              sale_price_usd_cents, barcode, description, tax_rate_bp, is_favorite,
              low_stock_threshold, wholesale_price_usd_cents, sale_price_tl_minor,
              sale_price_syp_minor)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          sku,
          nameEn,
          nameAr,
          categoryId,
          data.costUsdCents,
          onHand,
          normalizeText(data.binLabel),
          data.reorderPoint ?? 0,
          creationUnit,
          baseUnit,
          resolveWeightGrams(creationUnit, false, data.weightGrams, null),
          data.active === false ? 0 : 1,
          data.salePriceUsdCents ?? 0,
          barcode,
          normalizeText(data.description),
          data.taxRateBp ?? null,
          data.isFavorite === true ? 1 : 0,
          data.lowStockThreshold ?? null,
          data.wholesalePriceUsdCents ?? null,
          data.salePriceTlMinor ?? null,
          data.salePriceSypMinor ?? null,
        ),
    ];

    if (baseUnit === 'piece') {
      for (const unit of SECONDARY_UNIT_KEYS) {
        statements.push(
          db
            .prepare(
              `INSERT INTO product_units (product_id, unit, factor)
               VALUES ((SELECT id FROM products WHERE sku = ?), ?, ?)`,
            )
            .bind(sku, unit, productFactors[unit] ?? DEFAULT_UNIT_FACTORS[unit]),
        );
      }
    }

    // Opening stock (spec §11): same batch, so a failure cannot leave a
    // product without its ledger row (or vice versa).
    if (onHand > 0) {
      statements.push(
        db
          .prepare(
            `INSERT INTO inventory_movements
               (product_id, qty_delta, type, reason, note, actor)
             VALUES ((SELECT id FROM products WHERE sku = ?),
                     ?, 'adjustment', 'count_correction', 'opening stock', ?)`,
          )
          .bind(sku, onHand, actorEmail),
      );
    }
    return statements;
  };

  let id = 0;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const results = await db.batch(buildStatements());
      id = Number(results[0].meta.last_row_id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        const row = await db
          .prepare('SELECT id FROM products WHERE sku = ? COLLATE NOCASE')
          .bind(sku)
          .first<{ id: number }>();
        if (!row) {
          return fail('INTERNAL_ERROR', 500, 'Failed to create product');
        }
        id = row.id;
      }
      break;
    } catch (err) {
      if (isBarcodeConflict(err)) {
        return fail('BARCODE_CONFLICT', 409, 'A product with this barcode already exists');
      }
      if (isSkuConflict(err)) {
        if (autoCode && attempt < 5) {
          sku = await nextAutoSku(db);
          continue;
        }
        return fail('SKU_CONFLICT', 409, 'A product with this SKU already exists');
      }
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to create product');
    }
  }

  const row = await fetchProduct(db, id);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create product');
  }
  return json(await productDto(db, row), 201);
}

export async function onRequestPatch(context: ProductsContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchProduct(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }

  const parsed = await parseBody(productPatchV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const categoryId =
    data.categoryId === undefined ? existing.category_id : data.categoryId;
  if (categoryId !== null && categoryId !== existing.category_id) {
    if (!(await categoryExists(db, categoryId))) {
      return fail('VALIDATION_ERROR', 422, 'Category not found');
    }
  }

  const nameEn =
    data.nameEn === undefined ? normalizeText(existing.name_en) : normalizeText(data.nameEn);
  const nameAr =
    data.nameAr === undefined ? normalizeText(existing.name_ar) : normalizeText(data.nameAr);
  if (!nameEn && !nameAr) {
    return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
  }

  let row: ProductRow | null;
  const baseUnit = existing.base_unit === 'kg' ? 'kg' : 'piece';
  const finalUnit = data.unit ?? existing.unit;
  if (!isUnitAllowed(baseUnit, finalUnit as ProductUnit)) {
    return fail('INVALID_UNIT', 422, 'Unit is not allowed for this product base unit', {
      baseUnit,
      unit: finalUnit,
    });
  }
  if (baseUnit === 'kg' && data.unitFactors && Object.keys(data.unitFactors).length > 0) {
    return fail('INVALID_UNIT_FACTORS', 422, 'Kilogram products use kg as their base unit');
  }
  let replacementFactors: Record<SecondaryUnit, number> | null = null;
  if (baseUnit === 'piece' && data.unitFactors) {
    const currentFactors = await loadFactorsFor(db, [id]);
    replacementFactors = {
      ...DEFAULT_UNIT_FACTORS,
      ...(currentFactors.get(id) ?? {}),
      ...data.unitFactors,
    };
  }
  const unitChanged = data.unit !== undefined && data.unit !== existing.unit;
  const weightGrams = resolveWeightGrams(
    finalUnit,
    unitChanged,
    data.weightGrams,
    existing.weight_grams,
  );
  try {
    const statements: PreparedStatement[] = [
      db
        .prepare(
          `UPDATE products
              SET sku = ?, name_en = ?, name_ar = ?, category_id = ?,
                  cost_usd_cents = ?, weight_grams = ?, bin_label = ?,
                  reorder_point = ?, unit = ?, active = ?,
                  sale_price_usd_cents = ?, barcode = ?, description = ?,
                  tax_rate_bp = ?, is_favorite = ?, low_stock_threshold = ?,
                  wholesale_price_usd_cents = ?, sale_price_tl_minor = ?,
                  sale_price_syp_minor = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          data.sku ?? existing.sku,
          nameEn,
          nameAr,
          categoryId,
          data.costUsdCents ?? existing.cost_usd_cents,
          weightGrams,
          data.binLabel === undefined ? normalizeText(existing.bin_label) : normalizeText(data.binLabel),
          data.reorderPoint ?? existing.reorder_point,
          finalUnit,
          data.active === undefined ? existing.active : data.active ? 1 : 0,
          data.salePriceUsdCents ?? existing.sale_price_usd_cents,
          data.barcode === undefined ? normalizeText(existing.barcode) : normalizeText(data.barcode),
          data.description === undefined
            ? normalizeText(existing.description)
            : normalizeText(data.description),
          data.taxRateBp === undefined ? existing.tax_rate_bp : data.taxRateBp,
          data.isFavorite === undefined ? existing.is_favorite : data.isFavorite ? 1 : 0,
          data.lowStockThreshold === undefined
            ? existing.low_stock_threshold
            : data.lowStockThreshold,
          data.wholesalePriceUsdCents === undefined
            ? existing.wholesale_price_usd_cents
            : data.wholesalePriceUsdCents,
          data.salePriceTlMinor === undefined
            ? existing.sale_price_tl_minor
            : data.salePriceTlMinor,
          data.salePriceSypMinor === undefined
            ? existing.sale_price_syp_minor
            : data.salePriceSypMinor,
          id,
        ),
    ];
    if (replacementFactors !== null) {
      statements.push(db.prepare('DELETE FROM product_units WHERE product_id = ?').bind(id));
      for (const unit of SECONDARY_UNIT_KEYS) {
        statements.push(
          db
            .prepare('INSERT INTO product_units (product_id, unit, factor) VALUES (?, ?, ?)')
            .bind(id, unit, replacementFactors[unit]),
        );
      }
    }
    await db.batch(statements);
    row = await fetchProduct(db, id);
  } catch (err) {
    if (isBarcodeConflict(err)) {
      return fail('BARCODE_CONFLICT', 409, 'A product with this barcode already exists');
    }
    if (isSkuConflict(err)) {
      return fail('SKU_CONFLICT', 409, 'A product with this SKU already exists');
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/check constraint/i.test(message)) {
      return fail('VALIDATION_ERROR', 422, 'At least one of nameEn/nameAr is required');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update product');
  }

  if (!row) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }
  return json(await productDto(db, row));
}

/**
 * Resolve the `:id` segment of `/api/products/:id/adjust`. Prefers the
 * Route `params.id` (the adjust route populates it) and falls back
 * to the second-to-last URL path segment — the last segment is
 * `'adjust'`, so the plain `resourceId` helper above cannot be reused.
 */
function adjustResourceId(context: ProductsContext): number | null {
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 2];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Find the product an idempotency key was already applied to, or null.
 * `inventory_movements` is the adjustment ledger; the partial unique
 * index (migration 0002) guarantees at most one row per key.
 */
async function fetchMovementProductId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<number | null> {
  const row = await db
    .prepare('SELECT product_id FROM inventory_movements WHERE client_request_id = ?')
    .bind(clientRequestId)
    .first<{ product_id: number }>();
  return row?.product_id ?? null;
}

/**
 * `POST /api/products/:id/adjust` (Task 7) — reason-logged manual stock
 * adjustment (C16). Idempotent on `clientRequestId`: a replayed key
 * returns the current product DTO (200) with no stock change. The
 * `on_hand += delta` UPDATE and the movement insert share one
 * `db.batch()`; the pre-check below turns a below-zero result into
 * `422 INSUFFICIENT_STOCK` before anything is written, while the
 * `on_hand >= 0` CHECK aborts the whole batch on a concurrent race.
 * A unique violation on the key is the race backstop for concurrent
 * retries: re-select and return the original result.
 */
export async function onRequestAdjust(context: ProductsContext): Promise<Response> {
  const id = adjustResourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }

  const parsed = await parseBody(adjustmentCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const { clientRequestId, delta, reason } = parsed.data;

  const db = dbFromEnv(context.env);
  const existing = await fetchProduct(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }

  // 1. Idempotency first: a replayed request returns the current DTO
  //    without re-applying the delta.
  const replayedProductId = await fetchMovementProductId(db, clientRequestId);
  if (replayedProductId !== null) {
    if (replayedProductId !== id) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        409,
        'clientRequestId was already used for a different product',
      );
    }
    return json(await productDto(db, existing));
  }

  // The adjustment movement is dated today; block it in a locked period.
  const now = new Date();
  for (const date of new Set([
    now.toISOString().slice(0, 10),
    businessDateInTz(now, await storeTimezone(db)),
  ])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  const newOnHand = existing.on_hand + delta;
  if (newOnHand < 0) {
    return fail(
      'INSUFFICIENT_STOCK',
      422,
      `Adjustment would make stock negative (current ${existing.on_hand}, delta ${delta})`,
    );
  }

  const actorEmail = context.data.actor?.email ?? null;
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(delta, id),
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reason, note, reference_type, reference_id, actor,
              client_request_id)
           VALUES (?, ?, 'adjustment', ?, ?, 'product', ?, ?, ?)`,
        )
        .bind(
          id,
          delta,
          reason,
          normalizeText(parsed.data.note),
          id,
          actorEmail,
          clientRequestId,
        ),
    ]);
  } catch (err) {
    // Concurrent retry of the same key won the unique index: return the
    // original result instead of an error.
    if (isUniqueConstraintError(err)) {
      const winnerProductId = await fetchMovementProductId(db, clientRequestId);
      if (winnerProductId !== null) {
        if (winnerProductId !== id) {
          return fail(
            'IDEMPOTENCY_CONFLICT',
            409,
            'clientRequestId was already used for a different product',
          );
        }
        const row = await fetchProduct(db, id);
        if (row) return json(await productDto(db, row));
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/check constraint/i.test(message)) {
      return fail('INSUFFICIENT_STOCK', 422, 'Adjustment would make stock negative');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to adjust stock');
  }

  const row = await fetchProduct(db, id);
  if (!row) {
    return fail('NOT_FOUND', 404, 'Product not found');
  }
  return json(await productDto(db, row));
}

/**
 * `POST /api/products/generate-barcode` — fresh unique EAN-13 (`200…`).
 * Retries a few random candidates against `products.barcode` before giving
 * up (the 10^9 code space makes exhaustion practically impossible).
 */
export async function onRequestGenerateBarcode(context: ProductsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const candidate = generateEan13Candidate();
      const taken = await db
        .prepare('SELECT 1 AS taken FROM products WHERE barcode = ? COLLATE NOCASE')
        .bind(candidate)
        .first<{ taken: number }>();
      if (!taken) {
        return json({ barcode: candidate });
      }
    }
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to generate barcode');
  }
  return fail('INTERNAL_ERROR', 500, 'Could not generate a unique barcode');
}

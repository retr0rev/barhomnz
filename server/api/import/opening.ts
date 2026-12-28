/**
 * Bulk opening stock — "فواتير أول المدة".
 *
 * - `POST /api/import/opening` — validated by `openingImportCreate`.
 *
 * The import is deliberately built out of the paths the app already trusts:
 *
 *  1. Suppliers and categories are matched case-insensitively by name and
 *     created in one `db.batch()` when missing.
 *  2. Products are matched by SKU (case-insensitive). Missing ones are
 *     created with `on_hand = 0` in one `db.batch()`; existing ones get the
 *     category/name only when they were empty. (1.3: products no longer
 *     carry a sale price — the ticket price is manual.)
 *  3. Each supplier group then posts one ORDINARY purchase receipt — the same
 *     statements `POST /api/purchases` uses — so stock, latest cost and
 *     `inventory_movements` behave exactly like manual receiving.
 *
 * Idempotency: the purchase of group N uses the key
 * `<clientRequestId>:<supplierId>`. A retry after a partial failure reuses
 * those keys, so already-posted invoices are replayed instead of doubled.
 *
 * Response: counts + one entry per posted invoice.
 */
import { openingImportCreate, parseBody } from '../../../shared/validation';
import type { ProductUnit } from '../../../shared/types';
import type { Actor } from '../_lib/auth';
import { periodLockGuard } from '../_lib/accountingExtras';
import { dbFromEnv } from '../_lib/db';
import { fail, json } from '../_lib/errors';
import { businessDateInTz, storeTimezone } from '../_lib/shiftMath';
import {
  baseCostCeil,
  baseUnitFor,
  factorForUnit,
  loadProductFactors,
} from '../_lib/units';

export interface OpeningImportEnv {
  DB: DatabaseHandle;
}

export interface OpeningImportContext {
  request: Request;
  env: OpeningImportEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

function normalizeText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

const key = (value: string) => value.trim().toLowerCase();

/** Normalized product-name key (collapses whitespace, case-insensitive). */
const nameKey = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();

/** True when the label is written in Arabic script (picks name_ar/name_en). */
function hasArabic(value: string): boolean {
  return /[\u0600-\u06FF]/.test(value);
}

interface ProductLookup {
  id: number;
  /** Index into `toCreate` while a new product is still pending insertion. */
  pendingIndex?: number;
  categoryId: number | null;
  nameEn: string | null;
  nameAr: string | null;
  unit: string;
  baseUnit: 'piece' | 'kg';
}

interface Line {
  productId: number;
  unit: ProductUnit;
  unitFactor: number;
  qty: number;
  baseQty: number;
  unitCostUsdCents: number;
  lineTotalUsdCents: number;
}

export async function onRequestPost(context: OpeningImportContext): Promise<Response> {
  const parsed = await parseBody(openingImportCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const actorEmail = context.data.actor?.email ?? null;
  const rows = data.rows;

  // Opening receipts are dated today; guard before any supplier/category/
  // product/purchase rows are created so a locked period leaves no partials.
  const now = new Date();
  for (const date of new Set([
    now.toISOString().slice(0, 10),
    businessDateInTz(now, await storeTimezone(db)),
  ])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  /* ------------------------------------------------------------------ */
  /* Preflight: validate unit factors BEFORE any supplier/category/     */
  /* product row is written. An invalid unit on row N used to surface   */
  /* only after rows 1..N-1 had already been inserted (or after         */
  /* categories/products were created), leaving partial catalog rows.   */
  /* Covers existing products AND duplicate new SKUs/names whose first  */
  /* row defines the new product's base unit.                           */
  /* ------------------------------------------------------------------ */
  const preflightProducts = await db
    .prepare('SELECT id, sku, name_en, name_ar, unit, base_unit FROM products')
    .all<{
      id: number;
      sku: string;
      name_en: string | null;
      name_ar: string | null;
      unit: string;
      base_unit: string;
    }>();
  const preflightBySku = new Map<string, { id: number; unit: string; base_unit: string }>();
  const preflightByName = new Map<string, { id: number; unit: string; base_unit: string }>();
  for (const product of preflightProducts.results) {
    preflightBySku.set(key(product.sku), product);
    if (product.name_ar?.trim()) preflightByName.set(nameKey(product.name_ar), product);
    if (product.name_en?.trim()) preflightByName.set(nameKey(product.name_en), product);
  }
  const preflightFactors = await loadProductFactors(
    db,
    preflightProducts.results.map((product) => product.id),
  );
  const pendingNewBySku = new Map<string, { baseUnit: 'piece' | 'kg' }>();
  const pendingNewByName = new Map<string, { baseUnit: 'piece' | 'kg' }>();
  for (const row of rows) {
    const sku = normalizeText(row.sku);
    const rowNameAr = normalizeText(row.nameAr);
    const rowNameEn = normalizeText(row.nameEn);
    const matchedExisting =
      (sku !== null ? preflightBySku.get(key(sku)) : undefined) ??
      (rowNameAr !== null ? preflightByName.get(nameKey(rowNameAr)) : undefined) ??
      (rowNameEn !== null ? preflightByName.get(nameKey(rowNameEn)) : undefined);
    const matchedPending =
      (sku !== null ? pendingNewBySku.get(key(sku)) : undefined) ??
      (rowNameAr !== null ? pendingNewByName.get(nameKey(rowNameAr)) : undefined) ??
      (rowNameEn !== null ? pendingNewByName.get(nameKey(rowNameEn)) : undefined);

    let baseUnit: 'piece' | 'kg';
    let unit: ProductUnit;
    let factors: Record<string, number>;
    if (matchedExisting) {
      baseUnit = matchedExisting.base_unit === 'kg' ? 'kg' : 'piece';
      unit = (row.unit ?? matchedExisting.unit) as ProductUnit;
      factors = preflightFactors.byProduct.get(matchedExisting.id) ?? {};
    } else if (matchedPending) {
      baseUnit = matchedPending.baseUnit;
      unit = (row.unit ?? baseUnit) as ProductUnit;
      factors = preflightFactors.global;
    } else {
      unit = (row.unit ?? 'piece') as ProductUnit;
      baseUnit = baseUnitFor(unit);
      const pendingEntry = { baseUnit };
      if (sku !== null) pendingNewBySku.set(key(sku), pendingEntry);
      if (rowNameAr !== null) pendingNewByName.set(nameKey(rowNameAr), pendingEntry);
      if (rowNameEn !== null) pendingNewByName.set(nameKey(rowNameEn), pendingEntry);
      factors = preflightFactors.global;
    }
    const factor = factorForUnit(baseUnit, unit, factors);
    if (factor === null) {
      return fail('INVALID_UNIT', 422, 'Unit is not allowed for this product', { unit });
    }
    if (!Number.isSafeInteger(row.qty * factor)) {
      return fail('VALIDATION_ERROR', 422, 'Quantity is too large');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Supplier + category resolution (create what is missing, once)      */
  /* ------------------------------------------------------------------ */

  const supplierRows = await db.prepare('SELECT id, name FROM suppliers').all<{
    id: number;
    name: string;
  }>();
  const supplierIds = new Map<string, number>();
  for (const row of supplierRows.results) supplierIds.set(key(row.name), row.id);

  const categoryRows = await db.prepare('SELECT id, name_en, name_ar FROM categories').all<{
    id: number;
    name_en: string | null;
    name_ar: string | null;
  }>();
  const categoryIds = new Map<string, number>();
  for (const row of categoryRows.results) {
    if (row.name_en) categoryIds.set(key(row.name_en), row.id);
    if (row.name_ar) categoryIds.set(key(row.name_ar), row.id);
  }

  const newSupplierNames: string[] = [];
  const newCategoryNames: string[] = [];
  for (const row of rows) {
    const name = row.supplier.trim();
    if (!supplierIds.has(key(name)) && !newSupplierNames.some((n) => key(n) === key(name))) {
      newSupplierNames.push(name);
    }
    const category = normalizeText(row.category);
    if (
      category &&
      !categoryIds.has(key(category)) &&
      !newCategoryNames.some((n) => key(n) === key(category))
    ) {
      newCategoryNames.push(category);
    }
  }

  if (newSupplierNames.length > 0) {
    const created = await db.batch(
      newSupplierNames.map((name) => db.prepare('INSERT INTO suppliers (name) VALUES (?)').bind(name)),
    );
    newSupplierNames.forEach((name, index) => {
      supplierIds.set(key(name), Number(created[index].meta.last_row_id));
    });
  }

  if (newCategoryNames.length > 0) {
    // `categories` has no single `name` column: the label goes into whichever
    // of name_ar / name_en matches its script.
    const created = await db.batch(
      newCategoryNames.map((name) =>
        db
          .prepare('INSERT INTO categories (name_ar, name_en) VALUES (?, ?)')
          .bind(hasArabic(name) ? name : null, hasArabic(name) ? null : name),
      ),
    );
    newCategoryNames.forEach((name, index) => {
      categoryIds.set(key(name), Number(created[index].meta.last_row_id));
    });
  }

  /* ------------------------------------------------------------------ */
  /* Product resolution (match by SKU or normalized name, no duplicates)*/
  /* ------------------------------------------------------------------ */

  const productRows = await db
    .prepare('SELECT id, sku, name_en, name_ar, category_id, unit, base_unit FROM products')
    .all<{
      id: number;
      sku: string;
      name_en: string | null;
      name_ar: string | null;
      category_id: number | null;
      unit: string;
      base_unit: string;
    }>();

  const productsBySku = new Map<string, ProductLookup>();
  const productsByName = new Map<string, ProductLookup>();
  let autoSkuSeed = 0;
  for (const row of productRows.results) {
    const lookup: ProductLookup = {
      id: row.id,
      categoryId: row.category_id,
      nameEn: row.name_en,
      nameAr: row.name_ar,
      unit: row.unit,
      baseUnit: row.base_unit === 'kg' ? 'kg' : 'piece',
    };
    productsBySku.set(key(row.sku), lookup);
    if (row.name_ar?.trim()) productsByName.set(nameKey(row.name_ar), lookup);
    if (row.name_en?.trim()) productsByName.set(nameKey(row.name_en), lookup);
    const match = /^A-(\d+)$/.exec(row.sku);
    if (match) autoSkuSeed = Math.max(autoSkuSeed, Number(match[1]));
  }

  const { global: globalFactors, byProduct: factorsByProduct } = await loadProductFactors(
    db,
    productRows.results.map((row) => row.id),
  );

  function nextAutoSku(): string {
    do {
      autoSkuSeed += 1;
    } while (productsBySku.has(key(`A-${String(autoSkuSeed).padStart(4, '0')}`)));
    return `A-${String(autoSkuSeed).padStart(4, '0')}`;
  }

  // Rows to create (1.3: no sale price on products).
  interface NewProduct {
    sku: string;
    nameEn: string | null;
    nameAr: string | null;
    categoryId: number | null;
    costUsdCents: number;
    unit: string;
    baseUnit: 'piece' | 'kg';
  }

  const toCreate: NewProduct[] = [];
  // Row index → how its product will be resolved (created ids are filled in
  // after the batch, using the statement order).
  const rowProduct: Array<{ newIndex: number | null; productId: number | null }> = [];
  const updatedProductIds = new Set<number>();

  for (const row of rows) {
    const sku = normalizeText(row.sku);
    const rowNameAr = normalizeText(row.nameAr);
    const rowNameEn = normalizeText(row.nameEn);
    const categoryId = normalizeText(row.category) ? categoryIds.get(key(row.category!)) ?? null : null;

    const existing =
      (sku !== null ? productsBySku.get(key(sku)) : undefined) ??
      (rowNameAr !== null ? productsByName.get(nameKey(rowNameAr)) : undefined) ??
      (rowNameEn !== null ? productsByName.get(nameKey(rowNameEn)) : undefined);

    if (existing) {
      if (existing.id > 0) {
        updatedProductIds.add(existing.id);
        rowProduct.push({ newIndex: null, productId: existing.id });
      } else {
        const pendingIndex = existing.pendingIndex ?? null;
        if (pendingIndex !== null) {
          const pending = toCreate[pendingIndex];
          const rowUnit = (row.unit ?? pending.unit) as ProductUnit;
          const factor = factorForUnit(pending.baseUnit, rowUnit, globalFactors) ?? 1;
          const rowBaseCost = baseCostCeil(row.qty * row.unitCostUsdCents, row.qty * factor);
          // Always retain the highest base purchase cost across repeated rows.
          pending.costUsdCents = Math.max(pending.costUsdCents, rowBaseCost);
          if (!pending.nameAr && rowNameAr) {
            pending.nameAr = rowNameAr;
            productsByName.set(nameKey(rowNameAr), existing);
          }
          if (!pending.nameEn && rowNameEn) {
            pending.nameEn = rowNameEn;
            productsByName.set(nameKey(rowNameEn), existing);
          }
        }
        rowProduct.push({ newIndex: pendingIndex, productId: null });
      }
      continue;
    }

    const assignedSku = sku ?? nextAutoSku();
    const rowUnit = (row.unit ?? 'piece') as ProductUnit;
    const baseUnit = baseUnitFor(rowUnit);
    const factor = factorForUnit(baseUnit, rowUnit, globalFactors) ?? 1;
    const baseCost = baseCostCeil(row.qty * row.unitCostUsdCents, row.qty * factor);
    toCreate.push({
      sku: assignedSku,
      nameEn: rowNameEn,
      nameAr: rowNameAr,
      categoryId,
      costUsdCents: baseCost,
      unit: rowUnit,
      baseUnit,
    });
    const createdLookup: ProductLookup = {
      id: -1,
      pendingIndex: toCreate.length - 1,
      categoryId,
      nameEn: rowNameEn,
      nameAr: rowNameAr,
      unit: rowUnit,
      baseUnit,
    };
    productsBySku.set(key(assignedSku), createdLookup);
    if (rowNameAr !== null) productsByName.set(nameKey(rowNameAr), createdLookup);
    if (rowNameEn !== null) productsByName.set(nameKey(rowNameEn), createdLookup);
    rowProduct.push({ newIndex: toCreate.length - 1, productId: null });
  }

  if (toCreate.length > 0) {
    const created = await db.batch(
      toCreate.map((product) =>
        db
          .prepare(
            `INSERT INTO products
               (sku, name_en, name_ar, category_id, cost_usd_cents,
                on_hand, bin_label, reorder_point, unit, base_unit, active)
             VALUES (?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, 1)`,
          )
          .bind(
            product.sku,
            product.nameEn,
            product.nameAr,
            product.categoryId,
            product.costUsdCents,
            product.unit,
            product.baseUnit,
          ),
      ),
    );
    const factorStatements: PreparedStatement[] = [];
    created.forEach((result, index) => {
      const id = Number(result.meta.last_row_id);
      const product = toCreate[index];
      const lookup = productsBySku.get(key(product.sku));
      if (lookup && id > 0) lookup.id = id;
      factorsByProduct.set(id, { ...globalFactors });
      if (product.baseUnit === 'piece' && id > 0) {
        for (const unit of ['dozen', 'set', 'pack', 'carton'] as const) {
          factorStatements.push(
            db
              .prepare('INSERT INTO product_units (product_id, unit, factor) VALUES (?, ?, ?)')
              .bind(id, unit, globalFactors[unit]),
          );
        }
      }
    });
    if (factorStatements.length > 0) {
      await db.batch(factorStatements);
    }
  }

  /* ------------------------------------------------------------------ */
  /* One purchase receipt per supplier                                  */
  /* ------------------------------------------------------------------ */

  const groups = new Map<number, Line[]>();
  const supplierNames = new Map<number, string>();
  const productInfoById = new Map<number, ProductLookup>();
  for (const lookup of productsBySku.values()) {
    if (lookup.id > 0) productInfoById.set(lookup.id, lookup);
  }
  let invalidUnit: { productId: number; unit: string } | null = null;

  rows.forEach((row, index) => {
    if (invalidUnit) return;
    const supplierId = supplierIds.get(key(row.supplier));
    const resolved = rowProduct[index];
    const productId =
      resolved.productId ??
      (resolved.newIndex === null
        ? null
        : productsBySku.get(key(toCreate[resolved.newIndex].sku))?.id ?? null);
    if (!supplierId || !productId || productId <= 0) return;
    const product = productInfoById.get(productId);
    if (!product) return;
    const unit = (row.unit ?? product.unit) as ProductUnit;
    const factor = factorForUnit(
      product.baseUnit,
      unit,
      factorsByProduct.get(productId) ?? {},
    );
    if (factor === null) {
      invalidUnit = { productId, unit };
      return;
    }
    const baseQty = row.qty * factor;
    const lineTotalUsdCents = row.qty * row.unitCostUsdCents;
    if (!Number.isSafeInteger(baseQty) || !Number.isSafeInteger(lineTotalUsdCents)) {
      invalidUnit = { productId, unit };
      return;
    }
    supplierNames.set(supplierId, row.supplier.trim());
    const lines = groups.get(supplierId) ?? [];
    // Same product twice on one invoice is legal; the receipt shows both
    // lines, which is what the supplier invoice says.
    lines.push({
      productId,
      unit,
      unitFactor: factor,
      qty: row.qty,
      baseQty,
      unitCostUsdCents: row.unitCostUsdCents,
      lineTotalUsdCents,
    });
    groups.set(supplierId, lines);
  });
  if (invalidUnit) {
    return fail('INVALID_UNIT', 422, 'Unit is not allowed for this product', invalidUnit);
  }

  const invoiceRef = normalizeText(data.invoiceRef);
  const note = normalizeText(data.note);
  const receivedAt = now.toISOString();
  const posted: Array<{
    id: number;
    supplierId: number;
    supplierName: string;
    lines: number;
    totalCostUsdCents: number;
    replayed: boolean;
  }> = [];

  let totalCostUsdCents = 0;
  let lineCount = 0;

  for (const [supplierId, lines] of groups) {
    const requestId = `${data.clientRequestId}:${supplierId}`;
    let lineTotalSum = 0;
    for (const line of lines) lineTotalSum += line.lineTotalUsdCents;

    const replay = await db
      .prepare('SELECT id, total_cost_usd_cents FROM purchases WHERE client_request_id = ?')
      .bind(requestId)
      .first<{ id: number; total_cost_usd_cents: number }>();

    if (replay) {
      posted.push({
        id: replay.id,
        supplierId,
        supplierName: supplierNames.get(supplierId) ?? '',
        lines: lines.length,
        totalCostUsdCents: replay.total_cost_usd_cents,
        replayed: true,
      });
      totalCostUsdCents += replay.total_cost_usd_cents;
      lineCount += lines.length;
      continue;
    }

    if (!Number.isSafeInteger(lineTotalSum)) {
      return fail('VALIDATION_ERROR', 422, 'Purchase total is too large');
    }

    const statements: PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO purchases
             (supplier_id, invoice_ref, received_at, total_cost_usd_cents,
              note, actor, client_request_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(supplierId, invoiceRef, receivedAt, lineTotalSum, note, actorEmail, requestId),
    ];

    for (const line of lines) {
      statements.push(
        db
          .prepare(
            `INSERT INTO purchase_items
               (purchase_id, product_id, unit, unit_factor, qty, base_qty,
                unit_cost_usd_cents, line_total_usd_cents)
             VALUES ((SELECT id FROM purchases WHERE client_request_id = ?),
                     ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            requestId,
            line.productId,
            line.unit,
            line.unitFactor,
            line.qty,
            line.baseQty,
            line.unitCostUsdCents,
            line.lineTotalUsdCents,
          ),
      );
    }

    for (const line of lines) {
      statements.push(
        db
          .prepare(
            `UPDATE products
                SET on_hand = on_hand + ?, cost_usd_cents = MAX(cost_usd_cents, ?),
                    updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
              WHERE id = ?`,
          )
          .bind(
            line.baseQty,
            baseCostCeil(line.lineTotalUsdCents, line.baseQty),
            line.productId,
          ),
      );
    }

    for (const line of lines) {
      statements.push(
        db
          .prepare(
            `INSERT INTO inventory_movements
               (product_id, qty_delta, type, reference_type, reference_id, actor)
             VALUES (?, ?, 'purchase', 'purchase',
                     (SELECT id FROM purchases WHERE client_request_id = ?), ?)`,
          )
          .bind(line.productId, line.baseQty, requestId, actorEmail),
      );
    }

    try {
      await db.batch(statements);
    } catch (err) {
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to post an opening purchase');
    }

    const created = await db
      .prepare('SELECT id FROM purchases WHERE client_request_id = ?')
      .bind(requestId)
      .first<{ id: number }>();

    posted.push({
      id: created?.id ?? 0,
      supplierId,
      supplierName: supplierNames.get(supplierId) ?? '',
      lines: lines.length,
      totalCostUsdCents: lineTotalSum,
      replayed: false,
    });
    totalCostUsdCents += lineTotalSum;
    lineCount += lines.length;
  }

  return json(
    {
      suppliersCreated: newSupplierNames.length,
      categoriesCreated: newCategoryNames.length,
      productsCreated: toCreate.length,
      productsUpdated: updatedProductIds.size,
      lines: lineCount,
      totalCostUsdCents,
      purchases: posted,
    },
    201,
  );
}

/**
 * Detailed inventory statement (Barhomnz 4.1, design Part 10).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET /api/reports/inventory-statement?from=&to=&categoryId=&q=&includeZero=1`
 *   → `{ from, to, rows, totals }`
 * - `GET /api/reports/inventory-statement/movements?productId=&from=&to=`
 *   → `{ from, to, product, openingQty, rows, totals }`
 *
 * Quantities come from `inventory_movements.qty_delta`. The business date of
 * each movement is resolved from its linked source document when available:
 * - sale → `sales.business_date` (reference_type='sale')
 * - purchase → `purchases.received_at` date, else `purchases.created_at`
 *   (reference_type='purchase'); purchase edits use the edit row's own
 *   `created_at` because that is when the stock changed
 * - refund → `refunds.business_date`
 * - purchase_return → `purchase_returns.business_date`
 * - everything else (stocktakes, adjustments, opening stock) → the
 *   store-local business date of the movement's `created_at` timestamp.
 * UTC timestamps are converted to `settings.timezone`, so a movement created
 * just after local midnight is not mis-dated to the previous UTC day.
 *
 * Opening = sum of `qty_delta` dated before `from`; in = positive deltas in
 * `[from, to]`; out = absolute value of negative deltas in `[from, to]`;
 * closing = opening + in − out. Values use the product's current cost
 * (`products.cost_usd_cents`) — the same documented approximation as the
 * inventory KPIs.
 */
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { movementKind } from './_lib/inventory';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';

export interface InventoryStatementEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface InventoryStatementContext {
  request: Request;
  env: InventoryStatementEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

function parseDateQueryParam(
  raw: string | null,
  field: string,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!DATE_PATTERN.test(trimmed) || !isCalendarDate(trimmed)) {
    return {
      ok: false,
      response: validationError(field, `${field} must be a YYYY-MM-DD calendar date`),
    };
  }
  return { ok: true, value: trimmed };
}

interface ResolvedRange {
  from: string;
  to: string;
  today: string;
}

async function resolveRange(
  db: DatabaseHandle,
  url: URL,
): Promise<{ ok: true; range: ResolvedRange } | { ok: false; response: Response }> {
  const today = businessDateInTz(new Date(), await storeTimezone(db));
  const fromParsed = parseDateQueryParam(url.searchParams.get('from'), 'from');
  if (!fromParsed.ok) return fromParsed;
  const toParsed = parseDateQueryParam(url.searchParams.get('to'), 'to');
  if (!toParsed.ok) return toParsed;
  const from = fromParsed.value ?? `${today.slice(0, 7)}-01`;
  const to = toParsed.value ?? today;
  if (from > to) {
    return { ok: false, response: validationError('from', 'from must not be after to') };
  }
  return { ok: true, range: { from, to, today } };
}

function parsePositiveIntParam(
  raw: string | null,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
  return { ok: true, value: parsed };
}

function trimmedOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeDatePrefix(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  if (text.length < 10) return null;
  const date = text.slice(0, 10);
  return isCalendarDate(date) ? date : null;
}

/**
 * Resolve a stored date or timestamp to a store-local `YYYY-MM-DD` date.
 * Plain `YYYY-MM-DD` business dates pass through; ISO timestamps with a UTC
 * offset are converted into the store timezone before taking the date.
 */
function resolveLocalBusinessDate(
  value: string | null | undefined,
  timeZone: string,
): string | null {
  const text = (value ?? '').trim();
  if (text.length < 10) return null;
  if (text.length === 10) return normalizeDatePrefix(text);
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) {
      try {
        return businessDateInTz(parsed, timeZone);
      } catch {
        // Fall through to the date prefix fallback.
      }
    }
  }
  return normalizeDatePrefix(text);
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/* ------------------------------------------------------------------ */
/* Movement loading + business-date resolution                        */
/* ------------------------------------------------------------------ */

interface RawMovementRow {
  id: number;
  product_id: number;
  qty_delta: number;
  type: string;
  reason: string | null;
  note: string | null;
  reference_type: string | null;
  reference_id: number | null;
  actor: string | null;
  created_at: string;
}

interface ResolvedMovement extends RawMovementRow {
  businessDate: string;
}

interface MovementDateMaps {
  sales: Map<number, string>;
  refunds: Map<number, string>;
  purchases: Map<number, string>;
  purchaseReturns: Map<number, string>;
}

function addRefId(set: Set<number>, value: number | null): void {
  if (value !== null && Number.isSafeInteger(value) && value > 0) set.add(value);
}

async function loadMovementDateMaps(
  db: DatabaseHandle,
  rows: readonly RawMovementRow[],
  timeZone: string,
): Promise<MovementDateMaps> {
  const saleIds = new Set<number>();
  const refundIds = new Set<number>();
  const purchaseIds = new Set<number>();
  const purchaseReturnIds = new Set<number>();

  for (const row of rows) {
    const refType = (row.reference_type ?? '').trim();
    if (refType === 'sale' || (refType === '' && row.type === 'sale')) {
      addRefId(saleIds, row.reference_id);
    } else if (refType === 'refund' || (refType === '' && row.type === 'refund')) {
      addRefId(refundIds, row.reference_id);
    } else if (refType === 'purchase' || (refType === '' && row.type === 'purchase')) {
      addRefId(purchaseIds, row.reference_id);
    } else if (refType === 'purchase_return') {
      addRefId(purchaseReturnIds, row.reference_id);
    }
  }

  const maps: MovementDateMaps = {
    sales: new Map(),
    refunds: new Map(),
    purchases: new Map(),
    purchaseReturns: new Map(),
  };

  if (saleIds.size > 0) {
    const ids = [...saleIds];
    const { results } = await db
      .prepare(
        `SELECT id, business_date FROM sales WHERE id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<{ id: number; business_date: string }>();
    for (const row of results) {
      const date = resolveLocalBusinessDate(row.business_date, timeZone);
      if (date) maps.sales.set(Number(row.id), date);
    }
  }

  if (refundIds.size > 0) {
    const ids = [...refundIds];
    const { results } = await db
      .prepare(
        `SELECT id, business_date FROM refunds WHERE id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<{ id: number; business_date: string }>();
    for (const row of results) {
      const date = resolveLocalBusinessDate(row.business_date, timeZone);
      if (date) maps.refunds.set(Number(row.id), date);
    }
  }

  if (purchaseIds.size > 0) {
    const ids = [...purchaseIds];
    const { results } = await db
      .prepare(
        `SELECT id, received_at, created_at FROM purchases
          WHERE id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<{ id: number; received_at: string | null; created_at: string | null }>();
    for (const row of results) {
      const date =
        resolveLocalBusinessDate(row.received_at, timeZone) ??
        resolveLocalBusinessDate(row.created_at, timeZone);
      if (date) maps.purchases.set(Number(row.id), date);
    }
  }

  if (purchaseReturnIds.size > 0) {
    const ids = [...purchaseReturnIds];
    const { results } = await db
      .prepare(
        `SELECT id, business_date FROM purchase_returns
          WHERE id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<{ id: number; business_date: string }>();
    for (const row of results) {
      const date = resolveLocalBusinessDate(row.business_date, timeZone);
      if (date) maps.purchaseReturns.set(Number(row.id), date);
    }
  }

  return maps;
}

function resolveMovementBusinessDate(
  row: RawMovementRow,
  maps: MovementDateMaps,
  timeZone: string,
): string {
  const createdDate =
    resolveLocalBusinessDate(row.created_at, timeZone) ?? row.created_at.slice(0, 10);
  const refType = (row.reference_type ?? '').trim();
  const id = row.reference_id;

  // A purchase edit changes stock at edit time, not at the original
  // purchase's received date.
  if (refType === 'purchase_edit') return createdDate;

  if (refType === 'sale' || (refType === '' && row.type === 'sale')) {
    if (id !== null) {
      const date = maps.sales.get(id);
      if (date) return date;
    }
    return createdDate;
  }
  if (refType === 'refund' || (refType === '' && row.type === 'refund')) {
    if (id !== null) {
      const date = maps.refunds.get(id);
      if (date) return date;
    }
    return createdDate;
  }
  if (refType === 'purchase' || (refType === '' && row.type === 'purchase')) {
    if (id !== null) {
      const date = maps.purchases.get(id);
      if (date) return date;
    }
    return createdDate;
  }
  if (refType === 'purchase_return') {
    if (id !== null) {
      const date = maps.purchaseReturns.get(id);
      if (date) return date;
    }
    return createdDate;
  }
  return createdDate;
}

async function loadResolvedMovements(
  db: DatabaseHandle,
  opts: { productId?: number; activeProductsOnly?: boolean; timeZone: string },
): Promise<ResolvedMovement[]> {
  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (opts?.productId !== undefined) {
    conditions.push('m.product_id = ?');
    binds.push(opts.productId);
  }
  if (opts?.activeProductsOnly) {
    conditions.push('p.active = 1');
  }
  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(
      `SELECT m.id, m.product_id, m.qty_delta, m.type, m.reason, m.note,
              m.reference_type, m.reference_id, m.actor, m.created_at
         FROM inventory_movements m
         JOIN products p ON p.id = m.product_id${where}
        ORDER BY m.created_at ASC, m.id ASC`,
    )
    .bind(...binds)
    .all<RawMovementRow>();

  const maps = await loadMovementDateMaps(db, results, opts.timeZone);
  return results.map((row) => ({
    ...row,
    businessDate: resolveMovementBusinessDate(row, maps, opts.timeZone),
  }));
}

/* ------------------------------------------------------------------ */
/* Category helpers                                                   */
/* ------------------------------------------------------------------ */

async function hasCategoryParentColumn(db: DatabaseHandle): Promise<boolean> {
  try {
    const { results } = await db
      .prepare('PRAGMA table_info(categories)')
      .bind()
      .all<{ name: string }>();
    return results.some((row) => row.name === 'parent_id');
  } catch {
    return false;
  }
}

async function categorySubtreeIds(
  db: DatabaseHandle,
  categoryId: number,
): Promise<Set<number>> {
  const hasParent = await hasCategoryParentColumn(db);
  const { results } = hasParent
    ? await db
        .prepare('SELECT id, parent_id FROM categories')
        .bind()
        .all<{ id: number; parent_id: number | null }>()
    : await db
        .prepare('SELECT id, NULL AS parent_id FROM categories')
        .bind()
        .all<{ id: number; parent_id: number | null }>();

  const children = new Map<number, number[]>();
  for (const row of results) {
    if (row.parent_id === null || row.parent_id === undefined) continue;
    const list = children.get(row.parent_id) ?? [];
    list.push(row.id);
    children.set(row.parent_id, list);
  }

  const subtree = new Set<number>([categoryId]);
  const queue: number[] = [categoryId];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    for (const child of children.get(current) ?? []) {
      if (subtree.has(child)) continue;
      subtree.add(child);
      queue.push(child);
    }
  }
  return subtree;
}

/* ------------------------------------------------------------------ */
/* Summary: GET /api/reports/inventory-statement                       */
/* ------------------------------------------------------------------ */

interface ProductRow {
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  category_id: number | null;
  category_name_ar: string | null;
  category_name_en: string | null;
  cost_usd_cents: number;
  unit: string;
  base_unit: string;
}

export async function onRequestSummary(
  context: InventoryStatementContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;

  const categoryParsed = parsePositiveIntParam(url.searchParams.get('categoryId'));
  if (!categoryParsed.ok) {
    return validationError('categoryId', 'categoryId must be a positive integer');
  }
  const categoryId = categoryParsed.value;

  const q = url.searchParams.get('q')?.trim() ?? '';
  const rawIncludeZero = (url.searchParams.get('includeZero') ?? '').trim().toLowerCase();
  const includeZero = rawIncludeZero === '1' || rawIncludeZero === 'true';

  const subtree =
    categoryId === null ? null : await categorySubtreeIds(db, categoryId);

  const { results: productRows } = await db
    .prepare(
      `SELECT p.id AS product_id, p.sku, p.name_en, p.name_ar, p.category_id,
              c.name_ar AS category_name_ar, c.name_en AS category_name_en,
              p.cost_usd_cents, p.unit, p.base_unit
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.active = 1
        ORDER BY COALESCE(c.sort_order, 0) ASC, c.id ASC,
                 p.sku COLLATE NOCASE ASC, p.id ASC`,
    )
    .bind()
    .all<ProductRow>();

  const qLower = q.toLowerCase();
  const filteredProducts = productRows.filter((product) => {
    if (subtree !== null) {
      if (product.category_id === null || !subtree.has(product.category_id)) return false;
    }
    if (qLower.length > 0) {
      const haystacks = [
        product.sku ?? '',
        product.name_en ?? '',
        product.name_ar ?? '',
      ];
      if (!haystacks.some((value) => value.toLowerCase().includes(qLower))) return false;
    }
    return true;
  });

  const timeZone = await storeTimezone(db);
  const movements = await loadResolvedMovements(db, {
    activeProductsOnly: true,
    timeZone,
  });
  const totalsByProduct = new Map<number, { opening: number; inQty: number; outQty: number }>();
  for (const movement of movements) {
    const qty = Number(movement.qty_delta ?? 0);
    let agg = totalsByProduct.get(movement.product_id);
    if (!agg) {
      agg = { opening: 0, inQty: 0, outQty: 0 };
      totalsByProduct.set(movement.product_id, agg);
    }
    if (movement.businessDate < from) {
      agg.opening += qty;
    } else if (movement.businessDate <= to) {
      if (qty > 0) agg.inQty += qty;
      else if (qty < 0) agg.outQty += -qty;
    }
  }

  const rows = [];
  const totals = {
    openingQty: 0,
    inQty: 0,
    outQty: 0,
    closingQty: 0,
    openingValueUsdCents: 0,
    closingValueUsdCents: 0,
  };

  for (const product of filteredProducts) {
    const agg = totalsByProduct.get(product.product_id) ?? {
      opening: 0,
      inQty: 0,
      outQty: 0,
    };
    const openingQty = agg.opening;
    const inQty = agg.inQty;
    const outQty = agg.outQty;
    const closingQty = openingQty + inQty - outQty;
    if (
      !includeZero &&
      openingQty === 0 &&
      closingQty === 0 &&
      inQty === 0 &&
      outQty === 0
    ) {
      continue;
    }
    const cost = Number(product.cost_usd_cents ?? 0);
    const openingValueUsdCents = openingQty * cost;
    const closingValueUsdCents = closingQty * cost;
    rows.push({
      productId: product.product_id,
      sku: product.sku,
      nameAr: trimmedOrNull(product.name_ar),
      nameEn: trimmedOrNull(product.name_en),
      categoryId: product.category_id ?? null,
      categoryNameAr: trimmedOrNull(product.category_name_ar),
      categoryNameEn: trimmedOrNull(product.category_name_en),
      unit: product.unit,
      baseUnit: product.base_unit ?? 'piece',
      openingQty,
      inQty,
      outQty,
      closingQty,
      costUsdCents: cost,
      openingValueUsdCents,
      closingValueUsdCents,
    });
    totals.openingQty += openingQty;
    totals.inQty += inQty;
    totals.outQty += outQty;
    totals.closingQty += closingQty;
    totals.openingValueUsdCents += openingValueUsdCents;
    totals.closingValueUsdCents += closingValueUsdCents;
  }

  return json({ from, to, rows, totals });
}

/* ------------------------------------------------------------------ */
/* Movements: GET /api/reports/inventory-statement/movements           */
/* ------------------------------------------------------------------ */

interface MovementProductRow extends ProductRow {
  active: number;
}

interface SaleRefRow {
  id: number;
  receipt_no: string;
  party_name: string | null;
}

interface RefundRefRow {
  id: number;
  sale_id: number;
  receipt_no: string | null;
  party_name: string | null;
}

interface PurchaseRefRow {
  id: number;
  invoice_ref: string | null;
  supplier_name: string | null;
}

interface PurchaseReturnRefRow {
  id: number;
  return_no: string;
  supplier_name: string | null;
}

interface MovementDetailMaps {
  sales: Map<number, SaleRefRow>;
  refunds: Map<number, RefundRefRow>;
  purchases: Map<number, PurchaseRefRow>;
  purchaseReturns: Map<number, PurchaseReturnRefRow>;
  saleCosts: Map<number, number>;
  refundCosts: Map<number, number>;
  purchaseCosts: Map<number, number>;
  purchaseReturnCosts: Map<number, number>;
  stocktakes: Map<number, string>;
}

function baseUnitCost(
  lineTotalUsdCents: number | null | undefined,
  baseQty: number | null | undefined,
  fallbackUnitCost: number | null | undefined,
): number | null {
  const total = Number(lineTotalUsdCents ?? NaN);
  const qty = Number(baseQty ?? NaN);
  if (Number.isFinite(total) && Number.isFinite(qty) && qty > 0) {
    return Math.floor((total + qty - 1) / qty);
  }
  const fallback = Number(fallbackUnitCost ?? NaN);
  return Number.isFinite(fallback) ? fallback : null;
}

async function loadMovementDetails(
  db: DatabaseHandle,
  productId: number,
  rows: readonly ResolvedMovement[],
): Promise<MovementDetailMaps> {
  const saleIds = new Set<number>();
  const refundIds = new Set<number>();
  const purchaseIds = new Set<number>();
  const purchaseReturnIds = new Set<number>();
  const stocktakeIds = new Set<number>();

  for (const row of rows) {
    const refType = (row.reference_type ?? '').trim();
    if (refType === 'sale' || (refType === '' && row.type === 'sale')) {
      addRefId(saleIds, row.reference_id);
    } else if (refType === 'refund' || (refType === '' && row.type === 'refund')) {
      addRefId(refundIds, row.reference_id);
    } else if (
      refType === 'purchase' ||
      refType === 'purchase_edit' ||
      (refType === '' && row.type === 'purchase')
    ) {
      addRefId(purchaseIds, row.reference_id);
    } else if (refType === 'purchase_return') {
      addRefId(purchaseReturnIds, row.reference_id);
    } else if (refType === 'stocktake') {
      addRefId(stocktakeIds, row.reference_id);
    }
  }

  const maps: MovementDetailMaps = {
    sales: new Map(),
    refunds: new Map(),
    purchases: new Map(),
    purchaseReturns: new Map(),
    saleCosts: new Map(),
    refundCosts: new Map(),
    purchaseCosts: new Map(),
    purchaseReturnCosts: new Map(),
    stocktakes: new Map(),
  };

  if (saleIds.size > 0) {
    const ids = [...saleIds];
    const { results } = await db
      .prepare(
        `SELECT s.id, s.receipt_no,
                COALESCE(NULLIF(TRIM(s.customer_name), ''), c.name) AS party_name
           FROM sales s
           LEFT JOIN customers c ON c.id = s.customer_id
          WHERE s.id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<SaleRefRow>();
    for (const row of results) maps.sales.set(Number(row.id), row);

    const { results: costRows } = await db
      .prepare(
        `SELECT sale_id, unit_cost_usd_cents FROM sale_items
          WHERE product_id = ? AND sale_id IN (${placeholders(ids.length)})
          ORDER BY id ASC`,
      )
      .bind(productId, ...ids)
      .all<{ sale_id: number; unit_cost_usd_cents: number }>();
    for (const row of costRows) {
      maps.saleCosts.set(Number(row.sale_id), Number(row.unit_cost_usd_cents ?? 0));
    }
  }

  if (refundIds.size > 0) {
    const ids = [...refundIds];
    const { results } = await db
      .prepare(
        `SELECT r.id, r.sale_id, s.receipt_no,
                COALESCE(NULLIF(TRIM(s.customer_name), ''), c.name) AS party_name
           FROM refunds r
           JOIN sales s ON s.id = r.sale_id
           LEFT JOIN customers c ON c.id = s.customer_id
          WHERE r.id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<RefundRefRow>();
    for (const row of results) maps.refunds.set(Number(row.id), row);

    const { results: costRows } = await db
      .prepare(
        `SELECT refund_id, unit_cost_usd_cents FROM refund_items
          WHERE product_id = ? AND refund_id IN (${placeholders(ids.length)})
          ORDER BY id ASC`,
      )
      .bind(productId, ...ids)
      .all<{ refund_id: number; unit_cost_usd_cents: number }>();
    for (const row of costRows) {
      maps.refundCosts.set(Number(row.refund_id), Number(row.unit_cost_usd_cents ?? 0));
    }
  }

  if (purchaseIds.size > 0) {
    const ids = [...purchaseIds];
    const { results } = await db
      .prepare(
        `SELECT p.id, p.invoice_ref, s.name AS supplier_name
           FROM purchases p
           JOIN suppliers s ON s.id = p.supplier_id
          WHERE p.id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<PurchaseRefRow>();
    for (const row of results) maps.purchases.set(Number(row.id), row);

    const { results: costRows } = await db
      .prepare(
        `SELECT purchase_id, line_total_usd_cents, base_qty, unit_cost_usd_cents
           FROM purchase_items
          WHERE product_id = ? AND purchase_id IN (${placeholders(ids.length)})
          ORDER BY id ASC`,
      )
      .bind(productId, ...ids)
      .all<{
        purchase_id: number;
        line_total_usd_cents: number;
        base_qty: number;
        unit_cost_usd_cents: number;
      }>();
    for (const row of costRows) {
      const cost = baseUnitCost(
        row.line_total_usd_cents,
        row.base_qty,
        row.unit_cost_usd_cents,
      );
      if (cost !== null) maps.purchaseCosts.set(Number(row.purchase_id), cost);
    }
  }

  if (purchaseReturnIds.size > 0) {
    const ids = [...purchaseReturnIds];
    const { results } = await db
      .prepare(
        `SELECT pr.id, pr.return_no, s.name AS supplier_name
           FROM purchase_returns pr
           JOIN suppliers s ON s.id = pr.supplier_id
          WHERE pr.id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<PurchaseReturnRefRow>();
    for (const row of results) maps.purchaseReturns.set(Number(row.id), row);

    const { results: costRows } = await db
      .prepare(
        `SELECT return_id, line_total_usd_cents, base_qty, unit_cost_usd_cents
           FROM purchase_return_items
          WHERE product_id = ? AND return_id IN (${placeholders(ids.length)})
          ORDER BY id ASC`,
      )
      .bind(productId, ...ids)
      .all<{
        return_id: number;
        line_total_usd_cents: number;
        base_qty: number;
        unit_cost_usd_cents: number;
      }>();
    for (const row of costRows) {
      const cost = baseUnitCost(
        row.line_total_usd_cents,
        row.base_qty,
        row.unit_cost_usd_cents,
      );
      if (cost !== null) maps.purchaseReturnCosts.set(Number(row.return_id), cost);
    }
  }

  if (stocktakeIds.size > 0) {
    const ids = [...stocktakeIds];
    const { results } = await db
      .prepare(
        `SELECT id, name FROM stocktake_sessions
          WHERE id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<{ id: number; name: string }>();
    for (const row of results) maps.stocktakes.set(Number(row.id), row.name);
  }

  return maps;
}

export async function onRequestMovements(
  context: InventoryStatementContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const productIdParsed = parsePositiveIntParam(url.searchParams.get('productId'));
  if (!productIdParsed.ok) {
    return validationError('productId', 'productId must be a positive integer');
  }
  if (productIdParsed.value === null) {
    return validationError('productId', 'productId is required');
  }
  const productId = productIdParsed.value;

  const rangeResult = await resolveRange(db, url);
  if (!rangeResult.ok) return rangeResult.response;
  const { from, to } = rangeResult.range;

  const product = await db
    .prepare(
      `SELECT p.id AS product_id, p.sku, p.name_en, p.name_ar, p.category_id,
              c.name_ar AS category_name_ar, c.name_en AS category_name_en,
              p.cost_usd_cents, p.unit, p.base_unit, p.active
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.id = ?`,
    )
    .bind(productId)
    .first<MovementProductRow>();
  if (!product) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found', { productId });
  }

  const timeZone = await storeTimezone(db);
  const movements = await loadResolvedMovements(db, { productId, timeZone });
  movements.sort((a, b) => {
    if (a.businessDate !== b.businessDate) return a.businessDate < b.businessDate ? -1 : 1;
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    return a.id - b.id;
  });

  let openingQty = 0;
  const inRange: ResolvedMovement[] = [];
  for (const movement of movements) {
    if (movement.businessDate < from) openingQty += Number(movement.qty_delta ?? 0);
    else if (movement.businessDate <= to) inRange.push(movement);
  }

  const details = await loadMovementDetails(db, productId, inRange);
  const fallbackCost = Number(product.cost_usd_cents ?? 0);

  let runningQty = openingQty;
  let inQty = 0;
  let outQty = 0;
  const rows = inRange.map((movement) => {
    const qtyDelta = Number(movement.qty_delta ?? 0);
    if (qtyDelta > 0) inQty += qtyDelta;
    else if (qtyDelta < 0) outQty += -qtyDelta;
    runningQty += qtyDelta;

    const refType = (movement.reference_type ?? '').trim();
    const referenceType = trimmedOrNull(movement.reference_type);
    const referenceId = movement.reference_id ?? null;
    let refNo: string | null = null;
    let description: string | null = null;
    let partyName: string | null = null;
    let unitCost: number | null = null;

    if (refType === 'sale' || (refType === '' && movement.type === 'sale')) {
      const sale = referenceId === null ? undefined : details.sales.get(referenceId);
      if (sale) {
        refNo = sale.receipt_no;
        partyName = trimmedOrNull(sale.party_name);
        description = `فاتورة بيع ${sale.receipt_no}`;
      }
      if (referenceId !== null) unitCost = details.saleCosts.get(referenceId) ?? null;
    } else if (refType === 'refund' || (refType === '' && movement.type === 'refund')) {
      const refund = referenceId === null ? undefined : details.refunds.get(referenceId);
      if (refund) {
        const receiptNo = trimmedOrNull(refund.receipt_no);
        refNo = receiptNo;
        partyName = trimmedOrNull(refund.party_name);
        description = receiptNo
          ? `مرتجع بيع — ${receiptNo}`
          : `مرتجع بيع #${refund.id}`;
      }
      if (referenceId !== null) unitCost = details.refundCosts.get(referenceId) ?? null;
    } else if (
      refType === 'purchase' ||
      refType === 'purchase_edit' ||
      (refType === '' && movement.type === 'purchase')
    ) {
      const purchase = referenceId === null ? undefined : details.purchases.get(referenceId);
      if (purchase) {
        const invoiceRef = trimmedOrNull(purchase.invoice_ref) ?? `#${purchase.id}`;
        refNo = invoiceRef;
        partyName = trimmedOrNull(purchase.supplier_name);
        description = `فاتورة شراء ${invoiceRef}`;
      }
      if (referenceId !== null) unitCost = details.purchaseCosts.get(referenceId) ?? null;
    } else if (refType === 'purchase_return') {
      const purchaseReturn =
        referenceId === null ? undefined : details.purchaseReturns.get(referenceId);
      if (purchaseReturn) {
        refNo = purchaseReturn.return_no;
        partyName = trimmedOrNull(purchaseReturn.supplier_name);
        description = `مرتجع مشتريات ${purchaseReturn.return_no}`;
      }
      if (referenceId !== null) {
        unitCost = details.purchaseReturnCosts.get(referenceId) ?? null;
      }
    } else if (refType === 'stocktake') {
      const sessionName = referenceId === null ? undefined : details.stocktakes.get(referenceId);
      if (sessionName !== undefined) {
        refNo = sessionName;
        description = `جرد: ${sessionName}`;
      } else {
        description = trimmedOrNull(movement.note) ?? trimmedOrNull(movement.reason);
      }
    } else {
      description = trimmedOrNull(movement.note) ?? trimmedOrNull(movement.reason);
    }

    const resolvedUnitCost = unitCost ?? fallbackCost;
    const valueUsdCents = Math.abs(qtyDelta) * resolvedUnitCost;

    return {
      id: movement.id,
      date: movement.businessDate,
      createdAt: movement.created_at,
      rawType: movement.type,
      kind: movementKind(movement.type, movement.reason),
      reason: trimmedOrNull(movement.reason),
      qtyDelta,
      direction: qtyDelta > 0 ? ('in' as const) : ('out' as const),
      runningQty,
      referenceType,
      referenceId,
      refNo,
      description,
      partyName,
      note: trimmedOrNull(movement.note),
      actor: trimmedOrNull(movement.actor),
      unitCostUsdCents: resolvedUnitCost,
      valueUsdCents,
    };
  });

  return json({
    from,
    to,
    product: {
      productId: product.product_id,
      sku: product.sku,
      nameAr: trimmedOrNull(product.name_ar),
      nameEn: trimmedOrNull(product.name_en),
      categoryId: product.category_id ?? null,
      categoryNameAr: trimmedOrNull(product.category_name_ar),
      categoryNameEn: trimmedOrNull(product.category_name_en),
      unit: product.unit,
      baseUnit: product.base_unit ?? 'piece',
      costUsdCents: fallbackCost,
    },
    openingQty,
    rows,
    totals: {
      inQty,
      outQty,
      closingQty: openingQty + inQty - outQty,
    },
  });
}

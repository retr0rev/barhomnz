/**
 * Inventory valuation report (v5.0 advanced suite, feature 5).
 *
 * Route (wired in server/routes.mjs):
 * - `GET /api/reports/inventory-valuation?method=average|fifo&categoryId=&q=&includeZero=1`
 *   → `{ method, categoryId, q, includeZero, rows, totals }`
 *
 * Methods:
 * - `average` (default): weighted-average approximation using the product's
 *   current cost — `unitCost = products.cost_usd_cents`,
 *   `totalValue = on_hand × unitCost`.
 * - `fifo`: builds purchase layers from `purchase_items` (base-unit cost =
 *   `ceil(line_total_usd_cents / base_qty)`, falling back to the product's
 *   current cost) and depletes them chronologically by
 *   `inventory_movements.qty_delta`. Non-purchase inflows (opening stock,
 *   adjustments, refunds, stocktake gains) create layers at the product's
 *   current cost. Any residual difference between the remaining layer
 *   quantity and `products.on_hand` is reconciled with an adjustment layer
 *   (shortfall) or by trimming the oldest layers, so the remaining layers
 *   always sum to `on_hand` and the reported value is their sum
 *   (`remainingQty × unitCost`). Unit costs are whole cents (ceil for
 *   purchases), so the value is a documented whole-cent approximation.
 *
 * Movement business dates are resolved from their source documents using
 * the same rules as `inventoryStatement.ts`: purchases use
 * `purchases.received_at` (else `created_at`), sales/refunds and purchase
 * returns use their `business_date`, purchase edits and everything else use
 * the store-local date of `created_at`.
 *
 * Only active products are valued. `includeZero` defaults to off (rows with
 * `on_hand = 0` are hidden unless `includeZero=1`).
 */
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';

export interface InventoryValuationEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface InventoryValuationContext {
  request: Request;
  env: InventoryValuationEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export type ValuationMethod = 'average' | 'moving_average' | 'fifo';
export type ValuationLayerSource = 'purchase' | 'opening' | 'adjustment' | 'layer';

export interface ValuationLayerDto {
  date: string;
  source: ValuationLayerSource;
  ref: string | null;
  qty: number;
  remainingQty: number;
  unitCostUsdCents: number;
  remainingValueUsdCents: number;
}

export interface ValuationRowDto {
  productId: number;
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  categoryId: number | null;
  categoryNameAr: string | null;
  categoryNameEn: string | null;
  unit: string;
  baseUnit: string;
  onHandQty: number;
  unitCostUsdCents: number;
  totalValueUsdCents: number;
  layers: ValuationLayerDto[];
}

export interface InventoryValuationResponse {
  method: ValuationMethod;
  categoryId: number | null;
  q: string;
  includeZero: boolean;
  rows: ValuationRowDto[];
  totals: { totalQty: number; totalValueUsdCents: number };
}

/* ------------------------------------------------------------------ */
/* Generic helpers                                                     */
/* ------------------------------------------------------------------ */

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
/* Category helpers (same subtree rules as inventoryStatement)         */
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
/* Movement loading + business-date resolution                         */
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
  created_at: string;
}

interface ResolvedMovement extends RawMovementRow {
  businessDate: string;
  refType: string;
}

interface MovementDateMaps {
  sales: Map<number, string>;
  refunds: Map<number, string>;
  purchases: Map<number, { date: string; ref: string | null }>;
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
      .prepare(`SELECT id, business_date FROM sales WHERE id IN (${placeholders(ids.length)})`)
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
      .prepare(`SELECT id, business_date FROM refunds WHERE id IN (${placeholders(ids.length)})`)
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
        `SELECT id, invoice_ref, received_at, created_at FROM purchases
          WHERE id IN (${placeholders(ids.length)})`,
      )
      .bind(...ids)
      .all<{
        id: number;
        invoice_ref: string | null;
        received_at: string | null;
        created_at: string | null;
      }>();
    for (const row of results) {
      const date =
        resolveLocalBusinessDate(row.received_at, timeZone) ??
        resolveLocalBusinessDate(row.created_at, timeZone);
      if (date) {
        maps.purchases.set(Number(row.id), {
          date,
          ref: trimmedOrNull(row.invoice_ref) ?? `#${row.id}`,
        });
      }
    }
  }

  if (purchaseReturnIds.size > 0) {
    const ids = [...purchaseReturnIds];
    const { results } = await db
      .prepare(
        `SELECT id, business_date FROM purchase_returns WHERE id IN (${placeholders(ids.length)})`,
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
  refType: string,
  maps: MovementDateMaps,
  timeZone: string,
): string {
  const createdDate =
    resolveLocalBusinessDate(row.created_at, timeZone) ?? row.created_at.slice(0, 10);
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
      const date = maps.purchases.get(id)?.date;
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
  timeZone: string,
): Promise<{ movements: ResolvedMovement[]; purchaseInfo: MovementDateMaps['purchases'] }> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.product_id, m.qty_delta, m.type, m.reason, m.note,
              m.reference_type, m.reference_id, m.created_at
         FROM inventory_movements m
         JOIN products p ON p.id = m.product_id
        WHERE p.active = 1
        ORDER BY m.created_at ASC, m.id ASC`,
    )
    .bind()
    .all<RawMovementRow>();

  const maps = await loadMovementDateMaps(db, results, timeZone);
  const movements = results.map((row) => {
    const refType = (row.reference_type ?? '').trim();
    return {
      ...row,
      refType,
      businessDate: resolveMovementBusinessDate(row, refType, maps, timeZone),
    };
  });
  return { movements, purchaseInfo: maps.purchases };
}

/* ------------------------------------------------------------------ */
/* Purchase layer costs                                                */
/* ------------------------------------------------------------------ */

interface PurchaseLineCost {
  baseQty: number;
  lineTotalUsdCents: number;
}

/** Base-unit cost per (product, purchase): aggregated purchase lines. */
async function loadPurchaseCosts(
  db: DatabaseHandle,
): Promise<Map<number, Map<number, PurchaseLineCost>>> {
  const { results } = await db
    .prepare(
      `SELECT pi.purchase_id, pi.product_id, pi.base_qty, pi.line_total_usd_cents
         FROM purchase_items pi
         JOIN products p ON p.id = pi.product_id
        WHERE p.active = 1
        ORDER BY pi.id ASC`,
    )
    .bind()
    .all<{
      purchase_id: number;
      product_id: number;
      base_qty: number;
      line_total_usd_cents: number;
    }>();

  const map = new Map<number, Map<number, PurchaseLineCost>>();
  for (const row of results) {
    const productId = Number(row.product_id);
    const purchaseId = Number(row.purchase_id);
    const baseQty = Number(row.base_qty ?? 0);
    const lineTotal = Number(row.line_total_usd_cents ?? 0);
    let byPurchase = map.get(productId);
    if (!byPurchase) {
      byPurchase = new Map();
      map.set(productId, byPurchase);
    }
    const existing = byPurchase.get(purchaseId);
    if (existing) {
      existing.baseQty += baseQty > 0 ? baseQty : 0;
      existing.lineTotalUsdCents += lineTotal;
    } else {
      byPurchase.set(purchaseId, {
        baseQty: baseQty > 0 ? baseQty : 0,
        lineTotalUsdCents: lineTotal,
      });
    }
  }
  return map;
}

/** Whole-cent base-unit cost: ceil(line total / base qty), as in inventoryStatement. */
function ceilUnitCost(totalUsdCents: number, baseQty: number): number {
  if (!Number.isFinite(totalUsdCents) || !Number.isFinite(baseQty) || baseQty <= 0) return 0;
  return Math.floor((totalUsdCents + baseQty - 1) / baseQty);
}

/* ------------------------------------------------------------------ */
/* FIFO layers                                                         */
/* ------------------------------------------------------------------ */

interface LayerState {
  date: string;
  source: ValuationLayerSource;
  ref: string | null;
  qty: number;
  remainingQty: number;
  unitCostUsdCents: number;
}

function inflowSource(movement: ResolvedMovement): ValuationLayerSource {
  const note = (movement.note ?? '').toLowerCase();
  const reason = (movement.reason ?? '').toLowerCase();
  const refType = movement.refType;
  if (reason === 'opening' || refType === 'opening' || note.includes('opening')) {
    return 'opening';
  }
  if (
    movement.type === 'adjustment' ||
    refType === 'stocktake' ||
    refType === 'purchase_edit' ||
    reason.includes('stocktake') ||
    reason.includes('count') ||
    note.includes('stocktake') ||
    note.includes('count')
  ) {
    return 'adjustment';
  }
  return 'layer';
}

function inflowRef(movement: ResolvedMovement): string | null {
  return (
    trimmedOrNull(movement.note) ??
    trimmedOrNull(movement.reason) ??
    (movement.reference_id !== null ? `#${movement.reference_id}` : null)
  );
}

function buildFifoForProduct(
  product: { productId: number; costUsdCents: number; onHand: number },
  movements: readonly ResolvedMovement[],
  purchaseInfo: MovementDateMaps['purchases'],
  purchaseCosts: Map<number, PurchaseLineCost> | undefined,
  today: string,
): ValuationLayerDto[] {
  const layers: LayerState[] = [];
  let deficit = 0;
  const fallbackCost = product.costUsdCents;

  for (const movement of movements) {
    const delta = Number(movement.qty_delta ?? 0);
    if (!Number.isFinite(delta) || delta === 0) continue;

    if (delta > 0) {
      let qty = delta;
      // Uncovered earlier outflows absorb inflows first so layer quantity
      // tracks the cumulative ledger balance.
      if (deficit > 0) {
        const used = Math.min(deficit, qty);
        deficit -= used;
        qty -= used;
      }
      if (qty <= 0) continue;

      const isPurchase =
        movement.refType === 'purchase' ||
        (movement.refType === '' && movement.type === 'purchase');
      let source: ValuationLayerSource;
      let ref: string | null;
      let unitCost: number;
      if (isPurchase) {
        source = 'purchase';
        const purchaseId = movement.reference_id;
        const info = purchaseId !== null ? purchaseInfo.get(purchaseId) : undefined;
        ref = info?.ref ?? (purchaseId !== null ? `#${purchaseId}` : null);
        const line = purchaseId !== null ? purchaseCosts?.get(purchaseId) : undefined;
        unitCost =
          line && line.baseQty > 0
            ? ceilUnitCost(line.lineTotalUsdCents, line.baseQty)
            : fallbackCost;
      } else {
        source = inflowSource(movement);
        ref = inflowRef(movement);
        unitCost = fallbackCost;
      }
      layers.push({
        date: movement.businessDate,
        source,
        ref,
        qty,
        remainingQty: qty,
        unitCostUsdCents: unitCost,
      });
    } else {
      let need = -delta;
      for (const layer of layers) {
        if (need <= 0) break;
        if (layer.remainingQty <= 0) continue;
        const take = Math.min(layer.remainingQty, need);
        layer.remainingQty -= take;
        need -= take;
      }
      if (need > 0) deficit += need;
    }
  }

  // Reconcile with products.on_hand (source of truth).
  let layersQty = 0;
  for (const layer of layers) layersQty += layer.remainingQty;
  const diff = product.onHand - layersQty;
  if (diff > 0) {
    layers.push({
      date: today,
      source: 'adjustment',
      ref: 'stock adjustment',
      qty: diff,
      remainingQty: diff,
      unitCostUsdCents: fallbackCost,
    });
  } else if (diff < 0) {
    let trim = -diff;
    for (const layer of layers) {
      if (trim <= 0) break;
      if (layer.remainingQty <= 0) continue;
      const take = Math.min(layer.remainingQty, trim);
      layer.remainingQty -= take;
      trim -= take;
    }
  }

  return layers
    .filter((layer) => layer.remainingQty > 0)
    .map((layer) => ({
      date: layer.date,
      source: layer.source,
      ref: layer.ref,
      qty: layer.qty,
      remainingQty: layer.remainingQty,
      unitCostUsdCents: layer.unitCostUsdCents,
      remainingValueUsdCents: layer.remainingQty * layer.unitCostUsdCents,
    }));
}

/** Half-up integer division for non-negative values. */
function roundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  const num = BigInt(Math.max(0, Math.trunc(numerator)));
  const den = BigInt(Math.trunc(denominator));
  return Number((num * 2n + den) / (2n * den));
}

/**
 * True perpetual moving weighted-average cost replayed chronologically over
 * inventory movements, reconciled to `products.on_hand`.
 */
function buildMovingAverageForProduct(
  product: { productId: number; costUsdCents: number; onHand: number },
  movements: readonly ResolvedMovement[],
  purchaseCosts: Map<number, PurchaseLineCost> | undefined,
): { unitCostUsdCents: number; totalValueUsdCents: number } {
  const fallbackCost = product.costUsdCents;
  let poolQty = 0;
  let poolValue = 0;
  let deficit = 0;

  for (const movement of movements) {
    const delta = Number(movement.qty_delta ?? 0);
    if (!Number.isFinite(delta) || delta === 0) continue;

    if (delta > 0) {
      let qty = delta;
      if (deficit > 0) {
        const used = Math.min(deficit, qty);
        deficit -= used;
        qty -= used;
      }
      if (qty <= 0) continue;

      const isPurchase =
        movement.refType === 'purchase' ||
        (movement.refType === '' && movement.type === 'purchase');
      let addedValue: number;
      if (isPurchase) {
        const purchaseId = movement.reference_id;
        const line = purchaseId !== null ? purchaseCosts?.get(purchaseId) : undefined;
        addedValue =
          line && line.baseQty > 0
            ? roundHalfUp(line.lineTotalUsdCents * qty, line.baseQty)
            : qty * fallbackCost;
      } else {
        addedValue =
          poolQty > 0 ? roundHalfUp(poolValue * qty, poolQty) : qty * fallbackCost;
      }
      poolQty += qty;
      poolValue += addedValue;
    } else {
      let need = -delta;
      if (poolQty > 0) {
        const take = Math.min(poolQty, need);
        const outValue =
          take === poolQty ? poolValue : roundHalfUp(poolValue * take, poolQty);
        poolQty -= take;
        poolValue -= outValue;
        need -= take;
      }
      if (need > 0) deficit += need;
    }
  }

  if (product.onHand <= 0) {
    return {
      unitCostUsdCents: poolQty > 0 ? roundHalfUp(poolValue, poolQty) : fallbackCost,
      totalValueUsdCents: 0,
    };
  }

  let totalValueUsdCents: number;
  if (poolQty === product.onHand) {
    totalValueUsdCents = poolValue;
  } else if (poolQty <= 0) {
    totalValueUsdCents = product.onHand * fallbackCost;
  } else if (product.onHand > poolQty) {
    totalValueUsdCents = poolValue + (product.onHand - poolQty) * fallbackCost;
  } else {
    totalValueUsdCents = roundHalfUp(poolValue * product.onHand, poolQty);
  }

  return {
    unitCostUsdCents: roundHalfUp(totalValueUsdCents, product.onHand),
    totalValueUsdCents,
  };
}

/* ------------------------------------------------------------------ */
/* GET /api/reports/inventory-valuation                                */
/* ------------------------------------------------------------------ */

interface ValuationProductRow {
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  category_id: number | null;
  category_name_ar: string | null;
  category_name_en: string | null;
  cost_usd_cents: number;
  on_hand: number;
  unit: string;
  base_unit: string;
}

export async function onRequestGet(
  context: InventoryValuationContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const methodRaw = (url.searchParams.get('method') ?? '').trim().toLowerCase();
  const method: ValuationMethod = methodRaw === '' ? 'average' : (methodRaw as ValuationMethod);
  if (method !== 'average' && method !== 'moving_average' && method !== 'fifo') {
    return validationError('method', "method must be 'average', 'moving_average' or 'fifo'");
  }

  const categoryParsed = parsePositiveIntParam(url.searchParams.get('categoryId'));
  if (!categoryParsed.ok) {
    return validationError('categoryId', 'categoryId must be a positive integer');
  }
  const categoryId = categoryParsed.value;
  const q = url.searchParams.get('q')?.trim() ?? '';
  const includeZeroRaw = (url.searchParams.get('includeZero') ?? '').trim().toLowerCase();
  const includeZero = includeZeroRaw === '1' || includeZeroRaw === 'true';

  const subtree = categoryId === null ? null : await categorySubtreeIds(db, categoryId);

  const { results: productRows } = await db
    .prepare(
      `SELECT p.id AS product_id, p.sku, p.name_en, p.name_ar, p.category_id,
              c.name_ar AS category_name_ar, c.name_en AS category_name_en,
              p.cost_usd_cents, p.on_hand, p.unit, p.base_unit
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.active = 1
        ORDER BY COALESCE(c.sort_order, 0) ASC, c.id ASC,
                 p.sku COLLATE NOCASE ASC, p.id ASC`,
    )
    .bind()
    .all<ValuationProductRow>();

  const qLower = q.toLowerCase();
  const products = productRows.filter((product) => {
    if (subtree !== null) {
      if (product.category_id === null || !subtree.has(product.category_id)) return false;
    }
    if (qLower.length > 0) {
      const haystacks = [product.sku ?? '', product.name_en ?? '', product.name_ar ?? ''];
      if (!haystacks.some((value) => value.toLowerCase().includes(qLower))) return false;
    }
    if (!includeZero && Number(product.on_hand ?? 0) === 0) return false;
    return true;
  });

  const timeZone = await storeTimezone(db);
  const today = businessDateInTz(new Date(), timeZone);

  let movementsByProduct = new Map<number, ResolvedMovement[]>();
  let purchaseInfo: MovementDateMaps['purchases'] = new Map();
  let purchaseCosts = new Map<number, Map<number, PurchaseLineCost>>();

  if ((method === 'fifo' || method === 'moving_average') && products.length > 0) {
    const loaded = await loadResolvedMovements(db, timeZone);
    purchaseInfo = loaded.purchaseInfo;
    purchaseCosts = await loadPurchaseCosts(db);
    const grouped = new Map<number, ResolvedMovement[]>();
    for (const movement of loaded.movements) {
      const productId = Number(movement.product_id);
      const list = grouped.get(productId) ?? [];
      list.push(movement);
      grouped.set(productId, list);
    }
    // Chronological: resolved business date, then created_at, then id.
    for (const list of grouped.values()) {
      list.sort((a, b) => {
        if (a.businessDate !== b.businessDate) return a.businessDate < b.businessDate ? -1 : 1;
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
        return Number(a.id) - Number(b.id);
      });
    }
    movementsByProduct = grouped;
  }

  const rows: ValuationRowDto[] = [];
  const totals = { totalQty: 0, totalValueUsdCents: 0 };

  for (const product of products) {
    const productId = Number(product.product_id);
    const onHand = Number(product.on_hand ?? 0);
    const cost = Number(product.cost_usd_cents ?? 0);

    let layers: ValuationLayerDto[] = [];
    let totalValueUsdCents: number;
    let unitCostUsdCents: number;

    if (method === 'average') {
      unitCostUsdCents = cost;
      totalValueUsdCents = onHand * cost;
    } else if (method === 'moving_average') {
      const moving = buildMovingAverageForProduct(
        { productId, costUsdCents: cost, onHand },
        movementsByProduct.get(productId) ?? [],
        purchaseCosts.get(productId),
      );
      unitCostUsdCents = moving.unitCostUsdCents;
      totalValueUsdCents = moving.totalValueUsdCents;
    } else {
      layers = buildFifoForProduct(
        { productId, costUsdCents: cost, onHand },
        movementsByProduct.get(productId) ?? [],
        purchaseInfo,
        purchaseCosts.get(productId),
        today,
      );
      totalValueUsdCents = 0;
      for (const layer of layers) totalValueUsdCents += layer.remainingValueUsdCents;
      unitCostUsdCents = onHand > 0 ? Math.round(totalValueUsdCents / onHand) : cost;
    }

    rows.push({
      productId,
      sku: product.sku,
      nameAr: trimmedOrNull(product.name_ar),
      nameEn: trimmedOrNull(product.name_en),
      categoryId: product.category_id ?? null,
      categoryNameAr: trimmedOrNull(product.category_name_ar),
      categoryNameEn: trimmedOrNull(product.category_name_en),
      unit: product.unit,
      baseUnit: product.base_unit ?? 'piece',
      onHandQty: onHand,
      unitCostUsdCents,
      totalValueUsdCents,
      layers,
    });
    totals.totalQty += onHand;
    totals.totalValueUsdCents += totalValueUsdCents;
  }

  const body: InventoryValuationResponse = {
    method,
    categoryId,
    q,
    includeZero,
    rows,
    totals,
  };
  return json(body);
}

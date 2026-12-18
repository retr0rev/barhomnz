/**
 * Inventory API:
 *
 * - `GET /api/inventory/kpis` — header cards. All KPIs are computed over
 *   ACTIVE products only. `lowStockCount` uses the effective threshold from
 *   SCHEMA.md (`low_stock_threshold ?? (reorder_point > 0 ? reorder_point :
 *   settings.low_stock_threshold)`), so with the default global 0 and
 *   reorder_point 0 it matches the legacy behavior exactly. Out-of-stock
 *   (`on_hand <= 0`) is counted separately. v2 adds `outOfStockCount`,
 *   `activeProducts` and `retailStockValueUsdCents`.
 * - `GET /api/inventory/movements?productId=&kind=&q=&limit=` — newest-first
 *   stock ledger rows with product/category joins and per-product running
 *   `qtyBefore`/`qtyAfter` totals (computed over the full history before
 *   filters are applied). Default limit 300, max 1000.
 */
import type { KpiDto, StockMovementDto, StockMovementKind } from '../../shared/types';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { STOCK_MOVEMENT_KINDS, movementKind } from './_lib/inventory';

export interface InventoryEnv {
  DB: DatabaseHandle;
}

export interface InventoryContext {
  request: Request;
  env: InventoryEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface KpiRow {
  total_skus: number;
  active_products: number;
  low_stock_count: number;
  out_of_stock_count: number;
  bins_in_use: number;
  total_units: number;
  stock_value_usd_cents: number;
  retail_stock_value_usd_cents: number;
}

const KPI_SQL = `
  SELECT
    COUNT(*) AS total_skus,
    COUNT(*) AS active_products,
    COALESCE(SUM(
      CASE WHEN p.on_hand > 0
            AND p.on_hand <= COALESCE(
              p.low_stock_threshold,
              CASE WHEN p.reorder_point > 0 THEN p.reorder_point ELSE ? END
            )
           THEN 1 ELSE 0 END
    ), 0) AS low_stock_count,
    COALESCE(SUM(CASE WHEN p.on_hand <= 0 THEN 1 ELSE 0 END), 0)
      AS out_of_stock_count,
    (
      SELECT COUNT(DISTINCT bin_label)
        FROM products
       WHERE active = 1
         AND on_hand > 0
         AND bin_label IS NOT NULL
         AND length(trim(bin_label)) > 0
    ) AS bins_in_use,
    COALESCE(SUM(p.on_hand), 0) AS total_units,
    COALESCE(SUM(p.on_hand * p.cost_usd_cents), 0) AS stock_value_usd_cents,
    COALESCE(SUM(p.on_hand * p.sale_price_usd_cents), 0)
      AS retail_stock_value_usd_cents
  FROM products p
  WHERE p.active = 1`;

/** Global low-stock threshold setting; invalid/missing values fall back to 0. */
async function loadGlobalLowStockThreshold(db: DatabaseHandle): Promise<number> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'low_stock_threshold'")
    .bind()
    .first<{ value: string }>();
  const raw = row?.value?.trim() ?? '';
  if (!/^\d+$/.test(raw)) return 0;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export async function onRequestGet(context: InventoryContext): Promise<Response> {
  const db = dbFromEnv(context.env);

  let row: KpiRow | null;
  try {
    const globalThreshold = await loadGlobalLowStockThreshold(db);
    row = await db.prepare(KPI_SQL).bind(globalThreshold).first<KpiRow>();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to compute inventory KPIs');
  }

  const kpis: KpiDto = {
    totalSkus: Number(row?.total_skus ?? 0),
    lowStockCount: Number(row?.low_stock_count ?? 0),
    binsInUse: Number(row?.bins_in_use ?? 0),
    totalUnits: Number(row?.total_units ?? 0),
    stockValueUsdCents: Number(row?.stock_value_usd_cents ?? 0),
    outOfStockCount: Number(row?.out_of_stock_count ?? 0),
    activeProducts: Number(row?.active_products ?? 0),
    retailStockValueUsdCents: Number(row?.retail_stock_value_usd_cents ?? 0),
  };

  return json(kpis);
}

interface MovementRow {
  id: number;
  product_id: number;
  product_name_en: string | null;
  product_name_ar: string | null;
  sku: string;
  category_color: string | null;
  category_icon: string | null;
  raw_type: string;
  qty_delta: number;
  qty_after: number;
  unit_cost_usd_cents: number | null;
  reference_type: string | null;
  reference_id: number | null;
  note: string | null;
  reason: string | null;
  actor: string | null;
  created_at: string;
}

/**
 * Running per-product quantities are computed inside the subquery over ALL
 * movement rows (before the outer filters), so a filtered view still shows
 * the true stock level at each movement.
 */
const MOVEMENTS_SELECT = `
  SELECT * FROM (
    SELECT
      m.id,
      m.product_id,
      p.name_en AS product_name_en,
      p.name_ar AS product_name_ar,
      p.sku,
      c.color AS category_color,
      c.icon AS category_icon,
      m.type AS raw_type,
      m.qty_delta,
      SUM(m.qty_delta) OVER (
        PARTITION BY m.product_id
        ORDER BY m.created_at ASC, m.id ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS qty_after,
      COALESCE(
        CASE m.reference_type
          WHEN 'sale' THEN (
            SELECT si.unit_cost_usd_cents
              FROM sale_items si
             WHERE si.sale_id = m.reference_id AND si.product_id = m.product_id
             ORDER BY si.id DESC LIMIT 1
          )
          WHEN 'refund' THEN (
            SELECT ri.unit_cost_usd_cents
              FROM refund_items ri
             WHERE ri.refund_id = m.reference_id AND ri.product_id = m.product_id
             ORDER BY ri.id DESC LIMIT 1
          )
          WHEN 'purchase' THEN (
            SELECT CAST((pi.line_total_usd_cents + pi.base_qty - 1) / pi.base_qty AS INTEGER)
              FROM purchase_items pi
             WHERE pi.purchase_id = m.reference_id AND pi.product_id = m.product_id
             ORDER BY pi.id DESC LIMIT 1
          )
          WHEN 'purchase_edit' THEN (
            SELECT pi.unit_cost_usd_cents
              FROM purchase_items pi
             WHERE pi.purchase_id = m.reference_id AND pi.product_id = m.product_id
             ORDER BY pi.id DESC LIMIT 1
          )
          ELSE NULL
        END,
        p.cost_usd_cents,
        0
      ) AS unit_cost_usd_cents,
      m.reference_type,
      m.reference_id,
      m.note,
      m.reason,
      m.actor,
      m.created_at
    FROM inventory_movements m
    JOIN products p ON p.id = m.product_id
    LEFT JOIN categories c ON c.id = p.category_id
  ) mv`;

/** Escape a user string for use inside a `LIKE ... ESCAPE '\'` pattern. */
function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function kindCondition(kind: StockMovementKind): string {
  switch (kind) {
    case 'sale':
      return "mv.raw_type = 'sale'";
    case 'return':
      return "mv.raw_type = 'refund'";
    case 'purchase':
      return "mv.raw_type = 'purchase'";
    case 'damage':
      return "mv.raw_type = 'adjustment' AND TRIM(COALESCE(mv.reason, '')) IN ('damage', 'loss')";
    case 'opening':
      return "mv.raw_type = 'adjustment' AND TRIM(COALESCE(mv.reason, '')) = 'opening'";
    case 'other':
      return "mv.raw_type = 'adjustment' AND TRIM(COALESCE(mv.reason, '')) = 'return_to_supplier'";
    case 'adjustment':
    default:
      return "mv.raw_type = 'adjustment' AND TRIM(COALESCE(mv.reason, '')) NOT IN ('damage', 'opening', 'loss', 'return_to_supplier')";
  }
}

function toMovementDto(row: MovementRow): StockMovementDto {
  const qtyAfter = Number(row.qty_after ?? 0);
  const qtyChange = Number(row.qty_delta ?? 0);
  return {
    id: row.id,
    productId: row.product_id,
    productNameEn: row.product_name_en?.trim() ? row.product_name_en : null,
    productNameAr: row.product_name_ar?.trim() ? row.product_name_ar : null,
    sku: row.sku,
    categoryColor: row.category_color ?? null,
    categoryIcon: row.category_icon ?? null,
    kind: movementKind(row.raw_type, row.reason),
    rawType: row.raw_type,
    qtyChange,
    qtyBefore: qtyAfter - qtyChange,
    qtyAfter,
    unitCostUsdCents: Number(row.unit_cost_usd_cents ?? 0),
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    note: row.note?.trim() ? row.note : null,
    reason: row.reason?.trim() ? row.reason : null,
    actor: row.actor,
    createdAt: row.created_at,
  };
}

/**
 * `GET /api/inventory/movements?productId=&kind=&q=&limit=`
 */
export async function onRequestMovements(context: InventoryContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const conditions: string[] = [];
  const binds: unknown[] = [];

  const productIdRaw = url.searchParams.get('productId');
  if (productIdRaw !== null && productIdRaw.trim() !== '') {
    const productId = Number(productIdRaw);
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'productId must be a positive integer');
    }
    conditions.push('mv.product_id = ?');
    binds.push(productId);
  }

  const kindRaw = url.searchParams.get('kind')?.trim() ?? '';
  if (kindRaw !== '' && kindRaw !== 'all') {
    if (!(STOCK_MOVEMENT_KINDS as readonly string[]).includes(kindRaw)) {
      return fail('VALIDATION_ERROR', 400, 'Unknown movement kind', {
        kind: kindRaw,
        allowed: STOCK_MOVEMENT_KINDS,
      });
    }
    conditions.push(kindCondition(kindRaw as StockMovementKind));
  }

  const q = url.searchParams.get('q')?.trim() ?? '';
  if (q) {
    const like = `%${escapeLike(q)}%`;
    conditions.push(
      "(mv.product_name_en LIKE ? ESCAPE '\\' OR mv.product_name_ar LIKE ? ESCAPE '\\' OR mv.sku LIKE ? ESCAPE '\\')",
    );
    binds.push(like, like, like);
  }

  let limit = 300;
  const limitRaw = url.searchParams.get('limit');
  if (limitRaw !== null && limitRaw.trim() !== '') {
    const parsed = Number(limitRaw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return fail('VALIDATION_ERROR', 400, 'limit must be a positive integer');
    }
    limit = Math.min(parsed, 1000);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  try {
    const { results } = await db
      .prepare(`${MOVEMENTS_SELECT}${where} ORDER BY mv.created_at DESC, mv.id DESC LIMIT ?`)
      .bind(...binds, limit)
      .all<MovementRow>();
    return json(results.map(toMovementDto));
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to load inventory movements');
  }
}

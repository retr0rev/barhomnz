/// <reference types="@cloudflare/workers-types" />
/**
 * Inventory KPIs (Task 6 backend) — `GET /api/inventory/kpis`.
 *
 * All KPIs are computed over ACTIVE products only (archived products
 * are out of the catalog and must not move the header cards):
 *
 * - `totalSkus` — count of active products.
 * - `lowStockCount` — active products with `on_hand > 0 AND
 *   on_hand <= reorder_point` (spec §3 C14, exactly as stated in
 *   `KpiDto`): out-of-stock (`on_hand = 0`) products do NOT count as
 *   low stock; they are a separate status.
 * - `binsInUse` — `COUNT(DISTINCT bin_label)` over active products
 *   with a non-empty bin label AND `on_hand > 0` (builder call: bins
 *   currently holding stock, so a bin whose products are all depleted
 *   — or archived — is not "in use").
 * - `totalUnits` — `SUM(on_hand)`.
 * - `stockValueUsdCents` — `SUM(on_hand * cost_usd_cents)` at current
 *   cost (spec §5/§6: operational value, not weighted average).
 */
import type { KpiDto } from '../../shared/types';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface InventoryEnv {
  DB: D1Database;
}

export interface InventoryContext {
  request: Request;
  env: InventoryEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface KpiRow {
  total_skus: number;
  low_stock_count: number;
  bins_in_use: number;
  total_units: number;
  stock_value_usd_cents: number;
}

const KPI_SQL = `
  SELECT
    COUNT(*) AS total_skus,
    COALESCE(SUM(CASE WHEN on_hand > 0 AND on_hand <= reorder_point THEN 1 ELSE 0 END), 0)
      AS low_stock_count,
    (
      SELECT COUNT(DISTINCT bin_label)
        FROM products
       WHERE active = 1
         AND on_hand > 0
         AND bin_label IS NOT NULL
         AND length(trim(bin_label)) > 0
    ) AS bins_in_use,
    COALESCE(SUM(on_hand), 0) AS total_units,
    COALESCE(SUM(on_hand * cost_usd_cents), 0) AS stock_value_usd_cents
  FROM products
  WHERE active = 1`;

export async function onRequestGet(context: InventoryContext): Promise<Response> {
  const db = dbFromEnv(context.env);

  let row: KpiRow | null;
  try {
    row = await db.prepare(KPI_SQL).first<KpiRow>();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to compute inventory KPIs', { message });
  }

  const kpis: KpiDto = {
    totalSkus: Number(row?.total_skus ?? 0),
    lowStockCount: Number(row?.low_stock_count ?? 0),
    binsInUse: Number(row?.bins_in_use ?? 0),
    totalUnits: Number(row?.total_units ?? 0),
    stockValueUsdCents: Number(row?.stock_value_usd_cents ?? 0),
  };

  return json(kpis);
}

/**
 * Supplier price comparison (v3, Feature 8).
 *
 * `GET /api/supplier-prices?productId=` — for each active product with at
 * least one purchase line (or the requested product even when it has none),
 * returns the latest purchase line per supplier with its base-unit cost
 * (landed cost included, rounded up per base unit), plus the cheapest
 * ("best") and newest ("latest") supplier summaries.
 *
 * Latest ordering matches the rest of purchasing: purchases newest first
 * (`purchases.received_at DESC, purchases.id DESC`), then the last line on
 * that purchase (`purchase_items.id DESC`).
 */
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { baseCostCeil } from './_lib/units';

export interface SupplierPricesEnv {
  DB: DatabaseHandle;
}

export interface SupplierPricesContext {
  request: Request;
  env: SupplierPricesEnv;
  params?: Record<string, string>;
  data?: { actor?: unknown } & Record<string, unknown>;
}

interface ProductPriceRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  on_hand: number;
  base_unit: string;
}

interface PurchaseLinePriceRow {
  purchase_item_id: number;
  product_id: number;
  purchase_id: number;
  unit: string;
  qty: number;
  base_qty: number;
  unit_cost_usd_cents: number;
  line_total_usd_cents: number;
  landed_cost_usd_cents: number;
  supplier_id: number;
  received_at: string;
  supplier_name: string;
}

export interface SupplierPriceDto {
  supplierId: number;
  supplierName: string;
  purchaseId: number;
  receivedAt: string;
  unit: string;
  unitCostUsdCents: number;
  qty: number;
  baseQty: number;
  baseUnitCostUsdCents: number;
}

export interface ProductSupplierPricesDto {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  onHand: number;
  baseUnit: string;
  latestSupplierId: number | null;
  latestBaseUnitCostUsdCents: number | null;
  bestSupplierId: number | null;
  minBaseUnitCostUsdCents: number | null;
  maxBaseUnitCostUsdCents: number | null;
  suppliers: SupplierPriceDto[];
}

function cleanText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function baseUnitCost(row: PurchaseLinePriceRow): number {
  return baseCostCeil(
    row.line_total_usd_cents + (row.landed_cost_usd_cents ?? 0),
    row.base_qty,
  );
}

/** `GET /api/supplier-prices?productId=` */
export async function onRequestGet(context: SupplierPricesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const rawProductId = url.searchParams.get('productId');
  let requestedProductId: number | null = null;
  if (rawProductId !== null && rawProductId.trim() !== '') {
    const value = Number(rawProductId);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return fail('VALIDATION_ERROR', 400, 'productId must be a positive integer');
    }
    requestedProductId = value;
  }

  let productRows: ProductPriceRow[];
  if (requestedProductId !== null) {
    const row = await db
      .prepare(
        `SELECT id, sku, name_en, name_ar, on_hand, base_unit
           FROM products WHERE id = ?`,
      )
      .bind(requestedProductId)
      .first<ProductPriceRow>();
    if (!row) {
      return fail('PRODUCT_NOT_FOUND', 404, 'Product not found', {
        productId: requestedProductId,
      });
    }
    productRows = [row];
  } else {
    const { results } = await db
      .prepare(
        `SELECT p.id, p.sku, p.name_en, p.name_ar, p.on_hand, p.base_unit
           FROM products p
          WHERE p.active = 1
            AND EXISTS (
              SELECT 1 FROM purchase_items pi WHERE pi.product_id = p.id
            )`,
      )
      .bind()
      .all<ProductPriceRow>();
    productRows = results;
  }

  const productIds = productRows.map((row) => row.id);
  const lineRows: PurchaseLinePriceRow[] = [];
  if (productIds.length > 0) {
    if (requestedProductId !== null) {
      const { results } = await db
        .prepare(
          `SELECT pi.id AS purchase_item_id, pi.product_id, pi.purchase_id,
                  pi.unit, pi.qty, pi.base_qty, pi.unit_cost_usd_cents,
                  pi.line_total_usd_cents, pi.landed_cost_usd_cents,
                  p.supplier_id, p.received_at, s.name AS supplier_name
             FROM purchase_items pi
             JOIN purchases p ON p.id = pi.purchase_id
             JOIN suppliers s ON s.id = p.supplier_id
            WHERE pi.product_id = ?
            ORDER BY p.received_at DESC, p.id DESC, pi.id DESC`,
        )
        .bind(requestedProductId)
        .all<PurchaseLinePriceRow>();
      lineRows.push(...results);
    } else {
      const { results } = await db
        .prepare(
          `SELECT pi.id AS purchase_item_id, pi.product_id, pi.purchase_id,
                  pi.unit, pi.qty, pi.base_qty, pi.unit_cost_usd_cents,
                  pi.line_total_usd_cents, pi.landed_cost_usd_cents,
                  p.supplier_id, p.received_at, s.name AS supplier_name
             FROM purchase_items pi
             JOIN purchases p ON p.id = pi.purchase_id
             JOIN suppliers s ON s.id = p.supplier_id
            ORDER BY p.received_at DESC, p.id DESC, pi.id DESC`,
        )
        .bind()
        .all<PurchaseLinePriceRow>();
      lineRows.push(...results);
    }
  }

  // Rows arrive newest-first globally, so the first row per product is the
  // latest purchase line and the first row per (product, supplier) is that
  // supplier's latest line.
  const latestRowByProduct = new Map<number, PurchaseLinePriceRow>();
  const supplierRowsByProduct = new Map<number, SupplierPriceDto[]>();
  const seenProductSupplier = new Set<string>();
  for (const row of lineRows) {
    if (!latestRowByProduct.has(row.product_id)) {
      latestRowByProduct.set(row.product_id, row);
    }
    const key = `${row.product_id}:${row.supplier_id}`;
    if (seenProductSupplier.has(key)) continue;
    seenProductSupplier.add(key);
    const entry: SupplierPriceDto = {
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      purchaseId: row.purchase_id,
      receivedAt: row.received_at,
      unit: row.unit,
      unitCostUsdCents: row.unit_cost_usd_cents,
      qty: row.qty,
      baseQty: row.base_qty,
      baseUnitCostUsdCents: baseUnitCost(row),
    };
    const list = supplierRowsByProduct.get(row.product_id);
    if (list) list.push(entry);
    else supplierRowsByProduct.set(row.product_id, [entry]);
  }

  const result: ProductSupplierPricesDto[] = productRows.map((product) => {
    const suppliers = (supplierRowsByProduct.get(product.id) ?? []).sort((a, b) => {
      if (a.baseUnitCostUsdCents !== b.baseUnitCostUsdCents) {
        return a.baseUnitCostUsdCents - b.baseUnitCostUsdCents;
      }
      return a.supplierId - b.supplierId;
    });
    const latestRow = latestRowByProduct.get(product.id) ?? null;
    const best = suppliers[0] ?? null;
    const worst = suppliers[suppliers.length - 1] ?? null;
    return {
      productId: product.id,
      sku: product.sku,
      nameEn: cleanText(product.name_en),
      nameAr: cleanText(product.name_ar),
      onHand: product.on_hand,
      baseUnit: product.base_unit,
      latestSupplierId: latestRow ? latestRow.supplier_id : null,
      latestBaseUnitCostUsdCents: latestRow ? baseUnitCost(latestRow) : null,
      bestSupplierId: best ? best.supplierId : null,
      minBaseUnitCostUsdCents: best ? best.baseUnitCostUsdCents : null,
      maxBaseUnitCostUsdCents: worst ? worst.baseUnitCostUsdCents : null,
      suppliers,
    };
  });

  result.sort((a, b) => {
    const nameA = (a.nameEn ?? a.nameAr ?? a.sku).toLowerCase();
    const nameB = (b.nameEn ?? b.nameAr ?? b.sku).toLowerCase();
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    return a.productId - b.productId;
  });

  return json(result);
}

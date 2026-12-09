/// <reference types="@cloudflare/workers-types" />
/**
 * Purchases (receiving) API — Task 8 backend, spec §8.3.
 *
 * - `POST /api/purchases` — product-first receiving. Validated by the
 *   shared `purchaseCreate` schema; the server sets `received_at` and
 *   computes every line/ticket total from the request (`totalCostUsdCents
 *   = Σ qty × unitCostUsdCents`).
 *
 *   Order of operations:
 *   1. Idempotency: an existing `client_request_id` returns the original
 *      purchase DTO with 200 and changes nothing.
 *   2. Validation: supplier must exist (`404 SUPPLIER_NOT_FOUND`) and
 *      every product must exist (`422 PRODUCT_NOT_FOUND`, details
 *      `{ productId }`) — both BEFORE any write.
 *   3. ONE `db.batch()` (transaction): purchases row, purchase_items
 *      rows, per-line `products.on_hand += qty` with
 *      `cost_usd_cents := unitCostUsdCents` (latest cost wins — no
 *      weighted average in v1, spec §8.3), and one
 *      `inventory_movements` row per line (`type='purchase'`,
 *      `qty_delta=+qty`, `reference_type='purchase'`,
 *      `reference_id=<purchase id>`, actor = authenticated email).
 *   4. The `purchases.client_request_id` UNIQUE constraint is the race
 *      backstop: a concurrent duplicate insert is caught and the
 *      original row is returned with 200, so stock moves exactly once.
 *
 * - `GET /api/purchases?supplierId=&from=&to=` — newest-first list with
 *   line rows and the supplier name joined. `from`/`to` are
 *   `YYYY-MM-DD` filters on `date(received_at)`, inclusive.
 *
 * DTO (camelCase):
 * `{ id, supplierId, supplierName, invoiceRef, note, receivedAt,
 *    totalCostUsdCents, actor, clientRequestId, createdAt,
 *    lines: [{ productId, sku, nameEn, nameAr, qty,
 *              unitCostUsdCents, lineTotalUsdCents }] }`
 */
import { parseBody, purchaseCreate } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface PurchasesEnv {
  DB: D1Database;
}

export interface PurchasesContext {
  request: Request;
  env: PurchasesEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface PurchaseRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  invoice_ref: string | null;
  received_at: string;
  total_cost_usd_cents: number;
  note: string | null;
  actor: string | null;
  client_request_id: string;
  created_at: string;
}

interface PurchaseItemRow {
  purchase_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  qty: number;
  unit_cost_usd_cents: number;
  line_total_usd_cents: number;
}

export interface PurchaseLineDto {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitCostUsdCents: number;
  lineTotalUsdCents: number;
}

export interface PurchaseDto {
  id: number;
  supplierId: number;
  supplierName: string;
  invoiceRef: string | null;
  note: string | null;
  receivedAt: string;
  totalCostUsdCents: number;
  actor: string | null;
  clientRequestId: string;
  createdAt: string;
  lines: PurchaseLineDto[];
}

const PURCHASE_SELECT = `
  SELECT p.id, p.supplier_id, s.name AS supplier_name, p.invoice_ref,
         p.received_at, p.total_cost_usd_cents, p.note, p.actor,
         p.client_request_id, p.created_at
    FROM purchases p
    JOIN suppliers s ON s.id = p.supplier_id`;

const PURCHASE_ITEM_SELECT = `
  SELECT pi.purchase_id, pi.product_id, pr.sku, pr.name_en, pr.name_ar,
         pi.qty, pi.unit_cost_usd_cents, pi.line_total_usd_cents
    FROM purchase_items pi
    JOIN products pr ON pr.id = pi.product_id`;

function toLineDto(row: PurchaseItemRow): PurchaseLineDto {
  return {
    productId: row.product_id,
    sku: row.sku,
    nameEn: row.name_en?.trim() ? row.name_en : null,
    nameAr: row.name_ar?.trim() ? row.name_ar : null,
    qty: row.qty,
    unitCostUsdCents: row.unit_cost_usd_cents,
    lineTotalUsdCents: row.line_total_usd_cents,
  };
}

function toDto(row: PurchaseRow, items: PurchaseItemRow[]): PurchaseDto {
  return {
    id: row.id,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    invoiceRef: row.invoice_ref?.trim() ? row.invoice_ref : null,
    note: row.note?.trim() ? row.note : null,
    receivedAt: row.received_at,
    totalCostUsdCents: row.total_cost_usd_cents,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    createdAt: row.created_at,
    lines: items.map(toLineDto),
  };
}

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * Load the line rows for a set of purchase ids, chunked under D1's
 * 100-bind limit (≤90 ids per query, mirroring reports.ts). Each
 * purchase lands in exactly one chunk, so its lines keep `pi.id ASC`
 * order and the caller's purchase order is preserved by the outer
 * result ordering.
 */
async function loadItems(
  db: D1Database,
  purchaseIds: number[],
): Promise<Map<number, PurchaseItemRow[]>> {
  const byPurchase = new Map<number, PurchaseItemRow[]>();
  for (let index = 0; index < purchaseIds.length; index += 90) {
    const chunk = purchaseIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`${PURCHASE_ITEM_SELECT} WHERE pi.purchase_id IN (${placeholders}) ORDER BY pi.id ASC`)
      .bind(...chunk)
      .all<PurchaseItemRow>();

    for (const row of results) {
      const lines = byPurchase.get(row.purchase_id);
      if (lines) {
        lines.push(row);
      } else {
        byPurchase.set(row.purchase_id, [row]);
      }
    }
  }
  return byPurchase;
}

/** Fetch one purchase (with lines) by idempotency key, or null. */
async function fetchByClientRequestId(
  db: D1Database,
  clientRequestId: string,
): Promise<PurchaseDto | null> {
  const row = await db
    .prepare(`${PURCHASE_SELECT} WHERE p.client_request_id = ?`)
    .bind(clientRequestId)
    .first<PurchaseRow>();
  if (!row) return null;
  const items = await loadItems(db, [row.id]);
  return toDto(row, items.get(row.id) ?? []);
}

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Parse an optional `YYYY-MM-DD` query param; `undefined` means absent. */
function parseDateParam(
  raw: string | null,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null };
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !isCalendarDate(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

export async function onRequestGet(context: PurchasesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const conditions: string[] = [];
  const binds: unknown[] = [];

  const supplierIdRaw = url.searchParams.get('supplierId');
  if (supplierIdRaw !== null && supplierIdRaw.trim() !== '') {
    const supplierId = Number(supplierIdRaw);
    if (!Number.isSafeInteger(supplierId) || supplierId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'supplierId must be a positive integer');
    }
    conditions.push('p.supplier_id = ?');
    binds.push(supplierId);
  }

  const from = parseDateParam(url.searchParams.get('from'));
  if (!from.ok) {
    return fail('VALIDATION_ERROR', 400, 'from must be a YYYY-MM-DD date');
  }
  if (from.value !== null) {
    conditions.push('date(p.received_at) >= ?');
    binds.push(from.value);
  }

  const to = parseDateParam(url.searchParams.get('to'));
  if (!to.ok) {
    return fail('VALIDATION_ERROR', 400, 'to must be a YYYY-MM-DD date');
  }
  if (to.value !== null) {
    conditions.push('date(p.received_at) <= ?');
    binds.push(to.value);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${PURCHASE_SELECT}${where} ORDER BY p.received_at DESC, p.id DESC`)
    .bind(...binds)
    .all<PurchaseRow>();

  const itemsByPurchase = await loadItems(
    db,
    results.map((row) => row.id),
  );

  return json(results.map((row) => toDto(row, itemsByPurchase.get(row.id) ?? [])));
}

export async function onRequestPost(context: PurchasesContext): Promise<Response> {
  const parsed = await parseBody(purchaseCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);

  // 1. Idempotency first: a replayed request returns the original DTO
  //    and never touches stock again.
  const replay = await fetchByClientRequestId(db, data.clientRequestId);
  if (replay) {
    return json(replay, 200);
  }

  // 2. Validate supplier + products before any write.
  const supplier = await db
    .prepare('SELECT id FROM suppliers WHERE id = ?')
    .bind(data.supplierId)
    .first<{ id: number }>();
  if (!supplier) {
    return fail('SUPPLIER_NOT_FOUND', 404, 'Supplier not found', {
      supplierId: data.supplierId,
    });
  }

  const productIds = [...new Set(data.lines.map((line) => line.productId))];
  const placeholders = productIds.map(() => '?').join(', ');
  const { results: productRows } = await db
    .prepare(`SELECT id FROM products WHERE id IN (${placeholders})`)
    .bind(...productIds)
    .all<{ id: number }>();
  const existingIds = new Set(productRows.map((row) => row.id));
  const missingProductId = productIds.find((id) => !existingIds.has(id));
  if (missingProductId !== undefined) {
    return fail('PRODUCT_NOT_FOUND', 422, 'One or more products were not found', {
      productId: missingProductId,
    });
  }

  // Server-authoritative integer totals (never trust a client total).
  const lineTotals: number[] = [];
  let totalCostUsdCents = 0;
  for (const line of data.lines) {
    const lineTotal = line.qty * line.unitCostUsdCents;
    if (!Number.isSafeInteger(lineTotal)) {
      return fail('VALIDATION_ERROR', 422, 'Line total is too large');
    }
    lineTotals.push(lineTotal);
    totalCostUsdCents += lineTotal;
  }
  if (!Number.isSafeInteger(totalCostUsdCents)) {
    return fail('VALIDATION_ERROR', 422, 'Purchase total is too large');
  }

  const receivedAt = new Date().toISOString();
  const invoiceRef = normalizeText(data.invoiceRef);
  const note = normalizeText(data.note);
  const actorEmail = context.data.actor?.email ?? null;
  const requestId = data.clientRequestId;

  // 3. One transaction: history + stock + ledger.
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO purchases
           (supplier_id, invoice_ref, received_at, total_cost_usd_cents,
            note, actor, client_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        data.supplierId,
        invoiceRef,
        receivedAt,
        totalCostUsdCents,
        note,
        actorEmail,
        requestId,
      ),
  ];

  data.lines.forEach((line, index) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO purchase_items
             (purchase_id, product_id, qty, unit_cost_usd_cents, line_total_usd_cents)
           VALUES ((SELECT id FROM purchases WHERE client_request_id = ?), ?, ?, ?, ?)`,
        )
        .bind(requestId, line.productId, line.qty, line.unitCostUsdCents, lineTotals[index]),
    );
  });

  // Latest received cost wins (spec §8.3); quantities add to the cache.
  for (const line of data.lines) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?, cost_usd_cents = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(line.qty, line.unitCostUsdCents, line.productId),
    );
  }

  for (const line of data.lines) {
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'purchase', 'purchase',
                   (SELECT id FROM purchases WHERE client_request_id = ?), ?)`,
        )
        .bind(line.productId, line.qty, requestId, actorEmail),
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Race backstop: a concurrent request with the same key won the
    // unique constraint — return its original row, not an error.
    if (/unique/i.test(message)) {
      const original = await fetchByClientRequestId(db, requestId);
      if (original) {
        return json(original, 200);
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to post purchase');
  }

  const created = await fetchByClientRequestId(db, requestId);
  if (!created) {
    return fail('INTERNAL_ERROR', 500, 'Failed to post purchase');
  }
  return json(created, 201);
}

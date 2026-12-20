/**
 * Purchase returns / debit notes (v3, Feature 8).
 *
 * - `GET /api/purchase-returns?purchaseId=&supplierId=` — list returns
 *   newest first with their snapshot line items and supplier name.
 * - `POST /api/purchase-returns` — return received quantities to a
 *   supplier. Idempotent by `clientRequestId` (replay returns the original
 *   return with 200). Validation happens before any write: purchase exists,
 *   lines are unique and belong to the purchase, returned quantities never
 *   exceed the purchased quantity minus prior returns, and on-hand stock
 *   covers the accumulated base quantity per product.
 *
 * One transaction inserts the return row (pending `return_no`), its items,
 * decrements `products.on_hand`, records `inventory_movements`
 * (`adjustment` / `return_to_supplier`, `reference_type='purchase_return'`),
 * and finalizes `return_no = 'PR-YYYYMMDD-<id>'`. Product cost is unchanged.
 */
import { parseBody } from '../../shared/validation';
import { purchaseReturnCreate } from '../../shared/v3-purchasing';
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { periodLockGuard } from './_lib/accountingExtras';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { postSource } from '../accounting/posting';

export interface PurchaseReturnsEnv {
  DB: DatabaseHandle;
}

export interface PurchaseReturnsContext {
  request: Request;
  env: PurchaseReturnsEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface ReturnRow {
  id: number;
  return_no: string;
  purchase_id: number;
  supplier_id: number;
  supplier_name: string;
  business_date: string;
  reason: string | null;
  note: string | null;
  total_usd_cents: number;
  actor: string | null;
  client_request_id: string;
  created_at: string;
}

interface ReturnItemRow {
  id: number;
  return_id: number;
  purchase_item_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  unit_factor: number;
  qty: number;
  base_qty: number;
  unit_cost_usd_cents: number;
  line_total_usd_cents: number;
  reason: string | null;
}

interface PurchaseItemForReturnRow {
  id: number;
  product_id: number;
  unit: string;
  unit_factor: number;
  qty: number;
  unit_cost_usd_cents: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
}

export interface PurchaseReturnItemDto {
  id: number;
  purchaseItemId: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  unit: string;
  unitFactor: number;
  qty: number;
  baseQty: number;
  unitCostUsdCents: number;
  lineTotalUsdCents: number;
  reason: string | null;
}

export interface PurchaseReturnDto {
  id: number;
  returnNo: string;
  purchaseId: number;
  supplierId: number;
  supplierName: string;
  businessDate: string;
  reason: string | null;
  note: string | null;
  totalUsdCents: number;
  actor: string | null;
  clientRequestId: string;
  createdAt: string;
  items: PurchaseReturnItemDto[];
}

const RETURN_SELECT = `
  SELECT r.id, r.return_no, r.purchase_id, r.supplier_id,
         s.name AS supplier_name, r.business_date, r.reason, r.note,
         r.total_usd_cents, r.actor, r.client_request_id, r.created_at
    FROM purchase_returns r
    JOIN suppliers s ON s.id = r.supplier_id`;

const RETURN_ITEM_SELECT = `
  SELECT id, return_id, purchase_item_id, product_id, sku, name_en, name_ar,
         unit, unit_factor, qty, base_qty, unit_cost_usd_cents,
         line_total_usd_cents, reason
    FROM purchase_return_items`;

function cleanText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function toItemDto(row: ReturnItemRow): PurchaseReturnItemDto {
  return {
    id: row.id,
    purchaseItemId: row.purchase_item_id,
    productId: row.product_id,
    sku: row.sku,
    nameEn: row.name_en?.trim() ? row.name_en : null,
    nameAr: row.name_ar?.trim() ? row.name_ar : null,
    unit: row.unit,
    unitFactor: row.unit_factor,
    qty: row.qty,
    baseQty: row.base_qty,
    unitCostUsdCents: row.unit_cost_usd_cents,
    lineTotalUsdCents: row.line_total_usd_cents,
    reason: cleanText(row.reason),
  };
}

function toDto(row: ReturnRow, items: ReturnItemRow[]): PurchaseReturnDto {
  return {
    id: row.id,
    returnNo: row.return_no,
    purchaseId: row.purchase_id,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    businessDate: row.business_date,
    reason: cleanText(row.reason),
    note: cleanText(row.note),
    totalUsdCents: row.total_usd_cents,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    createdAt: row.created_at,
    items: items.map(toItemDto),
  };
}

async function loadItems(
  db: DatabaseHandle,
  returnIds: number[],
): Promise<Map<number, ReturnItemRow[]>> {
  const byReturn = new Map<number, ReturnItemRow[]>();
  for (let index = 0; index < returnIds.length; index += 90) {
    const chunk = returnIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`${RETURN_ITEM_SELECT} WHERE return_id IN (${placeholders}) ORDER BY id ASC`)
      .bind(...chunk)
      .all<ReturnItemRow>();
    for (const row of results) {
      const items = byReturn.get(row.return_id);
      if (items) items.push(row);
      else byReturn.set(row.return_id, [row]);
    }
  }
  return byReturn;
}

async function fetchReturnByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<PurchaseReturnDto | null> {
  const row = await db
    .prepare(`${RETURN_SELECT} WHERE r.client_request_id = ?`)
    .bind(clientRequestId)
    .first<ReturnRow>();
  if (!row) return null;
  const items = await loadItems(db, [row.id]);
  return toDto(row, items.get(row.id) ?? []);
}

async function fetchReturnById(
  db: DatabaseHandle,
  id: number,
): Promise<PurchaseReturnDto | null> {
  const row = await db
    .prepare(`${RETURN_SELECT} WHERE r.id = ?`)
    .bind(id)
    .first<ReturnRow>();
  if (!row) return null;
  const items = await loadItems(db, [row.id]);
  return toDto(row, items.get(row.id) ?? []);
}

/** `GET /api/purchase-returns?purchaseId=&supplierId=` */
export async function onRequestGet(context: PurchaseReturnsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const conditions: string[] = [];
  const binds: unknown[] = [];

  for (const [key, column] of [
    ['purchaseId', 'r.purchase_id'],
    ['supplierId', 'r.supplier_id'],
  ] as const) {
    const raw = url.searchParams.get(key);
    if (raw === null || raw.trim() === '') continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return fail('VALIDATION_ERROR', 400, `${key} must be a positive integer`);
    }
    conditions.push(`${column} = ?`);
    binds.push(value);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${RETURN_SELECT}${where} ORDER BY r.created_at DESC, r.id DESC`)
    .bind(...binds)
    .all<ReturnRow>();
  const itemsByReturn = await loadItems(
    db,
    results.map((row) => row.id),
  );
  return json(results.map((row) => toDto(row, itemsByReturn.get(row.id) ?? [])));
}

/** `POST /api/purchase-returns` — create a purchase return (debit note). */
export async function onRequestPost(context: PurchaseReturnsContext): Promise<Response> {
  const parsed = await parseBody(purchaseReturnCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);

  // Idempotent replay: return the original return and never touch stock again.
  const replay = await fetchReturnByClientRequestId(db, data.clientRequestId);
  if (replay) return json(replay, 200);

  const purchase = await db
    .prepare('SELECT id, supplier_id FROM purchases WHERE id = ?')
    .bind(data.purchaseId)
    .first<{ id: number; supplier_id: number }>();
  if (!purchase) {
    return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found', {
      purchaseId: data.purchaseId,
    });
  }

  // Lines must reference unique purchase items belonging to this purchase.
  const seen = new Set<number>();
  for (const line of data.lines) {
    if (seen.has(line.purchaseItemId)) {
      return fail('INVALID_RETURN_LINES', 422, 'Duplicate purchase item in return lines', {
        purchaseItemId: line.purchaseItemId,
      });
    }
    seen.add(line.purchaseItemId);
  }

  const itemIds = [...seen];
  const placeholders = itemIds.map(() => '?').join(', ');
  const { results: purchaseItems } = await db
    .prepare(
      `SELECT pi.id, pi.product_id, pi.unit, pi.unit_factor, pi.qty,
              pi.unit_cost_usd_cents, pr.sku, pr.name_en, pr.name_ar
         FROM purchase_items pi
         JOIN products pr ON pr.id = pi.product_id
        WHERE pi.purchase_id = ? AND pi.id IN (${placeholders})`,
    )
    .bind(data.purchaseId, ...itemIds)
    .all<PurchaseItemForReturnRow>();
  const itemById = new Map(purchaseItems.map((row) => [row.id, row]));
  for (const line of data.lines) {
    if (!itemById.has(line.purchaseItemId)) {
      return fail('INVALID_RETURN_LINES', 422, 'Return line does not belong to this purchase', {
        purchaseItemId: line.purchaseItemId,
      });
    }
  }

  // Prior returned entered-unit quantity per purchase item.
  const priorByItem = new Map<number, number>();
  for (let index = 0; index < itemIds.length; index += 90) {
    const chunk = itemIds.slice(index, index + 90);
    const chunkPlaceholders = chunk.map(() => '?').join(', ');
    const { results: priorRows } = await db
      .prepare(
        `SELECT purchase_item_id, COALESCE(SUM(qty), 0) AS returned
           FROM purchase_return_items
          WHERE purchase_item_id IN (${chunkPlaceholders})
          GROUP BY purchase_item_id`,
      )
      .bind(...chunk)
      .all<{ purchase_item_id: number; returned: number }>();
    for (const row of priorRows) priorByItem.set(row.purchase_item_id, row.returned);
  }
  for (const line of data.lines) {
    const item = itemById.get(line.purchaseItemId) as PurchaseItemForReturnRow;
    const remainingQty = item.qty - (priorByItem.get(item.id) ?? 0);
    if (line.qty > remainingQty) {
      return fail('RETURN_QTY_EXCEEDS', 422, 'Return quantity exceeds the remaining quantity', {
        purchaseItemId: item.id,
        remainingQty,
      });
    }
  }

  const actorEmail = context.data?.actor?.email ?? null;
  const businessDate = businessDateInTz(new Date(), await storeTimezone(db));
  const locked = await periodLockGuard(db, businessDate);
  if (locked) return locked;

  // Build resolved lines and accumulate base quantities per product.
  interface ResolvedReturnLine {
    item: PurchaseItemForReturnRow;
    qty: number;
    baseQty: number;
    lineTotalUsdCents: number;
    reason: string | null;
  }
  const resolvedLines: ResolvedReturnLine[] = [];
  const baseQtyByProduct = new Map<number, number>();
  let totalUsdCents = 0;
  for (const line of data.lines) {
    const item = itemById.get(line.purchaseItemId) as PurchaseItemForReturnRow;
    const baseQty = line.qty * item.unit_factor;
    const lineTotalUsdCents = line.qty * item.unit_cost_usd_cents;
    if (!Number.isSafeInteger(baseQty) || !Number.isSafeInteger(lineTotalUsdCents)) {
      return fail('VALIDATION_ERROR', 422, 'Return quantity or total is too large', {
        purchaseItemId: item.id,
      });
    }
    totalUsdCents += lineTotalUsdCents;
    if (!Number.isSafeInteger(totalUsdCents)) {
      return fail('VALIDATION_ERROR', 422, 'Return total is too large');
    }
    resolvedLines.push({
      item,
      qty: line.qty,
      baseQty,
      lineTotalUsdCents,
      reason: cleanText(line.reason),
    });
    baseQtyByProduct.set(
      item.product_id,
      (baseQtyByProduct.get(item.product_id) ?? 0) + baseQty,
    );
  }

  // Ensure every product exists and on-hand stock covers the return.
  const productIds = [...baseQtyByProduct.keys()];
  const productPlaceholders = productIds.map(() => '?').join(', ');
  const { results: productRows } = await db
    .prepare(`SELECT id, on_hand FROM products WHERE id IN (${productPlaceholders})`)
    .bind(...productIds)
    .all<{ id: number; on_hand: number }>();
  const onHandById = new Map(productRows.map((row) => [row.id, row.on_hand]));
  for (const productId of productIds) {
    if (!onHandById.has(productId)) {
      return fail('PRODUCT_NOT_FOUND', 422, 'One or more products were not found', {
        productId,
      });
    }
    const onHand = onHandById.get(productId) ?? 0;
    const requestedBaseQty = baseQtyByProduct.get(productId) ?? 0;
    if (onHand < requestedBaseQty) {
      return fail('INSUFFICIENT_STOCK', 422, 'Not enough stock to return to the supplier', {
        productId,
        onHand,
        requestedBaseQty,
      });
    }
  }

  const reason = cleanText(data.reason);
  const note = cleanText(data.note);
  const requestId = data.clientRequestId;
  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO purchase_returns
           (return_no, purchase_id, supplier_id, business_date, reason, note,
            total_usd_cents, actor, client_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `PR-PENDING-${requestId}`,
        purchase.id,
        purchase.supplier_id,
        businessDate,
        reason,
        note,
        totalUsdCents,
        actorEmail,
        requestId,
      ),
  ];

  for (const line of resolvedLines) {
    statements.push(
      db
        .prepare(
          `INSERT INTO purchase_return_items
             (return_id, purchase_item_id, product_id, sku, name_en, name_ar,
              unit, unit_factor, qty, base_qty, unit_cost_usd_cents,
              line_total_usd_cents, reason)
           VALUES ((SELECT id FROM purchase_returns WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          requestId,
          line.item.id,
          line.item.product_id,
          line.item.sku,
          cleanText(line.item.name_en),
          cleanText(line.item.name_ar),
          line.item.unit,
          line.item.unit_factor,
          line.qty,
          line.baseQty,
          line.item.unit_cost_usd_cents,
          line.lineTotalUsdCents,
          line.reason,
        ),
    );
  }

  for (const [productId, baseQty] of baseQtyByProduct) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand - ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(baseQty, productId),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reason, note, reference_type,
              reference_id, actor)
           VALUES (?, ?, 'adjustment', 'return_to_supplier',
                   'مرتجع مشتريات ' || (
                     SELECT 'PR-' || replace(business_date, '-', '') || '-' || id
                       FROM purchase_returns WHERE client_request_id = ?
                   ),
                   'purchase_return',
                   (SELECT id FROM purchase_returns WHERE client_request_id = ?),
                   ?)`,
        )
        .bind(productId, -baseQty, requestId, requestId, actorEmail),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE purchase_returns
            SET return_no = 'PR-' || replace(business_date, '-', '') || '-' || id
          WHERE client_request_id = ?`,
      )
      .bind(requestId),
  );

  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const original = await fetchReturnByClientRequestId(db, requestId);
      if (original) return json(original, 200);
    }
    if (/on_hand/i.test(message) || /CHECK constraint/i.test(message)) {
      return fail('INSUFFICIENT_STOCK', 422, 'Not enough stock to return to the supplier');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create purchase return');
  }

  const stored = await db
    .prepare('SELECT id FROM purchase_returns WHERE client_request_id = ?')
    .bind(requestId)
    .first<{ id: number }>();
  if (!stored) return fail('INTERNAL_ERROR', 500, 'Failed to create purchase return');
  const created = await fetchReturnById(db, stored.id);
  if (!created) return fail('INTERNAL_ERROR', 500, 'Failed to create purchase return');

  // Accounting hook: post the purchase return journal entry; never fail the return.
  try {
    await postSource(db, 'purchase_return', created.id);
  } catch (err) {
    console.error('accounting post failed (purchase_return)', created.id, err);
  }

  await writeAudit(db, context.data?.actor, {
    action: 'purchase.return',
    entityType: 'purchase_return',
    entityId: created.id,
    summary: `مرتجع مشتريات ${created.returnNo}`,
    metadata: {
      returnNo: created.returnNo,
      purchaseId: created.purchaseId,
      supplierId: created.supplierId,
      supplierName: created.supplierName,
      totalUsdCents: created.totalUsdCents,
      lines: created.items.map((item) => ({
        purchaseItemId: item.purchaseItemId,
        productId: item.productId,
        qty: item.qty,
        baseQty: item.baseQty,
        lineTotalUsdCents: item.lineTotalUsdCents,
      })),
    },
  });

  return json(created, 201);
}

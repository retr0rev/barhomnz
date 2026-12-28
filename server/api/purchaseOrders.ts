/**
 * Purchase orders API (v2) — orders, receiving and cancellation.
 *
 * - `GET /api/purchase-orders?status=&query=` → list newest first.
 * - `GET /api/purchase-orders/:id` → detail with items + linked purchases.
 * - `POST /api/purchase-orders` → create (no stock/cost effect) → 201.
 * - `POST /api/purchase-orders/:id/receive` → receive lines; posts one
 *   standard purchase invoice with the same stock/cost/movement rules as
 *   `POST /api/purchases` (latest cost = ceil(line total / base qty)).
 * - `POST /api/purchase-orders/:id/cancel` → cancel an untouched order.
 *
 * Purchase orders snapshot supplier/product names and unit factors at
 * creation time. Receiving is idempotent through the derived purchase
 * `client_request_id` (`<clientRequestId>:po-<id>`): replaying the same
 * request returns the current detail without double-posting.
 */
import type {
  ProductUnit,
  PurchaseOrderDetailDto,
  PurchaseOrderDto,
  PurchaseOrderItemDto,
  PurchaseOrderStatus,
} from '../../shared/types';
import { parseBody } from '../../shared/validation';
import { purchaseOrderCreate, purchaseOrderReceive } from '../../shared/v2-catalog';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import {
  purchaseOrderReceiptKey,
  validateReceiveLines,
} from './_lib/purchaseOrders';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import {
  baseCostCeil,
  factorForUnit,
  loadProductFactors,
} from './_lib/units';

export interface PurchaseOrdersEnv {
  DB: DatabaseHandle;
}

export interface PurchaseOrdersContext {
  request: Request;
  env: PurchaseOrdersEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface PurchaseOrderRow {
  id: number;
  po_no: string;
  supplier_id: number;
  supplier_name: string | null;
  status: string;
  expected_at: string | null;
  notes: string | null;
  subtotal_usd_cents: number;
  total_usd_cents: number;
  created_at: string;
  received_at: string | null;
  item_count: number;
}

interface PurchaseOrderItemRow {
  id: number;
  purchase_order_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  unit_factor: number;
  qty: number;
  qty_received: number;
  unit_cost_usd_cents: number;
  total_usd_cents: number;
}

interface LinkedPurchaseRow {
  id: number;
  invoice_ref: string | null;
  total_cost_usd_cents: number;
  received_at: string;
}

interface ProductForOrderRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  base_unit: string;
}

const PO_STATUSES: readonly PurchaseOrderStatus[] = [
  'ordered',
  'partial',
  'received',
  'cancelled',
];

const PO_SELECT = `
  SELECT po.id, po.po_no, po.supplier_id,
         COALESCE(po.supplier_name, s.name) AS supplier_name,
         po.status, po.expected_at, po.notes, po.subtotal_usd_cents,
         po.total_usd_cents, po.created_at, po.received_at,
         (SELECT COUNT(*) FROM purchase_order_items poi
           WHERE poi.purchase_order_id = po.id) AS item_count
    FROM purchase_orders po
    LEFT JOIN suppliers s ON s.id = po.supplier_id`;

const PO_ITEM_SELECT = `
  SELECT id, purchase_order_id, product_id, sku, name_en, name_ar,
         unit, unit_factor, qty, qty_received, unit_cost_usd_cents,
         total_usd_cents
    FROM purchase_order_items`;

function cleanText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function toOrderDto(row: PurchaseOrderRow): PurchaseOrderDto {
  return {
    id: row.id,
    poNo: row.po_no,
    supplierId: row.supplier_id,
    supplierName: cleanText(row.supplier_name),
    status: row.status as PurchaseOrderStatus,
    expectedAt: cleanText(row.expected_at),
    notes: cleanText(row.notes),
    subtotalUsdCents: row.subtotal_usd_cents,
    totalUsdCents: row.total_usd_cents,
    itemCount: Number(row.item_count ?? 0),
    createdAt: row.created_at,
    receivedAt: cleanText(row.received_at),
  };
}

function toItemDto(row: PurchaseOrderItemRow): PurchaseOrderItemDto {
  return {
    id: row.id,
    purchaseOrderId: row.purchase_order_id,
    productId: row.product_id,
    sku: row.sku,
    nameEn: cleanText(row.name_en),
    nameAr: cleanText(row.name_ar),
    unit: row.unit as ProductUnit,
    unitFactor: row.unit_factor,
    qty: row.qty,
    qtyReceived: row.qty_received,
    unitCostUsdCents: row.unit_cost_usd_cents,
    totalUsdCents: row.total_usd_cents,
  };
}

/** Resolve the PO id from route params (incl. `:rest`) or the path. */
function purchaseOrderId(context: PurchaseOrdersContext): number | null {
  const parseId = (candidate: string | undefined): number | null => {
    if (candidate === undefined) return null;
    const id = Number(candidate);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  };

  const fromParams = parseId(context.params?.id);
  if (fromParams !== null) return fromParams;

  const restFirst = context.params?.rest?.split('/').filter(Boolean)[0];
  const fromRest = parseId(restFirst);
  if (fromRest !== null) return fromRest;

  const segments = new URL(context.request.url).pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  const baseIndex = segments.lastIndexOf('purchase-orders');
  if (baseIndex >= 0) {
    return parseId(segments[baseIndex + 1]);
  }
  return null;
}

async function loadOrderItems(
  db: DatabaseHandle,
  purchaseOrderIdValue: number,
): Promise<PurchaseOrderItemRow[]> {
  const { results } = await db
    .prepare(`${PO_ITEM_SELECT} WHERE purchase_order_id = ? ORDER BY id ASC`)
    .bind(purchaseOrderIdValue)
    .all<PurchaseOrderItemRow>();
  return results;
}

async function fetchDetail(
  db: DatabaseHandle,
  id: number,
): Promise<PurchaseOrderDetailDto | null> {
  const row = await db
    .prepare(`${PO_SELECT} WHERE po.id = ?`)
    .bind(id)
    .first<PurchaseOrderRow>();
  if (!row) return null;

  const items = await loadOrderItems(db, id);
  const { results: purchaseRows } = await db
    .prepare(
      `SELECT id, invoice_ref, total_cost_usd_cents, received_at
         FROM purchases
        WHERE purchase_order_id = ?
        ORDER BY received_at ASC, id ASC`,
    )
    .bind(id)
    .all<LinkedPurchaseRow>();

  return {
    purchaseOrder: toOrderDto(row),
    items: items.map(toItemDto),
    purchases: purchaseRows.map((purchase) => ({
      id: purchase.id,
      invoiceRef: cleanText(purchase.invoice_ref),
      totalCostUsdCents: purchase.total_cost_usd_cents,
      receivedAt: purchase.received_at,
    })),
  };
}

async function loadProductsForOrder(
  db: DatabaseHandle,
  productIds: number[],
): Promise<Map<number, ProductForOrderRow>> {
  const byId = new Map<number, ProductForOrderRow>();
  for (let index = 0; index < productIds.length; index += 90) {
    const chunk = productIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT id, sku, name_en, name_ar, unit, base_unit
           FROM products
          WHERE id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<ProductForOrderRow>();
    for (const row of results) byId.set(row.id, row);
  }
  return byId;
}

export async function onRequestGet(context: PurchaseOrdersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const id = purchaseOrderId(context);

  if (id !== null) {
    try {
      const detail = await fetchDetail(db, id);
      if (!detail) {
        return fail('PO_NOT_FOUND', 404, 'Purchase order not found', { purchaseOrderId: id });
      }
      return json(detail);
    } catch (err) {
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to load purchase order');
    }
  }

  const url = new URL(context.request.url);
  const pathSegments = url.pathname.split('/').filter(Boolean);
  const baseIndex = pathSegments.lastIndexOf('purchase-orders');
  const hasDetailSegment =
    context.params?.id !== undefined ||
    (context.params?.rest?.trim() ?? '') !== '' ||
    (baseIndex >= 0 && pathSegments.length > baseIndex + 1);
  if (hasDetailSegment) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found');
  }

  const conditions: string[] = [];
  const binds: unknown[] = [];

  const statusRaw = url.searchParams.get('status')?.trim() ?? '';
  if (statusRaw !== '' && statusRaw !== 'all') {
    if (!(PO_STATUSES as readonly string[]).includes(statusRaw)) {
      return fail('VALIDATION_ERROR', 400, 'status must be one of ordered, partial, received, cancelled');
    }
    conditions.push('po.status = ?');
    binds.push(statusRaw);
  }

  const query = url.searchParams.get('query')?.trim() ?? '';
  if (query) {
    const like = `%${escapeLike(query)}%`;
    conditions.push(
      "(po.po_no LIKE ? ESCAPE '\\' OR COALESCE(po.supplier_name, '') LIKE ? ESCAPE '\\' OR COALESCE(po.notes, '') LIKE ? ESCAPE '\\')",
    );
    binds.push(like, like, like);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  try {
    const { results } = await db
      .prepare(`${PO_SELECT}${where} ORDER BY po.created_at DESC, po.id DESC`)
      .bind(...binds)
      .all<PurchaseOrderRow>();
    return json(results.map(toOrderDto));
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to load purchase orders');
  }
}

export async function onRequestPost(context: PurchaseOrdersContext): Promise<Response> {
  const parsed = await parseBody(purchaseOrderCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);

  // 1. Idempotency first: replaying a create key returns the original order.
  const replay = await db
    .prepare('SELECT id FROM purchase_orders WHERE client_request_id = ?')
    .bind(data.clientRequestId)
    .first<{ id: number }>();
  if (replay) {
    const detail = await fetchDetail(db, replay.id);
    if (detail) return json(detail, 200);
    return fail('INTERNAL_ERROR', 500, 'Failed to create purchase order');
  }

  // 2. Validate supplier, products and units before any write.
  const supplier = await db
    .prepare('SELECT id, name FROM suppliers WHERE id = ?')
    .bind(data.supplierId)
    .first<{ id: number; name: string }>();
  if (!supplier) {
    return fail('SUPPLIER_NOT_FOUND', 422, 'Supplier not found', {
      supplierId: data.supplierId,
    });
  }

  const productIds = [...new Set(data.items.map((item) => item.productId))];
  const productsById = await loadProductsForOrder(db, productIds);
  const missingProduct = productIds.find((productId) => !productsById.has(productId));
  if (missingProduct !== undefined) {
    return fail('PRODUCT_NOT_FOUND', 422, 'One or more products were not found', {
      productId: missingProduct,
    });
  }

  const { byProduct } = await loadProductFactors(db, productIds);
  const resolvedLines: Array<{
    productId: number;
    sku: string;
    nameEn: string | null;
    nameAr: string | null;
    unit: ProductUnit;
    unitFactor: number;
    qty: number;
    unitCostUsdCents: number;
    totalUsdCents: number;
  }> = [];
  let totalUsdCents = 0;

  for (const item of data.items) {
    const product = productsById.get(item.productId) as ProductForOrderRow;
    const baseUnit = product.base_unit === 'kg' ? 'kg' : 'piece';
    const unit = (item.unit ?? product.unit) as ProductUnit;
    const factor = factorForUnit(baseUnit, unit, byProduct.get(product.id) ?? {});
    if (factor === null) {
      return fail('INVALID_UNIT', 422, 'Unit is not allowed for this product', {
        productId: product.id,
        unit,
      });
    }
    const lineTotal = item.qty * item.unitCostUsdCents;
    if (!Number.isSafeInteger(lineTotal)) {
      return fail('VALIDATION_ERROR', 422, 'Line total is too large', {
        productId: product.id,
      });
    }
    totalUsdCents += lineTotal;
    if (!Number.isSafeInteger(totalUsdCents)) {
      return fail('VALIDATION_ERROR', 422, 'Purchase order total is too large');
    }
    resolvedLines.push({
      productId: product.id,
      sku: product.sku,
      nameEn: cleanText(product.name_en),
      nameAr: cleanText(product.name_ar),
      unit,
      unitFactor: factor,
      qty: item.qty,
      unitCostUsdCents: item.unitCostUsdCents,
      totalUsdCents: lineTotal,
    });
  }

  const now = new Date();
  const timeZone = await storeTimezone(db);
  const businessDate = businessDateInTz(now, timeZone);
  const compactDate = businessDate.replace(/-/g, '');
  const nowIso = now.toISOString();
  const expectedAt = cleanText(data.expectedAt);
  const notes = cleanText(data.notes);
  const actorEmail = context.data?.actor?.email ?? null;
  const pendingPoNo = `PO-PENDING-${data.clientRequestId}`;

  // 3. One transaction: header (pending po_no) + lines + final po_no.
  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO purchase_orders
           (po_no, supplier_id, supplier_name, status, expected_at, notes,
            subtotal_usd_cents, total_usd_cents, created_at, received_at,
            created_by, client_request_id)
         VALUES (?, ?, ?, 'ordered', ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        pendingPoNo,
        supplier.id,
        supplier.name,
        expectedAt,
        notes,
        totalUsdCents,
        totalUsdCents,
        nowIso,
        actorEmail,
        data.clientRequestId,
      ),
  ];

  for (const line of resolvedLines) {
    statements.push(
      db
        .prepare(
          `INSERT INTO purchase_order_items
             (purchase_order_id, product_id, sku, name_en, name_ar, unit,
              unit_factor, qty, qty_received, unit_cost_usd_cents, total_usd_cents)
           VALUES ((SELECT id FROM purchase_orders WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .bind(
          data.clientRequestId,
          line.productId,
          line.sku,
          line.nameEn,
          line.nameAr,
          line.unit,
          line.unitFactor,
          line.qty,
          line.unitCostUsdCents,
          line.totalUsdCents,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE purchase_orders
            SET po_no = 'PO-' || ? || '-' || printf('%04d', id)
          WHERE client_request_id = ?`,
      )
      .bind(compactDate, data.clientRequestId),
  );

  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const existing = await db
        .prepare('SELECT id FROM purchase_orders WHERE client_request_id = ?')
        .bind(data.clientRequestId)
        .first<{ id: number }>();
      if (existing) {
        const detail = await fetchDetail(db, existing.id);
        if (detail) return json(detail, 200);
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create purchase order');
  }

  const created = await db
    .prepare('SELECT id FROM purchase_orders WHERE client_request_id = ?')
    .bind(data.clientRequestId)
    .first<{ id: number }>();
  if (!created) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create purchase order');
  }
  const detail = await fetchDetail(db, created.id);
  if (!detail) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create purchase order');
  }
  return json(detail, 201);
}

export async function onRequestReceive(context: PurchaseOrdersContext): Promise<Response> {
  const parsed = await parseBody(purchaseOrderReceive, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const id = purchaseOrderId(context);
  if (id === null) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found');
  }

  const db = dbFromEnv(context.env);
  const receiptKey = purchaseOrderReceiptKey(data.clientRequestId, id);

  // Replay check first so a completed receipt can be replayed safely.
  const existingReceipt = await db
    .prepare('SELECT id, purchase_order_id FROM purchases WHERE client_request_id = ?')
    .bind(receiptKey)
    .first<{ id: number; purchase_order_id: number | null }>();
  if (existingReceipt) {
    if (existingReceipt.purchase_order_id !== id) {
      return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used', {
        purchaseId: existingReceipt.id,
      });
    }
    const detail = await fetchDetail(db, id);
    if (!detail) {
      return fail('PO_NOT_FOUND', 404, 'Purchase order not found', { purchaseOrderId: id });
    }
    return json(detail, 200);
  }

  const header = await db
    .prepare('SELECT id, po_no, supplier_id, status FROM purchase_orders WHERE id = ?')
    .bind(id)
    .first<{ id: number; po_no: string; supplier_id: number; status: string }>();
  if (!header) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found', { purchaseOrderId: id });
  }
  if (header.status === 'cancelled') {
    return fail('PO_ALREADY_CANCELLED', 409, 'Purchase order is cancelled');
  }
  if (header.status === 'received') {
    return fail('PO_FULLY_RECEIVED', 409, 'Purchase order is already fully received');
  }

  const items = await loadOrderItems(db, id);
  const itemById = new Map(items.map((item) => [item.id, item]));
  const validation = validateReceiveLines(
    items.map((item) => ({
      id: item.id,
      productId: item.product_id,
      qty: item.qty,
      qtyReceived: item.qty_received,
    })),
    data.items ?? [],
  );
  if (!validation.ok) {
    const status = validation.code === 'INVALID_PURCHASE_ORDER' ? 400 : 422;
    return fail(validation.code, status, validation.message, validation.details);
  }

  const receiptLines: Array<{
    item: PurchaseOrderItemRow;
    qty: number;
    baseQty: number;
    lineTotalUsdCents: number;
  }> = [];
  let totalCostUsdCents = 0;
  for (const entry of validation.lines) {
    const item = itemById.get(entry.item.id) as PurchaseOrderItemRow;
    const baseQty = entry.qty * item.unit_factor;
    if (!Number.isSafeInteger(baseQty)) {
      return fail('VALIDATION_ERROR', 422, 'Base quantity is too large', {
        purchaseOrderItemId: item.id,
      });
    }
    const lineTotalUsdCents = entry.qty * item.unit_cost_usd_cents;
    if (!Number.isSafeInteger(lineTotalUsdCents)) {
      return fail('VALIDATION_ERROR', 422, 'Line total is too large', {
        purchaseOrderItemId: item.id,
      });
    }
    totalCostUsdCents += lineTotalUsdCents;
    if (!Number.isSafeInteger(totalCostUsdCents)) {
      return fail('VALIDATION_ERROR', 422, 'Purchase total is too large');
    }
    receiptLines.push({ item, qty: entry.qty, baseQty, lineTotalUsdCents });
  }

  const nowIso = new Date().toISOString();
  const note = cleanText(data.note);
  const actorEmail = context.data?.actor?.email ?? null;

  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO purchases
           (supplier_id, invoice_ref, received_at, total_cost_usd_cents,
            note, actor, client_request_id, purchase_order_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        header.supplier_id,
        header.po_no,
        nowIso,
        totalCostUsdCents,
        note,
        actorEmail,
        receiptKey,
        id,
      ),
  ];

  for (const line of receiptLines) {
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
          receiptKey,
          line.item.product_id,
          line.item.unit,
          line.item.unit_factor,
          line.qty,
          line.baseQty,
          line.item.unit_cost_usd_cents,
          line.lineTotalUsdCents,
        ),
    );
  }

  for (const line of receiptLines) {
    statements.push(
      db
        .prepare(
          `UPDATE purchase_order_items
              SET qty_received = qty_received + ?
            WHERE id = ? AND purchase_order_id = ?`,
        )
        .bind(line.qty, line.item.id, id),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE purchase_orders
            SET status = CASE WHEN EXISTS (
                  SELECT 1 FROM purchase_order_items
                   WHERE purchase_order_id = purchase_orders.id
                     AND qty_received < qty
                ) THEN 'partial' ELSE 'received' END,
                received_at = CASE WHEN EXISTS (
                  SELECT 1 FROM purchase_order_items
                   WHERE purchase_order_id = purchase_orders.id
                     AND qty_received < qty
                ) THEN received_at ELSE COALESCE(received_at, ?) END
          WHERE id = ?`,
      )
      .bind(nowIso, id),
  );

  for (const line of receiptLines) {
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
          line.item.product_id,
        ),
    );
  }

  for (const line of receiptLines) {
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'purchase', 'purchase',
                   (SELECT id FROM purchases WHERE client_request_id = ?), ?)`,
        )
        .bind(line.item.product_id, line.baseQty, receiptKey, actorEmail),
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const receipt = await db
        .prepare('SELECT id, purchase_order_id FROM purchases WHERE client_request_id = ?')
        .bind(receiptKey)
        .first<{ id: number; purchase_order_id: number | null }>();
      if (receipt && receipt.purchase_order_id === id) {
        const detail = await fetchDetail(db, id);
        if (detail) return json(detail, 200);
      }
    }
    if (/check constraint/i.test(message) && /qty_received|purchase_order_items/i.test(message)) {
      return fail('PO_RECEIVE_EXCEEDS', 422, 'Received quantity exceeds the remaining quantity');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to receive purchase order');
  }

  const detail = await fetchDetail(db, id);
  if (!detail) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found', { purchaseOrderId: id });
  }
  return json(detail, 200);
}

export async function onRequestCancel(context: PurchaseOrdersContext): Promise<Response> {
  const id = purchaseOrderId(context);
  if (id === null) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found');
  }

  const db = dbFromEnv(context.env);
  const header = await db
    .prepare('SELECT id, status FROM purchase_orders WHERE id = ?')
    .bind(id)
    .first<{ id: number; status: string }>();
  if (!header) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found', { purchaseOrderId: id });
  }
  if (header.status === 'cancelled') {
    return fail('PO_ALREADY_CANCELLED', 409, 'Purchase order is already cancelled');
  }
  const receivedRow = await db
    .prepare(
      'SELECT COALESCE(SUM(qty_received), 0) AS received FROM purchase_order_items WHERE purchase_order_id = ?',
    )
    .bind(id)
    .first<{ received: number }>();
  const received = Number(receivedRow?.received ?? 0);
  if (header.status !== 'ordered' || received > 0) {
    return fail(
      'PO_HAS_RECEIPTS',
      409,
      'Purchase order has received quantities and cannot be cancelled',
      { received },
    );
  }

  try {
    await db
      .prepare("UPDATE purchase_orders SET status = 'cancelled' WHERE id = ?")
      .bind(id)
      .run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to cancel purchase order');
  }

  const detail = await fetchDetail(db, id);
  if (!detail) {
    return fail('PO_NOT_FOUND', 404, 'Purchase order not found', { purchaseOrderId: id });
  }
  return json(detail, 200);
}

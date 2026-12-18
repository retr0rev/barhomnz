// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  onRequestCancel,
  onRequestGet,
  onRequestPost,
  onRequestReceive,
} from '../../server/api/purchaseOrders';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function context(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

describe('purchase orders handlers', () => {
  it('creates, receives in two steps, replays safely and cancels orders', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const { db } = testDb;

    const supplierId = await insertRow(db, 'suppliers', { name: 'Main Supplier' });
    const productId = await insertRow(db, 'products', {
      sku: 'PO-ITEM-1',
      name_en: 'Ordered item',
      name_ar: 'صنف',
      cost_usd_cents: 100,
      on_hand: 10,
      unit: 'piece',
      base_unit: 'piece',
    });

    // Create: 2 dozen @ 2500c each → 5000c, no stock/cost effect.
    const createRequest = jsonRequest('http://127.0.0.1/api/purchase-orders', 'POST', {
      clientRequestId: 'po-create-1',
      supplierId,
      expectedAt: ' 2026-12-20 ',
      notes: ' first order ',
      items: [{ productId, qty: 2, unit: 'dozen', unitCostUsdCents: 2500 }],
    });
    const createResponse = await onRequestPost(context(db, createRequest));
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      purchaseOrder: {
        id: number;
        poNo: string;
        status: string;
        expectedAt: string | null;
        notes: string | null;
        totalUsdCents: number;
        itemCount: number;
      };
      items: Array<{
        id: number;
        unit: string;
        unitFactor: number;
        qty: number;
        qtyReceived: number;
        unitCostUsdCents: number;
        totalUsdCents: number;
      }>;
      purchases: unknown[];
    };
    expect(created.purchaseOrder.status).toBe('ordered');
    expect(created.purchaseOrder.poNo).toMatch(/^PO-\d{8}-0001$/);
    expect(created.purchaseOrder.expectedAt).toBe('2026-12-20');
    expect(created.purchaseOrder.notes).toBe('first order');
    expect(created.purchaseOrder.totalUsdCents).toBe(5000);
    expect(created.purchaseOrder.itemCount).toBe(1);
    expect(created.items).toHaveLength(1);
    expect(created.items[0].unit).toBe('dozen');
    expect(created.items[0].unitFactor).toBe(12);
    expect(created.items[0].qtyReceived).toBe(0);
    expect(created.purchases).toEqual([]);
    const poId = created.purchaseOrder.id;
    const itemId = created.items[0].id;

    const productBefore = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(productBefore).toEqual({ on_hand: 10, cost_usd_cents: 100 });
    const movementsBefore = await db
      .prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id = ?')
      .bind(productId)
      .first<{ n: number }>();
    expect(movementsBefore?.n).toBe(0);

    // Replay create: same id, 200, no duplicate.
    const replayCreate = await onRequestPost(
      context(
        db,
        jsonRequest('http://127.0.0.1/api/purchase-orders', 'POST', {
          clientRequestId: 'po-create-1',
          supplierId,
          items: [{ productId, qty: 1, unit: 'piece', unitCostUsdCents: 1 }],
        }),
      ),
    );
    expect(replayCreate.status).toBe(200);
    const replayCreateBody = (await replayCreate.json()) as { purchaseOrder: { id: number } };
    expect(replayCreateBody.purchaseOrder.id).toBe(poId);

    // Receive one of two dozen.
    const receiveOne = await onRequestReceive(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${poId}/receive`, 'POST', {
          clientRequestId: 'recv-1',
          items: [{ purchaseOrderItemId: itemId, qty: 1 }],
          note: 'first delivery',
        }),
        { id: String(poId) },
      ),
    );
    expect(receiveOne.status).toBe(200);
    const afterOne = (await receiveOne.json()) as {
      purchaseOrder: { status: string; receivedAt: string | null };
      items: Array<{ qtyReceived: number }>;
      purchases: Array<{
        id: number;
        invoiceRef: string | null;
        totalCostUsdCents: number;
        receivedAt: string;
      }>;
    };
    expect(afterOne.purchaseOrder.status).toBe('partial');
    expect(afterOne.purchaseOrder.receivedAt).toBeNull();
    expect(afterOne.items[0].qtyReceived).toBe(1);
    expect(afterOne.purchases).toHaveLength(1);
    expect(afterOne.purchases[0].invoiceRef).toBe(created.purchaseOrder.poNo);
    expect(afterOne.purchases[0].totalCostUsdCents).toBe(2500);

    const productAfterOne = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    // base qty = 1 dozen = 12; cost = ceil(2500 / 12) = 209
    expect(productAfterOne).toEqual({ on_hand: 22, cost_usd_cents: 209 });

    const linkedPurchase = await db
      .prepare(
        'SELECT id, purchase_order_id, invoice_ref, total_cost_usd_cents, note FROM purchases WHERE client_request_id = ?',
      )
      .bind(`recv-1:po-${poId}`)
      .first<{
        id: number;
        purchase_order_id: number;
        invoice_ref: string;
        total_cost_usd_cents: number;
        note: string;
      }>();
    expect(linkedPurchase?.purchase_order_id).toBe(poId);
    expect(linkedPurchase?.invoice_ref).toBe(created.purchaseOrder.poNo);
    expect(linkedPurchase?.total_cost_usd_cents).toBe(2500);
    expect(linkedPurchase?.note).toBe('first delivery');

    const movement = await db
      .prepare(
        'SELECT product_id, qty_delta, type, reference_type, reference_id FROM inventory_movements WHERE product_id = ? ORDER BY id ASC',
      )
      .bind(productId)
      .first<{
        product_id: number;
        qty_delta: number;
        type: string;
        reference_type: string;
        reference_id: number;
      }>();
    expect(movement).toEqual({
      product_id: productId,
      qty_delta: 12,
      type: 'purchase',
      reference_type: 'purchase',
      reference_id: linkedPurchase?.id,
    });

    // Replay the same receive request: 200, no double stock posting.
    const replayReceive = await onRequestReceive(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${poId}/receive`, 'POST', {
          clientRequestId: 'recv-1',
          items: [{ purchaseOrderItemId: itemId, qty: 1 }],
        }),
        { id: String(poId) },
      ),
    );
    expect(replayReceive.status).toBe(200);
    const productAfterReplay = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(productAfterReplay).toEqual({ on_hand: 22, cost_usd_cents: 209 });
    const purchaseCount = await db
      .prepare('SELECT COUNT(*) AS n FROM purchases WHERE purchase_order_id = ?')
      .bind(poId)
      .first<{ n: number }>();
    expect(purchaseCount?.n).toBe(1);

    // Receive the remaining dozen.
    const receiveTwo = await onRequestReceive(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${poId}/receive`, 'POST', {
          clientRequestId: 'recv-2',
          items: [{ purchaseOrderItemId: itemId, qty: 1 }],
        }),
        { id: String(poId) },
      ),
    );
    expect(receiveTwo.status).toBe(200);
    const afterTwo = (await receiveTwo.json()) as {
      purchaseOrder: { status: string; receivedAt: string | null };
      items: Array<{ qtyReceived: number }>;
      purchases: Array<{ totalCostUsdCents: number }>;
    };
    expect(afterTwo.purchaseOrder.status).toBe('received');
    expect(afterTwo.purchaseOrder.receivedAt).not.toBeNull();
    expect(afterTwo.items[0].qtyReceived).toBe(2);
    expect(afterTwo.purchases).toHaveLength(2);
    expect(afterTwo.purchases.map((p) => p.totalCostUsdCents)).toEqual([2500, 2500]);

    const productAfterTwo = await db
      .prepare('SELECT on_hand, cost_usd_cents FROM products WHERE id = ?')
      .bind(productId)
      .first<{ on_hand: number; cost_usd_cents: number }>();
    expect(productAfterTwo).toEqual({ on_hand: 34, cost_usd_cents: 209 });

    // Receiving a fully received PO is refused.
    const receiveDone = await onRequestReceive(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${poId}/receive`, 'POST', {
          clientRequestId: 'recv-3',
          items: [{ purchaseOrderItemId: itemId, qty: 1 }],
        }),
        { id: String(poId) },
      ),
    );
    expect(receiveDone.status).toBe(409);
    expect(((await receiveDone.json()) as { error: { code: string } }).error.code).toBe(
      'PO_FULLY_RECEIVED',
    );

    // A received PO cannot be cancelled.
    const cancelReceived = await onRequestCancel(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${poId}/cancel`, 'POST', {}),
        { id: String(poId) },
      ),
    );
    expect(cancelReceived.status).toBe(409);
    expect(((await cancelReceived.json()) as { error: { code: string } }).error.code).toBe(
      'PO_HAS_RECEIPTS',
    );

    // A second, untouched PO can be cancelled and then refuses receipts.
    const secondResponse = await onRequestPost(
      context(
        db,
        jsonRequest('http://127.0.0.1/api/purchase-orders', 'POST', {
          clientRequestId: 'po-create-2',
          supplierId,
          items: [{ productId, qty: 3, unitCostUsdCents: 400 }],
        }),
      ),
    );
    expect(secondResponse.status).toBe(201);
    const second = (await secondResponse.json()) as {
      purchaseOrder: { id: number; poNo: string };
      items: Array<{ id: number }>;
    };
    expect(second.purchaseOrder.poNo).toMatch(/^PO-\d{8}-\d{4,}$/);

    const cancel = await onRequestCancel(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${second.purchaseOrder.id}/cancel`, 'POST', {}),
        { id: String(second.purchaseOrder.id) },
      ),
    );
    expect(cancel.status).toBe(200);
    expect(((await cancel.json()) as { purchaseOrder: { status: string } }).purchaseOrder.status).toBe(
      'cancelled',
    );

    const cancelAgain = await onRequestCancel(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${second.purchaseOrder.id}/cancel`, 'POST', {}),
        { id: String(second.purchaseOrder.id) },
      ),
    );
    expect(cancelAgain.status).toBe(409);
    expect(((await cancelAgain.json()) as { error: { code: string } }).error.code).toBe(
      'PO_ALREADY_CANCELLED',
    );

    const receiveCancelled = await onRequestReceive(
      context(
        db,
        jsonRequest(`http://127.0.0.1/api/purchase-orders/${second.purchaseOrder.id}/receive`, 'POST', {
          clientRequestId: 'recv-cancelled',
          items: [{ purchaseOrderItemId: second.items[0].id, qty: 3 }],
        }),
        { id: String(second.purchaseOrder.id) },
      ),
    );
    expect(receiveCancelled.status).toBe(409);
    expect(((await receiveCancelled.json()) as { error: { code: string } }).error.code).toBe(
      'PO_ALREADY_CANCELLED',
    );

    // List + detail reads.
    const listResponse = await onRequestGet(
      context(db, new Request('http://127.0.0.1/api/purchase-orders?status=cancelled')),
    );
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as Array<{ id: number; status: string }>;
    expect(list.map((row) => row.id)).toEqual([second.purchaseOrder.id]);
    expect(list[0].status).toBe('cancelled');

    const detailResponse = await onRequestGet(
      context(db, new Request(`http://127.0.0.1/api/purchase-orders/${poId}`), { id: String(poId) }),
    );
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as { purchaseOrder: { status: string } };
    expect(detail.purchaseOrder.status).toBe('received');

    const missing = await onRequestGet(
      context(db, new Request('http://127.0.0.1/api/purchase-orders/999999'), {
        id: '999999',
      }),
    );
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'PO_NOT_FOUND',
    );
  });
});

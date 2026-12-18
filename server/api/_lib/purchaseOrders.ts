/**
 * Pure helpers for purchase orders (PO number format, receive validation,
 * status derivation). The SQL effects live in `server/api/purchaseOrders.ts`
 * and mirror `POST /api/purchases`.
 */

/** `PO-YYYYMMDD-0001` — date part is the store-local creation date. */
export function formatPurchaseOrderNo(businessDate: string, id: number): string {
  const compact = businessDate.replace(/-/g, '');
  if (!/^\d{8}$/.test(compact)) {
    throw new TypeError(`Invalid business date: ${businessDate}`);
  }
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new TypeError(`Invalid purchase order id: ${id}`);
  }
  return `PO-${compact}-${String(id).padStart(4, '0')}`;
}

/** One purchase invoice per receive request; used as the idempotency key. */
export function purchaseOrderReceiptKey(clientRequestId: string, purchaseOrderId: number): string {
  return `${clientRequestId}:po-${purchaseOrderId}`;
}

export interface PurchaseOrderItemQty {
  id: number;
  productId: number;
  qty: number;
  qtyReceived: number;
}

export interface ReceiveLineInput {
  purchaseOrderItemId: number;
  qty: number;
}

export type ReceiveValidationResult =
  | {
      ok: true;
      lines: Array<{ item: PurchaseOrderItemQty; qty: number }>;
    }
  | {
      ok: false;
      code: 'INVALID_PURCHASE_ORDER' | 'PO_NOTHING_RECEIVED' | 'PO_RECEIVE_EXCEEDS';
      message: string;
      details?: unknown;
    };

/**
 * Validate a receive request against a PO's current lines.
 * Duplicate item ids are summed, zero-quantity rows are ignored, and an
 * all-zero request is `PO_NOTHING_RECEIVED`.
 */
export function validateReceiveLines(
  items: readonly PurchaseOrderItemQty[],
  requested: readonly ReceiveLineInput[],
): ReceiveValidationResult {
  const byId = new Map(items.map((item) => [item.id, item]));
  const totals = new Map<number, number>();

  for (const line of requested) {
    if (!byId.has(line.purchaseOrderItemId)) {
      return {
        ok: false,
        code: 'INVALID_PURCHASE_ORDER',
        message: 'Purchase order item does not belong to this purchase order',
        details: { purchaseOrderItemId: line.purchaseOrderItemId },
      };
    }
    if (!Number.isSafeInteger(line.qty) || line.qty < 0) {
      return {
        ok: false,
        code: 'INVALID_PURCHASE_ORDER',
        message: 'Received quantity must be a non-negative integer',
        details: { purchaseOrderItemId: line.purchaseOrderItemId },
      };
    }
    const next = (totals.get(line.purchaseOrderItemId) ?? 0) + line.qty;
    if (!Number.isSafeInteger(next)) {
      return {
        ok: false,
        code: 'INVALID_PURCHASE_ORDER',
        message: 'Received quantity is too large',
        details: { purchaseOrderItemId: line.purchaseOrderItemId },
      };
    }
    totals.set(line.purchaseOrderItemId, next);
  }

  const lines: Array<{ item: PurchaseOrderItemQty; qty: number }> = [];
  for (const item of items) {
    const qty = totals.get(item.id) ?? 0;
    if (qty === 0) continue;
    const remaining = item.qty - item.qtyReceived;
    if (qty > remaining) {
      return {
        ok: false,
        code: 'PO_RECEIVE_EXCEEDS',
        message: 'Received quantity exceeds the remaining quantity',
        details: { purchaseOrderItemId: item.id, remaining, requested: qty },
      };
    }
    lines.push({ item, qty });
  }

  if (lines.length === 0) {
    return {
      ok: false,
      code: 'PO_NOTHING_RECEIVED',
      message: 'Nothing to receive',
    };
  }
  return { ok: true, lines };
}

/** Status after receiving: `received` once every line is fully received. */
export function determineReceivedStatus(
  items: ReadonlyArray<{ qty: number; qtyReceived: number }>,
): 'partial' | 'received' {
  if (items.length > 0 && items.every((item) => item.qtyReceived >= item.qty)) {
    return 'received';
  }
  return 'partial';
}

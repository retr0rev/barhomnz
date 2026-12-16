/** Pure purchasing helpers for 1.4 invoice edits and payment status. */
import type { PurchasePaymentStatus } from '../../../shared/types';

export interface PurchaseLineQty {
  productId: number;
  qty: number;
}

export interface PurchaseStockDelta {
  productId: number;
  delta: number;
  oldQty: number;
  newQty: number;
}

/**
 * Per-product stock differences between an invoice's old and new lines.
 * Duplicate product lines are summed; products keep the old line order and
 * newly added products follow in new-line order.
 */
export function computePurchaseStockDeltas(
  oldLines: readonly PurchaseLineQty[],
  newLines: readonly PurchaseLineQty[],
): PurchaseStockDelta[] {
  const oldByProduct = new Map<number, number>();
  const newByProduct = new Map<number, number>();
  const order: number[] = [];

  for (const line of oldLines) {
    if (!oldByProduct.has(line.productId)) order.push(line.productId);
    oldByProduct.set(line.productId, (oldByProduct.get(line.productId) ?? 0) + line.qty);
  }
  for (const line of newLines) {
    if (!newByProduct.has(line.productId) && !oldByProduct.has(line.productId)) {
      order.push(line.productId);
    }
    newByProduct.set(line.productId, (newByProduct.get(line.productId) ?? 0) + line.qty);
  }

  const deltas: PurchaseStockDelta[] = [];
  for (const productId of order) {
    const oldQty = oldByProduct.get(productId) ?? 0;
    const newQty = newByProduct.get(productId) ?? 0;
    if (oldQty !== newQty) {
      deltas.push({ productId, delta: newQty - oldQty, oldQty, newQty });
    }
  }
  return deltas;
}

/**
 * Receipt timestamp resolution for create/edit:
 * - no date + existing → keep existing timestamp;
 * - no date + create → now;
 * - unchanged store-local date → keep the exact existing timestamp
 *   (metadata-only edits must not reorder purchase cost history);
 * - changed date → move to the chosen local date while keeping the original
 *   local time-of-day (or now's time-of-day for a new receipt).
 */
export function resolveReceivedAt(
  timeZone: string,
  now: Date,
  receivedDate?: string,
  existingReceivedAt?: string,
): string {
  if (!receivedDate) return existingReceivedAt ?? now.toISOString();

  const readParts = (instant: Date) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(instant);
    const read = (type: string): number => {
      const part = parts.find((entry) => entry.type === type);
      return part ? Number(part.value) : 0;
    };
    const rawHour = read('hour');
    return {
      year: read('year'),
      month: read('month'),
      day: read('day'),
      hour: rawHour === 24 ? 0 : rawHour,
      minute: read('minute'),
      second: read('second'),
    };
  };

  const existingDate = existingReceivedAt ? new Date(existingReceivedAt) : null;
  const validExisting =
    existingDate !== null && !Number.isNaN(existingDate.getTime()) ? existingDate : null;
  if (validExisting !== null) {
    const parts = readParts(validExisting);
    const localDate = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(
      parts.day,
    ).padStart(2, '0')}`;
    if (localDate === receivedDate) return existingReceivedAt as string;
  }

  const source = validExisting ?? now;
  const parts = readParts(source);
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const offsetMs = localAsUtc - source.getTime();
  const [year, month, day] = receivedDate.split('-').map(Number);
  const targetLocalMs = Date.UTC(year, month - 1, day, parts.hour, parts.minute, parts.second);
  return new Date(targetLocalMs - offsetMs).toISOString();
}

/** Derive the invoice payment status from its total and active payments. */
export function resolvePaymentStatus(
  totalUsdCents: number,
  paidUsdCents: number,
): PurchasePaymentStatus {
  if (totalUsdCents <= 0) return 'paid';
  if (paidUsdCents <= 0) return 'unpaid';
  if (paidUsdCents >= totalUsdCents) return 'paid';
  return 'partial';
}

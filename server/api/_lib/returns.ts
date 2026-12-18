/**
 * Pure helpers for customer returns (1.4).
 *
 * Returns are computed against the original sale line snapshots, so a
 * partial return refunds the customer's actual net price and reverses the
 * original cost of goods — never today's catalog price or cost.
 */
export interface ReturnSaleItem {
  id: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  netLineTotalUsdCents: number;
  /** Whole-line net share in payment-currency minor units. */
  netLineTotalMinor: number;
  /** v2 tax snapshot of the line (USD cents / payment minor); default 0. */
  taxUsdCents?: number;
  taxPaymentMinor?: number;
}

export interface PriorReturnItem {
  saleItemId: number;
  qty: number;
  refundUsdCents: number;
  refundPaymentMinor: number;
  /** v2 tax already refunded on this line; default 0. */
  taxUsdCents?: number;
  taxPaymentMinor?: number;
}

export interface ReturnRequestLine {
  saleItemId: number;
  qty: number;
  restock: boolean;
}

export interface ComputedReturnLine {
  saleItemId: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  refundUsdCents: number;
  refundPaymentMinor: number;
  /** v2 proportional tax refund for this line (0 on legacy untaxed sales). */
  taxUsdCents: number;
  taxPaymentMinor: number;
  costUsdCents: number;
  restock: boolean;
}

export interface ComputedReturn {
  lines: ComputedReturnLine[];
  refundUsdCents: number;
  refundPaymentMinor: number;
  taxUsdCents: number;
  taxPaymentMinor: number;
  fullyReturned: boolean;
}

export class ReturnError extends Error {
  code: string;
  details?: unknown;

  constructor(code: string, message?: string, details?: unknown) {
    super(message === undefined ? code : `${code}: ${message}`);
    this.name = 'ReturnError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Cost-of-goods reversal for one returned line: only stock that actually
 * returns to inventory reverses COGS. A damaged/non-restocked refund
 * reverses revenue but leaves the lost cost in the profit report.
 */
export function cogsReversalForReturn(costUsdCents: number, restock: boolean): number {
  return restock ? costUsdCents : 0;
}

/** Parse the `return_window_days` setting; invalid/missing means 14. */
export function returnWindowDays(raw: string | null | undefined): number {
  const text = (raw ?? '').trim();
  if (!/^\d+$/.test(text)) return 14;
  const days = Number(text);
  return Number.isSafeInteger(days) && days >= 0 && days <= 3650 ? days : 14;
}

function calendarDayMs(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

/** Whether a sale dated `saleDate` may be returned on `todayDate`. */
export function returnWindowAllowed(
  saleDate: string,
  todayDate: string,
  windowDays: number,
): boolean {
  if (windowDays <= 0) return true;
  const saleMs = calendarDayMs(saleDate);
  const todayMs = calendarDayMs(todayDate);
  if (saleMs === null || todayMs === null) return true;
  const daysElapsed = Math.floor((todayMs - saleMs) / 86_400_000);
  return daysElapsed <= windowDays;
}

interface Remaining {
  qty: number;
  usd: number;
  minor: number;
  taxUsd: number;
  taxMinor: number;
  priorQty: number;
}

function remainingFor(item: ReturnSaleItem, prior: PriorReturnItem | undefined): Remaining {
  const priorQty = prior?.qty ?? 0;
  const priorUsd = prior?.refundUsdCents ?? 0;
  const priorMinor = prior?.refundPaymentMinor ?? 0;
  const priorTaxUsd = prior?.taxUsdCents ?? 0;
  const priorTaxMinor = prior?.taxPaymentMinor ?? 0;
  return {
    qty: Math.max(item.qty - priorQty, 0),
    usd: Math.max(item.netLineTotalUsdCents - priorUsd, 0),
    minor: Math.max(item.netLineTotalMinor - priorMinor, 0),
    taxUsd: Math.max((item.taxUsdCents ?? 0) - priorTaxUsd, 0),
    taxMinor: Math.max((item.taxPaymentMinor ?? 0) - priorTaxMinor, 0),
    priorQty,
  };
}

function allocate(remainingValue: number, takeQty: number, remainingQty: number): number {
  if (takeQty >= remainingQty) return remainingValue;
  return Math.floor((remainingValue * takeQty) / remainingQty);
}

/**
 * Compute the lines to return. When `requested` is omitted every still-
 * returnable unit is returned (legacy full-return behaviour); otherwise
 * the requested quantities are validated against the remaining quantities.
 */
export function computeReturnLines(
  saleItems: ReturnSaleItem[],
  priorReturns: PriorReturnItem[],
  requested?: ReturnRequestLine[],
  /** Restock default for auto-expanded / restock-omitted lines (v2). */
  defaultRestock = true,
): ComputedReturn {
  const priorByItem = new Map<number, PriorReturnItem>();
  for (const entry of priorReturns) priorByItem.set(entry.saleItemId, entry);

  const itemById = new Map<number, ReturnSaleItem>();
  for (const item of saleItems) itemById.set(item.id, item);

  let requestedByItem: Map<number, { qty: number; restock: boolean }> | null = null;
  if (requested !== undefined) {
    requestedByItem = new Map();
    for (const line of requested) {
      if (requestedByItem.has(line.saleItemId)) {
        throw new ReturnError('INVALID_RETURN_LINES', 'duplicate line in return request', {
          saleItemId: line.saleItemId,
        });
      }
      if (!itemById.has(line.saleItemId)) {
        throw new ReturnError('INVALID_RETURN_LINES', 'line is not on the original sale', {
          saleItemId: line.saleItemId,
        });
      }
      requestedByItem.set(line.saleItemId, { qty: line.qty, restock: line.restock });
    }
  }

  const lines: ComputedReturnLine[] = [];
  let refundUsdCents = 0;
  let refundPaymentMinor = 0;
  let taxUsdCents = 0;
  let taxPaymentMinor = 0;
  let allReturned = saleItems.length > 0;

  for (const item of saleItems) {
    const remaining = remainingFor(item, priorByItem.get(item.id));
    const request = requestedByItem?.get(item.id);

    if (request !== undefined) {
      if (remaining.qty <= 0) {
        throw new ReturnError('ALREADY_REFUNDED', 'the line has no returnable quantity left', {
          saleItemId: item.id,
        });
      }
      if (!Number.isSafeInteger(request.qty) || request.qty < 1 || request.qty > remaining.qty) {
        throw new ReturnError('RETURN_QTY_EXCEEDS', 'return quantity exceeds the remaining quantity', {
          saleItemId: item.id,
          productId: item.productId,
          remainingQty: remaining.qty,
          requestedQty: request.qty,
        });
      }
    }

    const takeQty =
      requestedByItem === null ? remaining.qty : (request?.qty ?? 0);
    const afterQty = remaining.priorQty + takeQty;
    if (afterQty < item.qty) allReturned = false;

    if (takeQty <= 0) continue;

    const lineUsd = allocate(remaining.usd, takeQty, remaining.qty);
    const lineMinor = allocate(remaining.minor, takeQty, remaining.qty);
    const lineTaxUsd = allocate(remaining.taxUsd, takeQty, remaining.qty);
    const lineTaxMinor = allocate(remaining.taxMinor, takeQty, remaining.qty);
    const costUsdCents = takeQty * item.unitCostUsdCents;
    if (!Number.isSafeInteger(costUsdCents)) {
      throw new ReturnError('INVALID_RETURN_LINES', 'return cost exceeds the safe integer range', {
        productId: item.productId,
      });
    }

    lines.push({
      saleItemId: item.id,
      productId: item.productId,
      sku: item.sku,
      nameEn: item.nameEn,
      nameAr: item.nameAr,
      qty: takeQty,
      unitPriceUsdCents: item.unitPriceUsdCents,
      unitCostUsdCents: item.unitCostUsdCents,
      refundUsdCents: lineUsd,
      refundPaymentMinor: lineMinor,
      taxUsdCents: lineTaxUsd,
      taxPaymentMinor: lineTaxMinor,
      costUsdCents,
      restock: request?.restock ?? defaultRestock,
    });
    refundUsdCents += lineUsd;
    refundPaymentMinor += lineMinor;
    taxUsdCents += lineTaxUsd;
    taxPaymentMinor += lineTaxMinor;
  }

  if (
    !Number.isSafeInteger(refundUsdCents) ||
    !Number.isSafeInteger(refundPaymentMinor) ||
    !Number.isSafeInteger(taxUsdCents) ||
    !Number.isSafeInteger(taxPaymentMinor)
  ) {
    throw new ReturnError('INVALID_RETURN_LINES', 'return total exceeds the safe integer range');
  }

  return {
    lines,
    refundUsdCents,
    refundPaymentMinor,
    taxUsdCents,
    taxPaymentMinor,
    fullyReturned: allReturned,
  };
}

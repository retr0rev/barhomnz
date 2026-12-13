/**
 * Server-authoritative sale pricing core (Task 11, spec §7/§8.1).
 *
 * Pure function: the caller reloads products/rates from the DB and hands
 * the snapshots in; {@link priceSale} recomputes every total from them
 * (client-sent prices/totals never reach this module). Rules (spec §7):
 *
 * - Ticket subtotal (USD cents) is converted **once** into the payment
 *   currency, half-up, via the pinned rate (`shared/money`).
 * - 1.3: there is no product sale price and no ticket discount. Every
 *   line carries a manually entered USD unit price; the ticket subtotal
 *   is exactly the sum of those lines.
 * - A line priced at or below its product cost (رأس المال) is rejected —
 *   the server never posts a sale that loses money by mistake.
 * - Stock is guarded per product (cumulative across duplicate lines).
 *
 * Money math itself lives in `shared/money.ts`: exact BigInt/rational
 * arithmetic, no floats. This module only orchestrates it.
 */
import { convertUsdCentsToPaymentMinor } from '../../../shared/money';
import type { CurrencyCode, FxRate } from '../../../shared/types';

/** One product snapshot as reloaded from the DB for pricing. */
export interface PriceLineInput {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  onHand: number;
}

/** One priced line: USD gross, net and profit (discount fields are 0). */
export interface PricedLine {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  grossUsdCents: number;
  discountUsdCents: number;
  netUsdCents: number;
  profitUsdCents: number;
}

/** The full priced ticket (USD canonical totals + payment-currency due). */
export interface PricedSale {
  lines: PricedLine[];
  subtotalUsdCents: number;
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  netUsdCents: number;
  discountUsdCents: number;
  warnings: string[];
}

/**
 * Pricing failure with a stable machine-readable `code` (the sales route
 * maps codes to HTTP statuses). `message` defaults to the code;
 * `details` carries structured context (e.g. `{ productId }`).
 */
export class PricingError extends Error {
  code: string;
  details?: unknown;

  constructor(code: string, message?: string, details?: unknown) {
    super(message === undefined ? code : `${code}: ${message}`);
    this.name = 'PricingError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Whether a canonical decimal rate string parses to a value `>= 1`,
 * compared exactly with scaled BigInt arithmetic (mirrors the parsing
 * in `shared/money.ts`, which keeps its parser private): `numerator`
 * is the decimal digits with the point removed and `scale` the count
 * of fractional digits, so the rate is `>= 1` iff
 * `numerator >= 10^scale`. Malformed, zero and sub-1 rates are all
 * `false` — a rate below 1 USD→TL/SYP would invert the conversion and
 * could make the derived USD net exceed the subtotal (M6).
 */
export function isRateAtLeastOne(unitsPerUsd: string): boolean {
  const text = unitsPerUsd.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return false;
  const dot = text.indexOf('.');
  const intPart = dot === -1 ? text : text.slice(0, dot);
  const fracPart = dot === -1 ? '' : text.slice(dot + 1);
  const numerator = BigInt(`${intPart}${fracPart}` || '0');
  return numerator >= 10n ** BigInt(fracPart.length);
}

function assertNonNegativeInt(value: number, name: string, productId: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PricingError('INVALID_LINE', `${name} must be a non-negative safe integer`, {
      productId,
    });
  }
}

/**
 * Price one ticket from DB snapshots (see module doc for the rules).
 *
 * Throws {@link PricingError}:
 * - `INVALID_QTY` — a line quantity is not an integer `>= 1` (the Zod
 *   schema already enforces this; guarded again here because this is
 *   the authoritative core).
 * - `INSUFFICIENT_STOCK` — cumulative quantity for a product exceeds
 *   its `onHand` (details `{ productId }`).
 * - `PRICE_NOT_ABOVE_COST` — a manual line price is at or below the
 *   product cost (details `{ productId }`).
 * - `RATE_INVALID` — a non-USD rate is missing, malformed or `< 1` (M6).
 */
export function priceSale(input: {
  lines: PriceLineInput[];
  paymentCurrency: CurrencyCode;
  rate: FxRate | null;
}): PricedSale {
  const { lines, paymentCurrency: currency, rate } = input;

  const grosses: number[] = [];
  const cumulativeByProduct = new Map<number, number>();
  let subtotalUsdCents = 0;

  for (const line of lines) {
    if (!Number.isSafeInteger(line.qty) || line.qty < 1) {
      throw new PricingError('INVALID_QTY', 'qty must be an integer >= 1', {
        productId: line.productId,
      });
    }
    assertNonNegativeInt(line.unitPriceUsdCents, 'unitPriceUsdCents', line.productId);
    assertNonNegativeInt(line.unitCostUsdCents, 'unitCostUsdCents', line.productId);
    assertNonNegativeInt(line.onHand, 'onHand', line.productId);

    // 1.3: the manual price must be strictly above cost (رأس المال).
    if (line.unitPriceUsdCents <= line.unitCostUsdCents) {
      throw new PricingError(
        'PRICE_NOT_ABOVE_COST',
        'the sale price must be higher than the product cost',
        {
          productId: line.productId,
          unitPriceUsdCents: line.unitPriceUsdCents,
          unitCostUsdCents: line.unitCostUsdCents,
        },
      );
    }

    const cumulativeQty = (cumulativeByProduct.get(line.productId) ?? 0) + line.qty;
    if (cumulativeQty > line.onHand) {
      throw new PricingError('INSUFFICIENT_STOCK', 'quantity on hand is insufficient', {
        productId: line.productId,
      });
    }
    cumulativeByProduct.set(line.productId, cumulativeQty);

    const grossUsdCents = line.qty * line.unitPriceUsdCents;
    if (!Number.isSafeInteger(grossUsdCents)) {
      throw new PricingError('INVALID_LINE', 'line total exceeds the safe integer range', {
        productId: line.productId,
      });
    }
    grosses.push(grossUsdCents);
    subtotalUsdCents += grossUsdCents;
  }

  if (!Number.isSafeInteger(subtotalUsdCents)) {
    throw new PricingError('INVALID_LINE', 'subtotal exceeds the safe integer range');
  }

  // M6: a non-USD rate below 1 would inflate the derived USD net
  // above the subtotal; reject it (and any malformed/missing rate)
  // before converting. Exact scaled-BigInt compare, no floats.
  if (currency !== 'USD' && (rate === null || !isRateAtLeastOne(rate.unitsPerUsd))) {
    throw new PricingError('RATE_INVALID', 'exchange rate must be a decimal >= 1', {
      currency,
      unitsPerUsd: rate?.unitsPerUsd ?? null,
    });
  }

  // Convert the ticket subtotal once, half-up (spec §7). The money
  // helpers throw on a missing/mismatched rate — callers must resolve
  // the pinned rate first (the route does; USD passes `null`).
  const convertedSubtotalMinor = convertUsdCentsToPaymentMinor(subtotalUsdCents, rate, currency);

  // No discount: the canonical USD net is the subtotal itself, and the
  // payment-currency total is its single conversion. This also avoids a
  // round-trip rounding cent appearing as a phantom discount.
  const totalDueMinor = convertedSubtotalMinor;
  const netUsdCents = subtotalUsdCents;
  const discountUsdCents = 0;
  const discountPaymentMinor = 0;
  const allocations: number[] = grosses.map(() => 0);

  const pricedLines: PricedLine[] = lines.map((line, index) => {
    const grossUsdCents = grosses[index];
    const allocatedDiscountUsdCents = allocations[index];
    const netLineUsdCents = grossUsdCents - allocatedDiscountUsdCents;
    const profitUsdCents = netLineUsdCents - line.qty * line.unitCostUsdCents;
    return {
      productId: line.productId,
      sku: line.sku,
      nameEn: line.nameEn,
      nameAr: line.nameAr,
      qty: line.qty,
      unitPriceUsdCents: line.unitPriceUsdCents,
      unitCostUsdCents: line.unitCostUsdCents,
      grossUsdCents,
      discountUsdCents: allocatedDiscountUsdCents,
      netUsdCents: netLineUsdCents,
      profitUsdCents,
    };
  });

  return {
    lines: pricedLines,
    subtotalUsdCents,
    convertedSubtotalMinor,
    discountPaymentMinor,
    totalDueMinor,
    netUsdCents,
    discountUsdCents,
    warnings: [],
  };
}

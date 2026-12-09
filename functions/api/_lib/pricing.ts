/// <reference types="@cloudflare/workers-types" />
/**
 * Server-authoritative sale pricing core (Task 11, spec §7/§8.1).
 *
 * Pure function: the caller reloads products/rates from the DB and hands
 * the snapshots in; {@link priceSale} recomputes every total from them
 * (client-sent prices/totals never reach this module). Rules (spec §7):
 *
 * - Ticket subtotal (USD cents) is converted **once** into the payment
 *   currency, half-up, via the pinned rate (`shared/money`).
 * - The discount is a fixed integer amount in **payment-currency minor
 *   units**; it may not exceed the converted subtotal.
 * - Canonical USD net is derived back from the payment total due at the
 *   same rate; the USD discount (`subtotal − net`) is allocated to lines
 *   by largest remainder for profit reporting.
 * - Stock is guarded per product (cumulative across duplicate lines);
 *   selling below cost never blocks — it only adds a `BELOW_COST`
 *   warning (spec §8.1).
 *
 * Money math itself lives in `shared/money.ts`: exact BigInt/rational
 * arithmetic, no floats. This module only orchestrates it.
 */
import {
  allocateByLargestRemainder,
  convertUsdCentsToPaymentMinor,
  netUsdCentsFromPaymentMinor,
} from '../../../shared/money';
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

/** One priced line: USD gross, allocated USD discount, net and profit. */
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
 * - `DISCOUNT_EXCEEDS_SUBTOTAL` — the payment-currency discount exceeds
 *   the converted subtotal.
 * - `RATE_INVALID` — a non-USD rate is missing, malformed or `< 1`, or
 *   the derived USD net exceeds the subtotal (M6 defense in depth).
 */
export function priceSale(input: {
  lines: PriceLineInput[];
  discountPaymentMinor: number;
  paymentCurrency: CurrencyCode;
  rate: FxRate | null;
}): PricedSale {
  const { lines, discountPaymentMinor, paymentCurrency: currency, rate } = input;

  if (!Number.isSafeInteger(discountPaymentMinor) || discountPaymentMinor < 0) {
    throw new PricingError('INVALID_DISCOUNT', 'discountPaymentMinor must be a non-negative safe integer');
  }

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

  if (discountPaymentMinor > convertedSubtotalMinor) {
    throw new PricingError(
      'DISCOUNT_EXCEEDS_SUBTOTAL',
      'discount exceeds the converted subtotal',
      { discountPaymentMinor, convertedSubtotalMinor },
    );
  }

  const totalDueMinor = convertedSubtotalMinor - discountPaymentMinor;
  const netUsdCents = netUsdCentsFromPaymentMinor(totalDueMinor, rate, currency);
  // M6 defense in depth: the derived USD net can never legitimately
  // exceed the subtotal (the payment discount only lowers it).
  if (netUsdCents > subtotalUsdCents) {
    throw new PricingError('RATE_INVALID', 'derived USD net exceeds the subtotal', {
      currency,
      unitsPerUsd: rate?.unitsPerUsd ?? null,
      subtotalUsdCents,
      netUsdCents,
    });
  }
  const discountUsdCents = subtotalUsdCents - netUsdCents;

  // Allocate the USD discount by largest remainder over line grosses.
  // Zero discount (the common case) allocates all-zero without calling
  // the allocator — never allocate a positive total over zero weights
  // (a zero subtotal can only carry a zero discount anyway, since the
  // discount may not exceed the converted subtotal).
  const allocations: number[] =
    discountUsdCents > 0
      ? allocateByLargestRemainder(grosses, discountUsdCents)
      : grosses.map(() => 0);

  let belowCost = false;
  const pricedLines: PricedLine[] = lines.map((line, index) => {
    const grossUsdCents = grosses[index];
    const allocatedDiscountUsdCents = allocations[index];
    const netLineUsdCents = grossUsdCents - allocatedDiscountUsdCents;
    const profitUsdCents = netLineUsdCents - line.qty * line.unitCostUsdCents;
    if (profitUsdCents < 0) belowCost = true;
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
    warnings: belowCost ? ['BELOW_COST'] : [],
  };
}

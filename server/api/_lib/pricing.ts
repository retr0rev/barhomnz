/**
 * Server-authoritative sale pricing core (Task 11, 1.5 dual currency + units).
 *
 * The client sends product ids, quantities, selected units and a manually
 * entered unit price in the chosen payment currency. The server reloads
 * products/costs/rates and computes:
 *
 * - Base stock quantity = qty × unitFactor (inventory is base-unit based).
 * - Price floor: the entered payment-currency price must be strictly above
 *   the converted cost of one full selected unit (base cost × factor).
 * - Payment-currency line total = qty × unitPriceMinor (no conversion of the
 *   entered price; the invoice is issued in the selected currency).
 * - USD accounting amounts: each line total is converted back to USD cents
 *   at the pinned rate for profit/reporting/reconciliation in USD.
 *
 * Money math lives in `shared/money.ts`: exact BigInt/rational arithmetic.
 */
import {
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
  /** Selected selling unit and its factor to the base unit (1.5). */
  unit?: string;
  unitFactor?: number;
  /** Manual unit price in payment-currency minor units (USD cents for USD). */
  unitPriceMinor: number;
  /** Product cost per base unit in USD cents. */
  unitCostUsdCents: number;
  onHand: number;
}

/** One priced line in both payment-currency minor and USD cents. */
export interface PricedLine {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  unit: string;
  unitFactor: number;
  qty: number;
  baseQty: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  /** Derived reference price per selected unit in USD cents. */
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  grossUsdCents: number;
  discountUsdCents: number;
  netUsdCents: number;
  profitUsdCents: number;
}

/** The full priced ticket (USD accounting values + payment-currency due). */
export interface PricedSale {
  lines: PricedLine[];
  subtotalUsdCents: number;
  /** Payment-currency subtotal (sum of entered line totals). */
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  netUsdCents: number;
  discountUsdCents: number;
  warnings: string[];
}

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

/** Whether a canonical decimal rate parses to a value `>= 1`. */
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

/** Price one ticket from DB snapshots (see module doc for the rules). */
export function priceSale(input: {
  lines: PriceLineInput[];
  paymentCurrency: CurrencyCode;
  rate: FxRate | null;
}): PricedSale {
  const { lines, paymentCurrency: currency, rate } = input;

  if (currency === 'USD') {
    if (rate !== null) {
      throw new PricingError('RATE_INVALID', 'USD sales must not carry a rate', { currency });
    }
  } else if (rate === null || !isRateAtLeastOne(rate.unitsPerUsd)) {
    throw new PricingError('RATE_INVALID', 'exchange rate must be a decimal >= 1', {
      currency,
      unitsPerUsd: rate?.unitsPerUsd ?? null,
    });
  }

  const pricedLines: PricedLine[] = [];
  const cumulativeByProduct = new Map<number, number>();
  let subtotalUsdCents = 0;
  let subtotalMinor = 0;

  for (const line of lines) {
    if (!Number.isSafeInteger(line.qty) || line.qty < 1) {
      throw new PricingError('INVALID_QTY', 'qty must be an integer >= 1', {
        productId: line.productId,
      });
    }
    const unitFactor = line.unitFactor ?? 1;
    if (!Number.isSafeInteger(unitFactor) || unitFactor < 1) {
      throw new PricingError('INVALID_LINE', 'unitFactor must be a positive integer', {
        productId: line.productId,
      });
    }
    assertNonNegativeInt(line.unitPriceMinor, 'unitPriceMinor', line.productId);
    assertNonNegativeInt(line.unitCostUsdCents, 'unitCostUsdCents', line.productId);
    assertNonNegativeInt(line.onHand, 'onHand', line.productId);

    const baseQty = line.qty * unitFactor;
    if (!Number.isSafeInteger(baseQty)) {
      throw new PricingError('INVALID_LINE', 'base quantity exceeds the safe integer range', {
        productId: line.productId,
      });
    }
    const unitCostTotalUsd = line.unitCostUsdCents * unitFactor;
    if (!Number.isSafeInteger(unitCostTotalUsd)) {
      throw new PricingError('INVALID_LINE', 'unit cost exceeds the safe integer range', {
        productId: line.productId,
      });
    }

    // 1.5: the entered payment-currency price must beat the converted cost
    // of one full selected unit.
    const unitCostFloorMinor = convertUsdCentsToPaymentMinor(
      unitCostTotalUsd,
      rate,
      currency,
    );
    if (line.unitPriceMinor <= unitCostFloorMinor) {
      throw new PricingError(
        'PRICE_NOT_ABOVE_COST',
        'the sale price must be higher than the unit cost',
        {
          productId: line.productId,
          unitPriceMinor: line.unitPriceMinor,
          unitCostMinor: unitCostFloorMinor,
          unitCostUsdCents: unitCostTotalUsd,
        },
      );
    }

    const cumulativeQty = (cumulativeByProduct.get(line.productId) ?? 0) + baseQty;
    if (cumulativeQty > line.onHand) {
      throw new PricingError('INSUFFICIENT_STOCK', 'quantity on hand is insufficient', {
        productId: line.productId,
      });
    }
    cumulativeByProduct.set(line.productId, cumulativeQty);

    const lineTotalMinor = line.qty * line.unitPriceMinor;
    if (!Number.isSafeInteger(lineTotalMinor)) {
      throw new PricingError('INVALID_LINE', 'line total exceeds the safe integer range', {
        productId: line.productId,
      });
    }
    const grossUsdCents = netUsdCentsFromPaymentMinor(lineTotalMinor, rate, currency);
    const unitPriceUsdCents = netUsdCentsFromPaymentMinor(
      line.unitPriceMinor,
      rate,
      currency,
    );
    const lineCostUsd = baseQty * line.unitCostUsdCents;
    const profitUsdCents = grossUsdCents - lineCostUsd;
    if (
      !Number.isSafeInteger(grossUsdCents) ||
      !Number.isSafeInteger(unitPriceUsdCents) ||
      !Number.isSafeInteger(lineCostUsd) ||
      !Number.isSafeInteger(profitUsdCents)
    ) {
      throw new PricingError('INVALID_LINE', 'line accounting total exceeds the safe integer range', {
        productId: line.productId,
      });
    }

    pricedLines.push({
      productId: line.productId,
      sku: line.sku,
      nameEn: line.nameEn,
      nameAr: line.nameAr,
      unit: line.unit ?? 'piece',
      unitFactor,
      qty: line.qty,
      baseQty,
      unitPriceMinor: line.unitPriceMinor,
      lineTotalMinor,
      unitPriceUsdCents,
      unitCostUsdCents: line.unitCostUsdCents,
      grossUsdCents,
      discountUsdCents: 0,
      netUsdCents: grossUsdCents,
      profitUsdCents,
    });
    subtotalUsdCents += grossUsdCents;
    subtotalMinor += lineTotalMinor;
    if (!Number.isSafeInteger(subtotalUsdCents) || !Number.isSafeInteger(subtotalMinor)) {
      throw new PricingError('INVALID_LINE', 'subtotal exceeds the safe integer range');
    }
  }

  return {
    lines: pricedLines,
    subtotalUsdCents,
    convertedSubtotalMinor: subtotalMinor,
    discountPaymentMinor: 0,
    totalDueMinor: subtotalMinor,
    netUsdCents: subtotalUsdCents,
    discountUsdCents: 0,
    warnings: [],
  };
}

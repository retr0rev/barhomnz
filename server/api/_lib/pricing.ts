/**
 * Server-authoritative sale pricing core (Task 11, 1.5 dual currency +
 * units; 2.0 discount allocation + tax inclusive/exclusive + USD
 * accounting per docs/v2/API.md).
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
 * - Promotions (3.0): the shared engine picks the single best active
 *   promotion per line on the pre-discount gross lines. The manual
 *   invoice-level discount `d = clamp(discountTotalMinor, 0, Σ (gross −
 *   promo))` is allocated across the post-promo bases with
 *   `allocateDiscountByLine` (half-up BigInt, last line absorbs the
 *   remainder, leftovers pass back on clamp); v2 when no promo applies.
 * - Tax per line on `lineNet = gross − promo − manual`: rate = product
 *   override ?? ticket default (basis points); inclusive → `tax =
 *   roundDiv(lineNet × bp, 10000 + bp)`, charged = lineNet; exclusive →
 *   `tax = roundDiv(lineNet × bp, 10000)`, charged = lineNet + tax.
 *   `convertedSubtotalMinor = Σ gross + (inclusive ? 0 : Σ tax)` and
 *   `totalDueMinor = Σ charged` so `total_due = converted_subtotal - discount`
 *   (DB CHECK), where discount = promo + manual.
 * - USD accounting amounts: `unitPriceUsdCents = netUsd(unitPriceMinor)`,
 *   `grossUsd = qty × unitPriceUsdCents`; promo USD per line is
 *   `netUsd(promo minor)` and the manual USD discount is allocated by
 *   largest remainder over the line gross USD weights, then clamped to
 *   each line's gross USD. `net_ex_tax_usd_cents` and legacy profit CHECK
 *   (`profit = net − baseQty × cost`) are unchanged.
 *
 * Money math lives in `shared/money.ts`: exact BigInt/rational arithmetic.
 * With `discountTotalMinor = 0`, `taxRateBp = 0` and `taxInclusive = false`
 * every legacy vector produces the exact pre-2.0 values.
 */
import {
  allocateByLargestRemainder,
  allocateDiscountByLine,
  convertUsdCentsToPaymentMinor,
  netUsdCentsFromPaymentMinor,
} from '../../../shared/money';
import {
  applyPromotions,
  type AppliedPromotion,
  type PromotionRule,
} from '../../../shared/promotions';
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
  /** Per-product tax override in basis points; null/undefined → ticket default. */
  taxRateBp?: number | null;
  /** Product category id (used by category-targeted promotions). */
  categoryId?: number | null;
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
  /** `qty × unitPriceMinor` (gross pre-discount; `sale_items.line_total_minor`). */
  lineTotalMinor: number;
  /** Derived reference price per selected unit in USD cents. */
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  /** `qty × unitPriceUsdCents` (legacy CHECK basis). */
  grossUsdCents: number;
  /** Allocated share of the invoice discount (promo + manual) in USD cents. */
  discountUsdCents: number;
  /** Promotion share of the line discount in payment-currency minor units. */
  promoDiscountMinor: number;
  /** USD-cent value of `promoDiscountMinor`. */
  promoDiscountUsdCents: number;
  /** Applied promotion identity for this line (null when none). */
  promotionId: number | null;
  promotionName: string | null;
  promotionType: string | null;
  /** `grossUsdCents - discountUsdCents` (`sale_items.net_line_total_usd_cents`). */
  netUsdCents: number;
  /** Net line USD total excluding tax. */
  netExTaxUsdCents: number;
  /** `netUsdCents - baseQty × unitCostUsdCents` (legacy profit CHECK). */
  profitUsdCents: number;
  /** Allocated discount share (promo + manual) in payment-currency minor units. */
  allocatedDiscountPaymentMinor: number;
  /** `lineTotalMinor - allocatedDiscountPaymentMinor`. */
  lineNetMinor: number;
  taxRateBp: number;
  /** Tax in payment-currency minor units. */
  taxPaymentMinor: number;
  /** Net charged line total (`lineNetMinor` inclusive, `lineNetMinor + tax` exclusive). */
  chargedMinor: number;
  /** Alias of `chargedMinor` (`sale_items.net_line_total_minor`). */
  netLineTotalMinor: number;
  /** Tax converted back to USD cents. */
  taxUsdCents: number;
}

/** The full priced ticket (USD accounting values + payment-currency due). */
export interface PricedSale {
  lines: PricedLine[];
  subtotalUsdCents: number;
  /** Payment-currency subtotal (gross + exclusive tax). */
  convertedSubtotalMinor: number;
  /** Total discount (promotion + manual) in payment-currency minor units. */
  discountPaymentMinor: number;
  /** Promotion-only share of `discountPaymentMinor`. */
  promoDiscountPaymentMinor: number;
  totalDueMinor: number;
  netUsdCents: number;
  discountUsdCents: number;
  /** Promotion-only share of `discountUsdCents`. */
  promoDiscountUsdCents: number;
  /** Applied promotions aggregated by promotionId ascending. */
  appliedPromotions: AppliedPromotion[];
  taxUsdCents: number;
  taxPaymentMinor: number;
  taxInclusive: boolean;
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

/** Half-up `round(numerator / denominator)` for non-negative integers. */
function roundDivHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (2n * denominator);
}

function assertTaxRateBp(value: number, productId?: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10000) {
    throw new PricingError('INVALID_LINE', 'taxRateBp must be an integer between 0 and 10000', {
      ...(productId === undefined ? {} : { productId }),
      taxRateBp: value,
    });
  }
  return value;
}

/** Price one ticket from DB snapshots (see module doc for the rules). */
export function priceSale(input: {
  lines: PriceLineInput[];
  paymentCurrency: CurrencyCode;
  rate: FxRate | null;
  /** Manual invoice-level discount, clamped to `[0, Σ post-promo bases]`. */
  discountTotalMinor?: number;
  /** Active/known promotion rules; the best single promo applies per line. */
  promotions?: PromotionRule[];
  /** Default tax rate in basis points (settings.tax_rate_bp). */
  taxRateBp?: number;
  /** Whether entered prices include tax (settings.tax_inclusive === '1'). */
  taxInclusive?: boolean;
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

  const taxInclusive = input.taxInclusive === true;
  const defaultTaxBp = assertTaxRateBp(input.taxRateBp ?? 0);

  interface IntermediateLine {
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
    unitPriceUsdCents: number;
    unitCostUsdCents: number;
    grossUsdCents: number;
    baseCostUsdCents: number;
    taxRateBp: number;
    categoryId: number | null;
  }

  const intermediate: IntermediateLine[] = [];
  const cumulativeByProduct = new Map<number, number>();
  let grossTotalMinor = 0;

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
    const taxRateBp =
      line.taxRateBp === null || line.taxRateBp === undefined
        ? defaultTaxBp
        : assertTaxRateBp(line.taxRateBp, line.productId);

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
    const unitPriceUsdCents = netUsdCentsFromPaymentMinor(
      line.unitPriceMinor,
      rate,
      currency,
    );
    const grossUsdCents = line.qty * unitPriceUsdCents;
    const baseCostUsdCents = baseQty * line.unitCostUsdCents;
    if (
      !Number.isSafeInteger(grossUsdCents) ||
      !Number.isSafeInteger(unitPriceUsdCents) ||
      !Number.isSafeInteger(baseCostUsdCents)
    ) {
      throw new PricingError('INVALID_LINE', 'line accounting total exceeds the safe integer range', {
        productId: line.productId,
      });
    }

    grossTotalMinor += lineTotalMinor;
    if (!Number.isSafeInteger(grossTotalMinor)) {
      throw new PricingError('INVALID_LINE', 'subtotal exceeds the safe integer range');
    }

    intermediate.push({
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
      baseCostUsdCents,
      taxRateBp,
      categoryId: line.categoryId ?? null,
    });
  }

  // Promotions are evaluated on the pre-discount gross lines; the best
  // single active promotion per line wins (shared engine, same as client).
  const promoResult = applyPromotions(
    intermediate.map((line) => ({
      productId: line.productId,
      categoryId: line.categoryId,
      qty: line.qty,
      unitPriceMinor: line.unitPriceMinor,
      grossMinor: line.lineTotalMinor,
    })),
    input.promotions ?? [],
    { currency, rate },
  );
  const promoDiscounts = intermediate.map((line, index) => {
    const raw = promoResult.lines[index]?.promoDiscountMinor ?? 0;
    const integer = Number.isSafeInteger(raw) ? raw : 0;
    return Math.min(Math.max(integer, 0), line.lineTotalMinor);
  });
  const totalPromoDiscountMinor = promoDiscounts.reduce((sum, value) => sum + value, 0);

  // Manual discount is clamped to the post-promo bases and allocated across
  // them proportionally (identical to v2 when there are no promotions).
  const baseForManual = intermediate.map(
    (line, index) => line.lineTotalMinor - promoDiscounts[index],
  );
  const manualBaseTotal = baseForManual.reduce((sum, value) => sum + value, 0);
  const rawDiscount = input.discountTotalMinor ?? 0;
  if (!Number.isSafeInteger(rawDiscount)) {
    throw new PricingError('INVALID_LINE', 'discountTotalMinor must be a safe integer');
  }
  const appliedManualDiscount = Math.min(Math.max(rawDiscount, 0), manualBaseTotal);

  const manualAllocations = allocateDiscountByLine(baseForManual, appliedManualDiscount);

  // USD values per line: promo USD = netUsd(promo minor); manual USD allocated
  // by largest remainder over the line gross USD weights (exactly the v2
  // allocation when there are no promotions), then clamped to line gross.
  const lineGrossUsd = intermediate.map((line) => line.grossUsdCents);
  const weightSum = lineGrossUsd.reduce((sum, value) => sum + value, 0);
  const promoUsdAllocations = promoDiscounts.map((value) =>
    netUsdCentsFromPaymentMinor(value, rate, currency),
  );
  const manualUsdTotal = netUsdCentsFromPaymentMinor(
    appliedManualDiscount,
    rate,
    currency,
  );
  const manualUsdAllocations =
    appliedManualDiscount === 0 || weightSum === 0
      ? lineGrossUsd.map(() => 0)
      : allocateByLargestRemainder(lineGrossUsd, manualUsdTotal);

  const pricedLines: PricedLine[] = [];
  let taxPaymentMinorTotal = 0;
  let taxUsdCentsTotal = 0;
  let totalDueMinor = 0;
  let discountPaymentMinorTotal = 0;

  intermediate.forEach((line, index) => {
    const promoDiscountMinor = promoDiscounts[index];
    const manualDiscountMinor = manualAllocations[index];
    const allocatedDiscountPaymentMinor = promoDiscountMinor + manualDiscountMinor;
    const lineNetMinor = line.lineTotalMinor - allocatedDiscountPaymentMinor;
    const taxPaymentMinor = Number(
      taxInclusive
        ? roundDivHalfUp(
            BigInt(lineNetMinor) * BigInt(line.taxRateBp),
            BigInt(10000 + line.taxRateBp),
          )
        : roundDivHalfUp(
            BigInt(lineNetMinor) * BigInt(line.taxRateBp),
            10000n,
          ),
    );
    const chargedMinor = taxInclusive ? lineNetMinor : lineNetMinor + taxPaymentMinor;
    const promoDiscountUsdCents = promoUsdAllocations[index];
    const discountUsdCents = Math.min(
      line.grossUsdCents,
      promoDiscountUsdCents + manualUsdAllocations[index],
    );
    const netUsdCents = line.grossUsdCents - discountUsdCents;
    const taxUsdCents = netUsdCentsFromPaymentMinor(taxPaymentMinor, rate, currency);
    const netExTaxUsdCents = taxInclusive
      ? Math.max(0, netUsdCents - taxUsdCents)
      : netUsdCents;
    const profitUsdCents = netUsdCents - line.baseCostUsdCents;
    const promoLine = promoResult.lines[index];
    if (
      !Number.isSafeInteger(lineNetMinor) ||
      !Number.isSafeInteger(taxPaymentMinor) ||
      !Number.isSafeInteger(chargedMinor) ||
      !Number.isSafeInteger(discountUsdCents) ||
      !Number.isSafeInteger(promoDiscountUsdCents) ||
      !Number.isSafeInteger(netUsdCents) ||
      !Number.isSafeInteger(taxUsdCents) ||
      !Number.isSafeInteger(netExTaxUsdCents) ||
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
      unit: line.unit,
      unitFactor: line.unitFactor,
      qty: line.qty,
      baseQty: line.baseQty,
      unitPriceMinor: line.unitPriceMinor,
      lineTotalMinor: line.lineTotalMinor,
      unitPriceUsdCents: line.unitPriceUsdCents,
      unitCostUsdCents: line.unitCostUsdCents,
      grossUsdCents: line.grossUsdCents,
      discountUsdCents,
      promoDiscountMinor,
      promoDiscountUsdCents,
      promotionId: promoLine?.promotionId ?? null,
      promotionName: promoLine?.promotionName ?? null,
      promotionType: promoLine?.promotionType ?? null,
      netUsdCents,
      netExTaxUsdCents,
      profitUsdCents,
      allocatedDiscountPaymentMinor,
      lineNetMinor,
      taxRateBp: line.taxRateBp,
      taxPaymentMinor,
      chargedMinor,
      netLineTotalMinor: chargedMinor,
      taxUsdCents,
    });
    taxPaymentMinorTotal += taxPaymentMinor;
    taxUsdCentsTotal += taxUsdCents;
    totalDueMinor += chargedMinor;
    discountPaymentMinorTotal += allocatedDiscountPaymentMinor;
  });

  if (
    !Number.isSafeInteger(taxPaymentMinorTotal) ||
    !Number.isSafeInteger(taxUsdCentsTotal) ||
    !Number.isSafeInteger(totalDueMinor) ||
    !Number.isSafeInteger(discountPaymentMinorTotal)
  ) {
    throw new PricingError('INVALID_LINE', 'ticket total exceeds the safe integer range');
  }

  const convertedSubtotalMinor =
    grossTotalMinor + (taxInclusive ? 0 : taxPaymentMinorTotal);
  if (!Number.isSafeInteger(convertedSubtotalMinor)) {
    throw new PricingError('INVALID_LINE', 'subtotal exceeds the safe integer range');
  }
  // The DB CHECK requires total_due = converted_subtotal − discount; both
  // sides are derived from the per-line allocations so they agree exactly.
  const dueFromSubtotal = convertedSubtotalMinor - discountPaymentMinorTotal;
  if (dueFromSubtotal !== totalDueMinor) {
    throw new PricingError('INVALID_LINE', 'discount allocation did not reconcile');
  }

  const subtotalUsdCents = netUsdCentsFromPaymentMinor(
    convertedSubtotalMinor,
    rate,
    currency,
  );
  const discountUsdCents = netUsdCentsFromPaymentMinor(
    discountPaymentMinorTotal,
    rate,
    currency,
  );
  const promoDiscountUsdCents = netUsdCentsFromPaymentMinor(
    totalPromoDiscountMinor,
    rate,
    currency,
  );
  const netUsdCents = subtotalUsdCents - discountUsdCents;
  if (
    !Number.isSafeInteger(subtotalUsdCents) ||
    !Number.isSafeInteger(discountUsdCents) ||
    !Number.isSafeInteger(promoDiscountUsdCents) ||
    !Number.isSafeInteger(netUsdCents)
  ) {
    throw new PricingError('INVALID_LINE', 'subtotal exceeds the safe integer range');
  }

  return {
    lines: pricedLines,
    subtotalUsdCents,
    convertedSubtotalMinor,
    discountPaymentMinor: discountPaymentMinorTotal,
    promoDiscountPaymentMinor: totalPromoDiscountMinor,
    totalDueMinor,
    netUsdCents,
    discountUsdCents,
    promoDiscountUsdCents,
    appliedPromotions: promoResult.appliedPromotions,
    taxUsdCents: taxUsdCentsTotal,
    taxPaymentMinor: taxPaymentMinorTotal,
    taxInclusive,
    warnings: [],
  };
}

/** Input line for direct final-total allocation (no manual unitPriceMinor needed). */
export type FinalTotalLineInput = Omit<PriceLineInput, 'unitPriceMinor'>;

/**
 * Allocate a direct `finalTotalMinor` across lines proportionally by line base
 * cost (falling back to quantity when all costs are zero) so every line stays
 * strictly above its unit cost floor and the exact net total reconciles.
 */
export function allocateFinalTotalToLines(input: {
  lines: FinalTotalLineInput[];
  targetNetMinor: number;
  paymentCurrency: CurrencyCode;
  rate: FxRate | null;
}): { unitPricesMinor: number[]; residualDiscountMinor: number; totalCostMinor: number } {
  const { lines, targetNetMinor, paymentCurrency: currency, rate } = input;
  if (!Number.isSafeInteger(targetNetMinor) || targetNetMinor <= 0) {
    throw new PricingError('INVALID_LINE', 'finalTotalMinor must be a positive safe integer');
  }
  if (lines.length === 0) {
    throw new PricingError('INVALID_LINE', 'at least one line is required');
  }

  const unitFloors: number[] = [];
  const lineCosts: number[] = [];
  let totalCostMinor = 0;

  for (const line of lines) {
    if (!Number.isSafeInteger(line.qty) || line.qty < 1) {
      throw new PricingError('INVALID_QTY', 'qty must be an integer >= 1', {
        productId: line.productId,
      });
    }
    const unitFactor = line.unitFactor ?? 1;
    const unitCostTotalUsd = line.unitCostUsdCents * unitFactor;
    const floor = convertUsdCentsToPaymentMinor(unitCostTotalUsd, rate, currency);
    const lineCost = line.qty * floor;
    if (!Number.isSafeInteger(lineCost)) {
      throw new PricingError('INVALID_LINE', 'line cost exceeds safe integer range', {
        productId: line.productId,
      });
    }
    unitFloors.push(floor);
    lineCosts.push(lineCost);
    totalCostMinor += lineCost;
  }

  if (targetNetMinor <= totalCostMinor) {
    throw new PricingError(
      'PRICE_NOT_ABOVE_COST',
      'final total must be higher than total cost',
      {
        finalTotalMinor: targetNetMinor,
        totalCostMinor,
      },
    );
  }

  const weights = lineCosts.map((cost, idx) => (cost > 0 ? cost : lines[idx].qty));
  const targetLines = allocateByLargestRemainder(weights, targetNetMinor);

  const unitPricesMinor: number[] = [];
  let grossTotal = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const qty = lines[i].qty;
    const minUnit = unitFloors[i] + 1;
    const allocatedUnit = Math.ceil(targetLines[i] / qty);
    const unitPrice = Math.max(minUnit, allocatedUnit);
    unitPricesMinor.push(unitPrice);
    grossTotal += qty * unitPrice;
  }

  const residualDiscountMinor = Math.max(0, grossTotal - targetNetMinor);
  return { unitPricesMinor, residualDiscountMinor, totalCostMinor };
}

/**
 * Price a ticket where the cashier specifies the final customer-facing total
 * (`finalTotalMinor`) directly, regardless of individual catalog item prices.
 */
export function priceSaleWithFinalTotal(input: {
  lines: FinalTotalLineInput[];
  finalTotalMinor: number;
  paymentCurrency: CurrencyCode;
  rate: FxRate | null;
  taxRateBp?: number;
  taxInclusive?: boolean;
}): PricedSale {
  const defaultTaxBp = assertTaxRateBp(input.taxRateBp ?? 0);
  const taxInclusive = input.taxInclusive === true;
  const lineTaxBps = input.lines.map((line) =>
    line.taxRateBp === null || line.taxRateBp === undefined
      ? defaultTaxBp
      : assertTaxRateBp(line.taxRateBp, line.productId),
  );
  const hasExclusiveTax = !taxInclusive && lineTaxBps.some((bp) => bp > 0);

  const runForTargetNet = (targetNetMinor: number): PricedSale => {
    const { unitPricesMinor, residualDiscountMinor } = allocateFinalTotalToLines({
      lines: input.lines,
      targetNetMinor,
      paymentCurrency: input.paymentCurrency,
      rate: input.rate,
    });
    return priceSale({
      lines: input.lines.map((line, index) => ({
        ...line,
        unitPriceMinor: unitPricesMinor[index],
      })),
      paymentCurrency: input.paymentCurrency,
      rate: input.rate,
      discountTotalMinor: residualDiscountMinor,
      promotions: [],
      taxRateBp: defaultTaxBp,
      taxInclusive,
    });
  };

  if (!hasExclusiveTax) {
    return runForTargetNet(input.finalTotalMinor);
  }

  // Exclusive tax: estimate pre-tax net target and probe +/- 2 minor units so
  // totalDueMinor matches finalTotalMinor exactly (or within integer rounding).
  const avgBp = Math.round(
    lineTaxBps.reduce((sum, bp) => sum + bp, 0) / Math.max(1, lineTaxBps.length),
  );
  const guess = Math.max(
    1,
    Math.round((input.finalTotalMinor * 10000) / (10000 + avgBp)),
  );
  let best: PricedSale | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const offset of [0, -1, 1, -2, 2]) {
    const candidateTarget = guess + offset;
    if (candidateTarget <= 0) continue;
    try {
      const candidate = runForTargetNet(candidateTarget);
      const diff = Math.abs(candidate.totalDueMinor - input.finalTotalMinor);
      if (diff === 0) return candidate;
      if (diff < bestDiff) {
        best = candidate;
        bestDiff = diff;
      }
    } catch (err) {
      if (offset === 0 && best === null) throw err;
    }
  }
  if (best) return best;
  return runForTargetNet(guess);
}


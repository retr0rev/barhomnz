/**
 * Pure money/FX helpers (Task 2, spec §7).
 *
 * No float money math anywhere: rates arrive as canonical decimal TEXT
 * and are parsed into a scaled BigInt rational; every conversion is
 * exact integer arithmetic with half-up rounding applied once at the end.
 *
 * - `payment_minor = roundHalfUp(usd_cents × units_per_usd × 10^(minor_digits − 2))`
 * - `net_usd_cents = roundHalfUp(total_due_payment × 10^(2 − minor_digits) / units_per_usd)`
 *
 * Half-up is on magnitude (a negative half rounds away from zero), so
 * refund reversals of a positive amount negate exactly. Inputs must be
 * safe integers — anything else throws instead of silently losing cents.
 */
import { MINOR_DIGITS, type CurrencyCode, type FxRate } from './types';

/** Scaled-integer form of a decimal rate string: `numerator / 10^scale`. */
interface ScaledDecimal {
  numerator: bigint;
  scale: number;
}

const RATE_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Parse a canonical decimal TEXT rate (e.g. `"38.50"`, `"14500"`) into a
 * scaled BigInt. Throws on malformed or non-positive rates — a zero rate
 * would make the inverse conversion a division by zero.
 */
function parseRate(unitsPerUsd: string): ScaledDecimal {
  const text = unitsPerUsd.trim();
  if (!RATE_PATTERN.test(text)) {
    throw new TypeError(`Invalid unitsPerUsd decimal string: "${unitsPerUsd}"`);
  }
  const dot = text.indexOf('.');
  const intPart = dot === -1 ? text : text.slice(0, dot);
  const fracPart = dot === -1 ? '' : text.slice(dot + 1);
  const numerator = BigInt(`${intPart}${fracPart}` || '0');
  if (numerator <= 0n) {
    throw new RangeError(`unitsPerUsd must be positive: "${unitsPerUsd}"`);
  }
  return { numerator, scale: fracPart.length };
}

/**
 * Resolve the rate for a conversion, enforcing the spec invariant that a
 * null rate is valid iff the currency is USD, and that a supplied rate is
 * for the requested currency. Throws otherwise (never reuse a stale or
 * mismatched rate silently).
 */
function rateFor(rate: FxRate | null, currency: CurrencyCode): ScaledDecimal | null {
  if (currency === 'USD') {
    if (rate !== null) {
      throw new Error('USD conversions require a null rate');
    }
    return null;
  }
  if (rate === null) {
    throw new Error(`Missing FX rate for currency ${currency}`);
  }
  if (rate.currency !== currency) {
    throw new Error(
      `FX rate currency ${rate.currency} does not match payment currency ${currency}`,
    );
  }
  return parseRate(rate.unitsPerUsd);
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer, got ${value}`);
  }
}

function toSafeNumber(value: bigint, name: string): number {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (value > max || value < -max) {
    throw new RangeError(`${name} exceeds the safe integer range: ${value}`);
  }
  return Number(value);
}

/**
 * `roundHalfUp(numerator / denominator)` for `denominator > 0`, computed
 * on magnitude: fractions of exactly one half round up (away from zero).
 */
function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  const sign = numerator < 0n ? -1n : 1n;
  const magnitude = numerator < 0n ? -numerator : numerator;
  let quotient = magnitude / denominator;
  const remainder = magnitude % denominator;
  if (remainder * 2n >= denominator) {
    quotient += 1n;
  }
  return sign * quotient;
}

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

/**
 * Convert a USD-cent amount into payment-currency minor units, half-up:
 * `roundHalfUp(usdCents × unitsPerUsd × 10^(minorDigits − 2))`.
 * For USD the rate must be null and the amount passes through unchanged.
 */
export function convertUsdCentsToPaymentMinor(
  usdCents: number,
  rate: FxRate | null,
  currency: CurrencyCode,
): number {
  assertSafeInteger(usdCents, 'usdCents');
  const parsed = rateFor(rate, currency);
  if (parsed === null) {
    return usdCents;
  }
  const exponent = MINOR_DIGITS[currency] - 2;
  let numerator = BigInt(usdCents) * parsed.numerator;
  let denominator = pow10(parsed.scale);
  if (exponent >= 0) {
    numerator *= pow10(exponent);
  } else {
    denominator *= pow10(-exponent);
  }
  return toSafeNumber(roundHalfUpDiv(numerator, denominator), 'payment minor amount');
}

/**
 * Convert a payment-currency minor amount back to canonical USD cents,
 * half-up: `roundHalfUp(paymentMinor × 10^(2 − minorDigits) / unitsPerUsd)`.
 * For USD the rate must be null and the amount passes through unchanged.
 */
export function netUsdCentsFromPaymentMinor(
  paymentMinor: number,
  rate: FxRate | null,
  currency: CurrencyCode,
): number {
  assertSafeInteger(paymentMinor, 'paymentMinor');
  const parsed = rateFor(rate, currency);
  if (parsed === null) {
    return paymentMinor;
  }
  const exponent = 2 - MINOR_DIGITS[currency];
  let numerator = BigInt(paymentMinor) * pow10(parsed.scale);
  let denominator = parsed.numerator;
  if (exponent >= 0) {
    numerator *= pow10(exponent);
  } else {
    denominator *= pow10(-exponent);
  }
  return toSafeNumber(roundHalfUpDiv(numerator, denominator), 'net USD cents');
}

/**
 * Split `total` across lines proportionally to `lineTotals` (all
 * non-negative integers) by largest remainder, so the parts always sum
 * exactly to `total`. Fractional-remainder ties break by lowest index,
 * making the result deterministic for identical inputs.
 *
 * Throws when a nonzero `total` cannot be represented: there are no
 * lines, or every line total is zero (proportions are undefined).
 */
export function allocateByLargestRemainder(lineTotals: number[], total: number): number[] {
  assertSafeInteger(total, 'total');
  if (total < 0) {
    throw new RangeError(`total must be non-negative, got ${total}`);
  }
  lineTotals.forEach((lineTotal, index) => {
    assertSafeInteger(lineTotal, `lineTotals[${index}]`);
    if (lineTotal < 0) {
      throw new RangeError(`lineTotals[${index}] must be non-negative, got ${lineTotal}`);
    }
  });

  if (lineTotals.length === 0) {
    if (total !== 0) {
      throw new RangeError('cannot allocate a nonzero total over zero lines');
    }
    return [];
  }

  const weights = lineTotals.map((lineTotal) => BigInt(lineTotal));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  const totalBig = BigInt(total);
  if (weightSum === 0n) {
    if (totalBig !== 0n) {
      throw new RangeError('cannot allocate a nonzero total over zero line totals');
    }
    return lineTotals.map(() => 0);
  }

  const floors: bigint[] = [];
  const remainders: bigint[] = [];
  let floorSum = 0n;
  for (const weight of weights) {
    const exact = totalBig * weight;
    const floor = exact / weightSum;
    floors.push(floor);
    // All shares share the denominator `weightSum`, so comparing raw
    // remainders compares the fractional parts exactly.
    remainders.push(exact % weightSum);
    floorSum += floor;
  }

  // leftover < number of lines, because each remainder < weightSum.
  const leftover = Number(totalBig - floorSum);
  const order = lineTotals
    .map((_, index) => index)
    .sort((a, b) => {
      if (remainders[a] === remainders[b]) return a - b;
      return remainders[a] > remainders[b] ? -1 : 1;
    });

  const result = floors.map((floor) => Number(floor));
  for (let i = 0; i < leftover; i += 1) {
    result[order[i]] += 1;
  }
  return result;
}

/**
 * Allocate an invoice-level discount across sale lines (Raseed rule).
 *
 * - The discount is clamped to `[0, sum(lineGrossTotals)]`, so a line never
 *   receives more discount than its own gross.
 * - Every line except the last gets `roundHalfUp(d × gross_i / sumGross)`
 *   (BigInt half-up, capped at its own gross and at what is left to assign).
 * - The last line absorbs the remainder; if capping the last line at its own
 *   gross still leaves a remainder, it is passed back to earlier lines with
 *   headroom.
 *
 * The returned shares are exact non-negative integers that sum to the clamped
 * discount. Throws on non-integers or negative inputs (and on a nonzero
 * discount with no lines).
 */
export function allocateDiscountByLine(
  lineGrossTotals: number[],
  discountTotal: number,
): number[] {
  assertSafeInteger(discountTotal, 'discountTotal');
  if (discountTotal < 0) {
    throw new RangeError(`discountTotal must be non-negative, got ${discountTotal}`);
  }
  lineGrossTotals.forEach((lineTotal, index) => {
    assertSafeInteger(lineTotal, `lineGrossTotals[${index}]`);
    if (lineTotal < 0) {
      throw new RangeError(`lineGrossTotals[${index}] must be non-negative, got ${lineTotal}`);
    }
  });

  const lineCount = lineGrossTotals.length;
  if (lineCount === 0) {
    if (discountTotal !== 0) {
      throw new RangeError('cannot allocate a nonzero discount over zero lines');
    }
    return [];
  }

  const grossBig = lineGrossTotals.map((lineTotal) => BigInt(lineTotal));
  const sumGross = grossBig.reduce((sum, lineTotal) => sum + lineTotal, 0n);
  if (sumGross === 0n) {
    return lineGrossTotals.map(() => 0);
  }

  const requested = BigInt(discountTotal);
  const discount = requested > sumGross ? sumGross : requested;
  const result = lineGrossTotals.map(() => 0);
  let remaining = discount;

  for (let index = 0; index < lineCount - 1; index += 1) {
    let share = roundHalfUpDiv(discount * grossBig[index], sumGross);
    if (share > grossBig[index]) share = grossBig[index];
    if (share > remaining) share = remaining;
    result[index] = Number(share);
    remaining -= share;
  }

  const last = remaining > grossBig[lineCount - 1] ? grossBig[lineCount - 1] : remaining;
  remaining -= last;
  for (let index = lineCount - 2; index >= 0 && remaining > 0n; index -= 1) {
    const headroom = grossBig[index] - BigInt(result[index]);
    const add = remaining < headroom ? remaining : headroom;
    result[index] += Number(add);
    remaining -= add;
  }
  result[lineCount - 1] = Number(last);
  return result;
}

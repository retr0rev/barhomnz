/**
 * Shared promotions engine (docs/v3/CONTRACT.md feature 6).
 *
 * Pure arithmetic shared by the server pricing core and the client sale
 * calculator so both pick the same single best promotion per line. Amounts
 * are integer minor units of the payment currency; `amount_off` rules are
 * defined in USD cents and converted at the supplied rate.
 */
import { convertUsdCentsToPaymentMinor } from './money';
import type { CurrencyCode, FxRate } from './types';

export type PromotionType = 'percent_off' | 'amount_off' | 'buy_x_get_y';
export type PromotionTargetType = 'all' | 'product' | 'category';

export interface PromotionRule {
  id: number;
  name: string;
  type: PromotionType;
  targetType: PromotionTargetType;
  productId: number | null;
  categoryId: number | null;
  percentBp: number;
  amountUsdCents: number;
  minQty: number;
  buyQty: number;
  getQty: number;
  active: boolean;
  startsAt: number | null;
  endsAt: number | null;
}

export interface PromotionLineInput {
  productId: number;
  categoryId?: number | null;
  qty: number;
  unitPriceMinor: number;
  grossMinor: number;
}

export interface PromotionLineResult {
  promoDiscountMinor: number;
  promotionId: number | null;
  promotionName: string | null;
  promotionType: string | null;
}

export interface AppliedPromotion {
  promotionId: number;
  name: string;
  type: string;
  discountMinor: number;
}

export interface ApplyPromotionsResult {
  lines: PromotionLineResult[];
  totalPromoDiscountMinor: number;
  appliedPromotions: AppliedPromotion[];
}

function roundDivHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  let quotient = magnitude / denominator;
  const remainder = magnitude % denominator;
  if (remainder * 2n >= denominator) quotient += 1n;
  return negative ? -quotient : quotient;
}

function toSafeNumber(value: bigint, name: string): number {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (value > max || value < -max) {
    throw new RangeError(`${name} exceeds the safe integer range: ${value}`);
  }
  return Number(value);
}

function clampMinor(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const truncated = Math.trunc(value);
  if (truncated <= 0) return 0;
  return Math.min(truncated, max);
}

function toQty(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function conversionRate(currency: CurrencyCode, rate: FxRate | null): FxRate | null {
  // `shared/money` requires a null rate for USD; ignore any stray rate there.
  return currency === 'USD' ? null : rate;
}

/**
 * A promotion is active when flagged active and `nowMs` falls inside its
 * `[startsAt, endsAt]` window (either bound null = open).
 */
export function isPromotionActiveNow(p: PromotionRule, nowMs: number = Date.now()): boolean {
  if (!p || p.active !== true) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (p.startsAt !== null && p.startsAt !== undefined && now < p.startsAt) return false;
  if (p.endsAt !== null && p.endsAt !== undefined && now > p.endsAt) return false;
  return true;
}

function matchesTarget(p: PromotionRule, line: PromotionLineInput): boolean {
  if (p.targetType === 'all') return true;
  if (p.targetType === 'product') {
    return p.productId !== null && p.productId !== undefined && line.productId === p.productId;
  }
  if (p.targetType === 'category') {
    return (
      p.categoryId !== null &&
      p.categoryId !== undefined &&
      line.categoryId !== null &&
      line.categoryId !== undefined &&
      line.categoryId === p.categoryId
    );
  }
  return false;
}

function discountFor(
  p: PromotionRule,
  line: PromotionLineInput,
  grossMinor: number,
  qty: number,
  opts: { currency: CurrencyCode; rate: FxRate | null },
): number {
  if (p.type === 'percent_off') {
    const minQty = p.minQty > 0 ? p.minQty : 1;
    if (qty < minQty || p.percentBp <= 0) return 0;
    const raw = roundDivHalfUp(BigInt(grossMinor) * BigInt(p.percentBp), 10000n);
    return clampMinor(toSafeNumber(raw, 'percent discount'), grossMinor);
  }
  if (p.type === 'amount_off') {
    const minQty = p.minQty > 0 ? p.minQty : 1;
    if (qty < minQty || p.amountUsdCents <= 0) return 0;
    const perUnit = convertUsdCentsToPaymentMinor(
      p.amountUsdCents,
      conversionRate(opts.currency, opts.rate),
      opts.currency,
    );
    if (perUnit <= 0) return 0;
    const total = toSafeNumber(BigInt(perUnit) * BigInt(qty), 'amount discount');
    return clampMinor(total, grossMinor);
  }
  if (p.type === 'buy_x_get_y') {
    const buyQty = p.buyQty > 0 ? Math.trunc(p.buyQty) : 1;
    const getQty = p.getQty > 0 ? Math.trunc(p.getQty) : 1;
    const group = buyQty + getQty;
    const free = Math.floor(qty / group) * getQty;
    if (free <= 0) return 0;
    const unitPrice = Number.isFinite(line.unitPriceMinor)
      ? Math.max(0, Math.trunc(line.unitPriceMinor))
      : 0;
    if (unitPrice <= 0) return 0;
    const total = toSafeNumber(BigInt(free) * BigInt(unitPrice), 'buy_x_get_y discount');
    return clampMinor(total, grossMinor);
  }
  return 0;
}

/**
 * Apply the best single active promotion to every line (max discount, tie
 * lowest promotion id) and aggregate the applied promotions by promotion id
 * ascending.
 */
export function applyPromotions(
  lines: PromotionLineInput[],
  promotions: PromotionRule[],
  opts: { currency: CurrencyCode; rate: FxRate | null },
): ApplyPromotionsResult {
  const nowMs = Date.now();
  const rules = Array.isArray(promotions) ? promotions : [];
  const active = rules.filter((p) => isPromotionActiveNow(p, nowMs));
  const resultLines: PromotionLineResult[] = [];
  const aggregated = new Map<number, AppliedPromotion>();
  let totalPromoDiscountMinor = 0;

  for (const line of Array.isArray(lines) ? lines : []) {
    const qty = toQty(line.qty);
    const grossMinor = Number.isFinite(line.grossMinor)
      ? Math.max(0, Math.trunc(line.grossMinor))
      : 0;
    let best: { rule: PromotionRule; discount: number } | null = null;
    for (const rule of active) {
      if (!matchesTarget(rule, line)) continue;
      const discount = discountFor(rule, line, grossMinor, qty, opts);
      if (discount <= 0) continue;
      if (
        best === null ||
        discount > best.discount ||
        (discount === best.discount && rule.id < best.rule.id)
      ) {
        best = { rule, discount };
      }
    }
    if (best === null) {
      resultLines.push({
        promoDiscountMinor: 0,
        promotionId: null,
        promotionName: null,
        promotionType: null,
      });
      continue;
    }
    resultLines.push({
      promoDiscountMinor: best.discount,
      promotionId: best.rule.id,
      promotionName: best.rule.name,
      promotionType: best.rule.type,
    });
    totalPromoDiscountMinor += best.discount;
    const existing = aggregated.get(best.rule.id);
    if (existing) {
      existing.discountMinor += best.discount;
    } else {
      aggregated.set(best.rule.id, {
        promotionId: best.rule.id,
        name: best.rule.name,
        type: best.rule.type,
        discountMinor: best.discount,
      });
    }
  }

  const appliedPromotions = Array.from(aggregated.values()).sort(
    (a, b) => a.promotionId - b.promotionId,
  );

  return { lines: resultLines, totalPromoDiscountMinor, appliedPromotions };
}

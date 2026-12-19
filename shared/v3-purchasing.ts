/**
 * Barhomnz 3.0 purchasing payload schemas (Feature 8).
 *
 * Extends the legacy purchase create/update schemas in `./validation` with
 * the optional landed-cost payload and adds the purchase-return (debit note)
 * create input. Naming/helpers mirror `./v2-catalog` and `./validation` so
 * both modules agree on validation rules.
 */
import { z } from 'zod';
import { purchaseCreate, purchaseUpdate } from './validation';

/** Non-negative safe integer (money in cents / quantities / counts). */
const nonNegativeInt = z
  .number()
  .int()
  .nonnegative()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Positive safe integer ids and quantities. */
const positiveInt = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Optional free text: trimmed, may be empty/null/absent (route decides). */
function optionalText(max: number) {
  return z.string().trim().max(max).nullable().optional();
}

/** Idempotency key: required, non-empty after trimming. */
const clientRequestId = z.string().trim().min(1).max(120);

/**
 * Optional landed-cost payload on purchase create/update:
 * `{ amountUsdCents, method?, note? }` (method defaults to `'value'`,
 * note defaults to `null`; omitted means amount 0).
 */
export const landedCostInput = z.object({
  amountUsdCents: nonNegativeInt,
  method: z.enum(['value', 'qty']).optional(),
  note: optionalText(300),
});
export type LandedCostInput = z.infer<typeof landedCostInput>;

/** `POST /api/purchases` — legacy payload + optional landed cost. */
export const purchaseCreateV3 = purchaseCreate.extend({
  landedCost: landedCostInput.optional(),
});
export type PurchaseCreateV3Input = z.infer<typeof purchaseCreateV3>;

/** `PATCH /api/purchases/:id` — legacy payload + optional landed cost. */
export const purchaseUpdateV3 = purchaseUpdate.extend({
  landedCost: landedCostInput.optional(),
});
export type PurchaseUpdateV3Input = z.infer<typeof purchaseUpdateV3>;

/** One returned line of a purchase return (debit note). */
export const purchaseReturnLine = z.object({
  purchaseItemId: positiveInt,
  qty: positiveInt,
  reason: optionalText(120),
});
export type PurchaseReturnLineInput = z.infer<typeof purchaseReturnLine>;

/**
 * `POST /api/purchase-returns` — create a purchase return (debit note).
 * Lines are unique per `purchaseItemId` (enforced by the handler).
 */
export const purchaseReturnCreate = z.object({
  clientRequestId,
  purchaseId: positiveInt,
  lines: z.array(purchaseReturnLine).min(1),
  reason: optionalText(120),
  note: optionalText(500),
});
export type PurchaseReturnCreateInput = z.infer<typeof purchaseReturnCreate>;

/** Optional `productId` query filter for `GET /api/supplier-prices`. */
export const supplierPricesQuery = z.object({
  productId: positiveInt.optional(),
});
export type SupplierPricesQuery = z.infer<typeof supplierPricesQuery>;

/**
 * Barhomnz 2.0 sales/payments/customers schemas (docs/v2/API.md).
 *
 * Kept in its own module so the legacy `saleCreate` / `refundCreate`
 * schemas in `./validation.ts` stay byte-for-byte compatible for older
 * clients while the new handlers accept the additive v2 payloads.
 *
 * The enum tuples are imported from `./validation` (single source of
 * truth); the primitive helpers mirror the ones there because those are
 * module-private by design.
 */
import { z } from 'zod';
import { RETURN_REASONS, type DebtPaymentMethod } from './types';
import {
  ACTIVE_CURRENCY_CODES,
  PAYMENT_METHODS,
  PRODUCT_UNITS,
  REFUND_METHODS,
  SALE_PAYMENT_METHODS,
} from './validation';

/* ------------------------------------------------------------------ */
/* Primitive helpers (mirror shared/validation.ts)                     */
/* ------------------------------------------------------------------ */

/** Integer money / counts that may legitimately be 0. */
const nonNegativeInt = z
  .number()
  .int()
  .nonnegative()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Positive integer ids and quantities. */
const positiveInt = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Idempotency key: required, non-empty after trimming. */
const clientRequestId = z.string().trim().min(1).max(128);

/** Optional idempotency key (debt collection allows omitting it). */
const optionalClientRequestId = z.string().trim().min(1).max(128).optional();

/** Optional free text: trimmed, may be empty/null/absent. */
function optionalText(max: number) {
  return z.string().trim().max(max).nullable().optional();
}

/** Payment term in whole days (0..365, safe integer). */
const paymentTermDays = z
  .number()
  .int()
  .min(0)
  .max(365)
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Optional USD-cent credit limit: absent = untouched, null = no limit. */
const creditLimitUsdCents = nonNegativeInt.nullable().optional();

export const DEBT_PAYMENT_METHODS = [
  'cash',
  'shamcash',
  'card',
  'wallet',
] as const satisfies readonly DebtPaymentMethod[];

/* ------------------------------------------------------------------ */
/* Sales checkout                                                      */
/* ------------------------------------------------------------------ */

/** One tender row of a split-payment checkout. */
export const salePaymentInput = z.object({
  method: z.enum(SALE_PAYMENT_METHODS),
  /**
   * Applied amount for non-cash rows; cash rows carry the **tendered**
   * amount. Required > 0 for cash/shamcash/card/wallet/credit; ignored
   * for points (the route enforces the per-method rule).
   */
  amountMinor: nonNegativeInt.optional(),
  /** Points to redeem (points rows only). */
  points: positiveInt.optional(),
  reference: optionalText(120),
  shamcashReceiptNo: z.string().trim().max(100).nullable().optional(),
  /** v3 cross-currency split row currency (defaults to `paymentCurrency`). */
  currency: z.enum(ACTIVE_CURRENCY_CODES).optional(),
});
export type SalePaymentInput = z.infer<typeof salePaymentInput>;

/** Manager approval (`username` + approval PIN) for cashier overrides. */
export const managerApprovalInput = z.object({
  username: z.string(),
  pin: z.string(),
});
export type ManagerApprovalInput = z.infer<typeof managerApprovalInput>;

/**
 * `POST /api/sales` v2 payload. Backward compatible with the legacy
 * `saleCreate` shape: `paymentMethod` is required only when `payments` is
 * absent.
 */
export const saleCreateV2 = z
  .object({
    clientRequestId,
    lines: z
      .array(
        z.object({
          productId: positiveInt,
          qty: positiveInt,
          unit: z.enum(PRODUCT_UNITS).optional(),
          unitPriceMinor: positiveInt.optional(),
          unitPriceUsdCents: positiveInt.optional(),
        }),
      )
      .min(1),
    /**
     * Optional direct final invoice total in payment-currency minor units.
     * When provided, individual line prices may be omitted and the server
     * allocates the final total proportionally across lines.
     */
    finalTotalMinor: positiveInt.optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    paymentCurrency: z.enum(ACTIVE_CURRENCY_CODES),
    tenderedMinor: nonNegativeInt.nullable().optional(),
    shamcashReceiptNo: z.string().trim().max(100).nullable().optional(),
    acknowledgeDuplicateShamcash: z.boolean().optional(),
    payments: z.array(salePaymentInput).min(1).optional(),
    discountTotalMinor: nonNegativeInt.optional(),
    customerId: positiveInt.nullable().optional(),
    note: optionalText(1000),
    cashier: optionalText(120),
    /** v3: manager approval when a cashier exceeds their discount limit. */
    managerApproval: managerApprovalInput.optional(),
    /**
     * Optional sale-to-purchase contra offset when the customer is also a
     * supplier. `enabled: false` skips automatic offset; `purchaseId` targets
     * a specific unpaid purchase invoice (omitted/null = oldest unpaid first).
     */
    supplierOffset: z
      .object({
        enabled: z.boolean().optional(),
        supplierId: positiveInt.optional(),
        purchaseId: positiveInt.nullable().optional(),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.finalTotalMinor === undefined) {
      data.lines.forEach((line, index) => {
        if (line.unitPriceMinor === undefined && line.unitPriceUsdCents === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['lines', index, 'unitPriceMinor'],
            message: 'unitPriceMinor is required',
          });
        }
      });
    }
    if (data.payments === undefined && data.paymentMethod === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['paymentMethod'],
        message: 'paymentMethod is required unless payments are given',
      });
    }
  });
export type SaleCreateV2Input = z.infer<typeof saleCreateV2>;

/* ------------------------------------------------------------------ */
/* Refunds                                                             */
/* ------------------------------------------------------------------ */

/**
 * `POST /api/sales/:id/refunds` v2 payload. All additions are optional so
 * the legacy shape is accepted unchanged.
 */
export const refundCreateV2 = z.object({
  clientRequestId,
  lines: z
    .array(
      z
        .object({
          saleItemId: positiveInt.optional(),
          productId: positiveInt.optional(),
          qty: positiveInt,
          restock: z.boolean().optional(),
        })
        .refine(
          (line) => line.saleItemId !== undefined || line.productId !== undefined,
          'saleItemId is required',
        ),
    )
    .min(1)
    .optional(),
  reason: z.enum(RETURN_REASONS).optional(),
  note: optionalText(500),
  shamcashSentConfirmed: z.boolean().optional(),
  externalRef: optionalText(100),
  refundMethod: z.enum(REFUND_METHODS).optional(),
  reasonText: optionalText(200),
  restock: z.boolean().optional(),
  cashier: optionalText(120),
  /** v3: manager approval when the actor lacks `refunds_manage`. */
  managerApproval: managerApprovalInput.optional(),
});
export type RefundCreateV2Input = z.infer<typeof refundCreateV2>;

/* ------------------------------------------------------------------ */
/* Customers                                                           */
/* ------------------------------------------------------------------ */

/** `POST /api/customers` — name required (table CHECK). */
export const customerCreate = z.object({
  name: z.string().trim().min(1).max(120),
  phone: optionalText(50),
  email: optionalText(160),
  address: optionalText(240),
  notes: optionalText(1000),
  /** v5.0 credit terms & limit (`null` = no limit). */
  creditLimitUsdCents,
  paymentTermDays: paymentTermDays.optional(),
  /** Optional explicit link to a supplier for sale-to-purchase offset. */
  linkedSupplierId: positiveInt.nullable().optional(),
});
export type CustomerCreateInput = z.infer<typeof customerCreate>;

/** `PATCH /api/customers/:id` — partial update of the same fields. */
export const customerUpdate = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  phone: optionalText(50),
  email: optionalText(160),
  address: optionalText(240),
  notes: optionalText(1000),
  creditLimitUsdCents,
  paymentTermDays: paymentTermDays.optional(),
  linkedSupplierId: positiveInt.nullable().optional(),
});
export type CustomerUpdateInput = z.infer<typeof customerUpdate>;

/** `POST /api/customers/:id/collect-debt` payload. */
export const collectDebt = z.object({
  clientRequestId: optionalClientRequestId,
  amountUsdCents: positiveInt,
  method: z.enum(DEBT_PAYMENT_METHODS),
  note: optionalText(500),
});
export type CollectDebtInput = z.infer<typeof collectDebt>;

/**
 * Zod schemas for every API payload (Task 3), shared by the SPA (form
 * checks) and Pages Functions (authoritative validation).
 *
 * Field names align field-for-field with the DTOs in `./types` and the
 * constraints in `migrations/0001_init.sql`:
 *
 * - Money is integer minor units (USD cents / SYP whole pounds; legacy TL
 *   minor units still parse for historical rows), always `>= 0` and a safe integer — never floats.
 * - Quantities are positive safe integers.
 * - `unitsPerUsd` is a canonical decimal TEXT string (regex + positive),
 *   matching the parser in `./money`.
 * - `clientRequestId` (non-empty, trimmed) is required on
 *   `saleCreate`, `purchaseCreate`, `refundCreate` and
 *   `adjustmentCreate` — the idempotency key every financial/stock POST
 *   carries.
 * - `shamcashReceiptNo` is intentionally only *permissive* here
 *   (trimmed string or null, may be omitted/empty): the sale route
 *   (Task 11) enforces "required iff paymentMethod is shamcash".
 *   Likewise `refundCreate.shamcashSentConfirmed` stays optional here;
 *   the refunds route (Task 14) enforces it per original method.
 *
 * `parseBody` contract (documented builder choice): it NEVER throws
 * for malformed JSON or validation failures. It resolves to a
 * discriminated union — `{ ok: true, data }` on success, or
 * `{ ok: false, error, response }` where `response` is a ready-to-return
 * `400 VALIDATION_ERROR` envelope response and `error.details` is the
 * Zod issues array (`[{ path, message, code, ... }]`; a single-element
 * path-less issue for malformed JSON). Handlers do:
 *
 * ```ts
 * const parsed = await parseBody(saleCreate, request);
 * if (!parsed.ok) return parsed.response;
 * const data = parsed.data;
 * ```
 */
import { z } from 'zod';
import { RETURN_REASONS } from './types';
import type {
  AdjustmentReason,
  CurrencyCode,
  ErrorEnvelope,
  ExpenseCategory,
  FxRate,
  PaymentMethod,
  ProductUnit,
  RefundMethod,
  SalePaymentMethod,
} from './types';

/* ------------------------------------------------------------------ */
/* Enum tuples mirroring shared/types.ts (single source of truth).     */
/* ------------------------------------------------------------------ */

/** Legacy read set (includes Turkish Lira for historical rows/DTOs). */
export const CURRENCY_CODES = ['USD', 'TL', 'SYP'] as const satisfies readonly CurrencyCode[];
/** Active currencies accepted by every new write/UI selector (TL removed in 4.1). */
export const ACTIVE_CURRENCY_CODES = ['USD', 'SYP'] as const satisfies readonly CurrencyCode[];
export const PAYMENT_METHODS = ['cash', 'shamcash'] as const satisfies readonly PaymentMethod[];
export const SALE_PAYMENT_METHODS = [
  'cash',
  'shamcash',
  'card',
  'wallet',
  'credit',
  'points',
] as const satisfies readonly SalePaymentMethod[];
export const REFUND_METHODS = [
  'cash',
  'shamcash',
  'card',
  'wallet',
  'credit',
] as const satisfies readonly RefundMethod[];
export const ADJUSTMENT_REASONS = [
  'count_correction',
  'damage',
  'loss',
  'return_to_supplier',
  'opening',
  'other',
] as const satisfies readonly (AdjustmentReason | 'opening' | 'other')[];
export const PRODUCT_UNITS = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton'] as const satisfies readonly ProductUnit[];
export const SECONDARY_UNITS = ['dozen', 'set', 'pack', 'carton'] as const;
export const EXPENSE_CATEGORIES = [
  'rent',
  'salaries',
  'utilities',
  'transport',
  'maintenance',
  'supplies',
  'marketing',
  'other',
] as const satisfies readonly ExpenseCategory[];
/** New rates are only published for SYP (TL removed in 4.1). */
export const RATE_CURRENCIES = ['SYP'] as const satisfies readonly FxRate['currency'][];

/* ------------------------------------------------------------------ */
/* Primitive helpers (mirror money.ts / migration CHECK constraints).  */
/* ------------------------------------------------------------------ */

/** Integer money in minor units / counts that may legitimately be 0. */
const nonNegativeInt = z
  .number()
  .int()
  .nonnegative()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Positive integer ids and quantities (`qty > 0` in the schema). */
const positiveInt = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Purchase input VAT rate in basis points (0..10000 = 0%..100%, migration 0021). */
const taxRateBp = z
  .number()
  .int()
  .min(0)
  .max(10000)
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Same decimal grammar as `parseRate` in ./money (canonical TEXT rate). */
const DECIMAL_STRING_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Decimal-string rate that is also strictly positive (`"0"`, `"0.0"` fail). */
const positiveDecimalString = z
  .string()
  .trim()
  .regex(DECIMAL_STRING_PATTERN, 'must be a decimal string')
  .refine((value) => /[1-9]/.test(value), 'must be positive');

/** `YYYY-MM-DD` that is a real calendar date (business dates / effective dates). */
function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const businessDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine(isCalendarDate, 'must be a valid calendar date');

/** Idempotency key: required, non-empty after trimming. */
const clientRequestId = z.string().trim().min(1).max(128);

/** Optional free text: trimmed, may be empty/null/absent (route decides). */
function optionalText(max: number) {
  return z.string().trim().max(max).nullable().optional();
}

/**
 * Active-currency minor amounts for new writes (floats / drawer counts).
 * `TL` is accepted only as a legacy zero so older clients still validate;
 * any non-zero TL value is rejected.
 */
const currencyMinorRecord = z.object({
  USD: nonNegativeInt,
  TL: z.literal(0).optional(),
  SYP: nonNegativeInt,
});

/** Categories and products require at least one localized name (spec §6). */
function requireNamePair(
  data: { nameEn?: string | null; nameAr?: string | null },
  ctx: z.RefinementCtx,
): void {
  if (!data.nameEn?.trim() && !data.nameAr?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'at least one of nameEn/nameAr is required',
      path: ['nameEn'],
    });
  }
}

/* ------------------------------------------------------------------ */
/* Create/payload schemas (camelCase DTO names from shared/types.ts).  */
/* ------------------------------------------------------------------ */

/** `POST /api/categories` — at least one of nameEn/nameAr (spec §6 CHECK). */
export const categoryCreate = z
  .object({
    nameEn: optionalText(120),
    nameAr: optionalText(120),
    active: z.boolean().optional(),
  })
  .superRefine(requireNamePair);
export type CategoryCreateInput = z.infer<typeof categoryCreate>;

/**
 * `POST /api/products` — mirrors the `products` table. `onHand` is the
 * optional opening-stock quantity (spec §11 builder call); the route
 * records it as a `count_correction` adjustment movement.
 */
export const productCreate = z
  .object({
    /** Blank/omitted → the server assigns the next `A-0001` code. */
    sku: z.string().trim().max(64).optional(),
    nameEn: optionalText(200),
    nameAr: optionalText(200),
    categoryId: positiveInt.nullable().optional(),
    costUsdCents: nonNegativeInt,
    /** Reference weight in grams; only meaningful when `unit` is `kg`. */
    weightGrams: nonNegativeInt.nullable().optional(),
    onHand: nonNegativeInt.optional(),
    binLabel: optionalText(64),
    reorderPoint: nonNegativeInt.optional(),
    unit: z.enum(PRODUCT_UNITS).optional(),
    unitFactors: z
      .object({
        dozen: positiveInt.optional(),
        set: positiveInt.optional(),
        pack: positiveInt.optional(),
        carton: positiveInt.optional(),
      })
      .strict()
      .optional(),
    active: z.boolean().optional(),
  })
  .superRefine(requireNamePair);
export type ProductCreateInput = z.infer<typeof productCreate>;

/** `POST /api/suppliers` — `name` required non-empty (table CHECK). */
export const supplierCreate = z.object({
  name: z.string().trim().min(1).max(200),
  phone: optionalText(50),
  notes: optionalText(1000),
  active: z.boolean().optional(),
});
export type SupplierCreateInput = z.infer<typeof supplierCreate>;

/** One purchase line (shared by create and full-state edit). */
const purchaseLine = z.object({
  productId: positiveInt,
  qty: positiveInt,
  unit: z.enum(PRODUCT_UNITS).optional(),
  unitCostUsdCents: nonNegativeInt,
});

/**
 * `POST /api/purchases` — Task 8 payload; `receivedDate` optional.
 * v5.0: optional `taxRateBp` (0..10000 basis points, omitted = 0 = no tax).
 */
export const purchaseCreate = z.object({
  clientRequestId,
  supplierId: positiveInt,
  invoiceRef: optionalText(100),
  note: optionalText(1000),
  receivedDate: businessDate.optional(),
  lines: z.array(purchaseLine).min(1),
  taxRateBp: taxRateBp.optional(),
});
export type PurchaseCreateInput = z.infer<typeof purchaseCreate>;

/** `PATCH /api/purchases/:id` — full target state edit (1.4). */
export const purchaseUpdate = z.object({
  clientRequestId,
  supplierId: positiveInt,
  invoiceRef: optionalText(100),
  note: optionalText(1000),
  receivedDate: businessDate.optional(),
  lines: z.array(purchaseLine).min(1),
  taxRateBp: taxRateBp.optional(),
});
export type PurchaseUpdateInput = z.infer<typeof purchaseUpdate>;

/** `DELETE /api/purchases/:id` body (1.4). */
export const purchaseDelete = z.object({
  clientRequestId,
});
export type PurchaseDeleteInput = z.infer<typeof purchaseDelete>;

/** `POST /api/supplier-payments` — payment voucher against one purchase. */
export const supplierPaymentCreate = z.object({
  clientRequestId,
  purchaseId: positiveInt,
  amountUsdCents: positiveInt,
  method: z.enum(PAYMENT_METHODS),
  reference: optionalText(100),
  note: optionalText(1000),
});
export type SupplierPaymentCreateInput = z.infer<typeof supplierPaymentCreate>;

/**
 * `POST /api/import/opening` — bulk opening stock ("فواتير أول المدة").
 *
 * One row per product line, exactly as pasted from a spreadsheet. Rows are
 * grouped by `supplier`, and each group posts one ordinary purchase receipt,
 * so stock, cost and the ledger stay on the same path as manual receiving.
 * `sku` is optional: a row without one always creates a new product.
 */
export const openingImportRow = z
  .object({
    supplier: z.string().trim().min(1).max(200),
    category: optionalText(120),
    sku: optionalText(64),
    nameAr: optionalText(200),
    nameEn: optionalText(200),
    unit: z.enum(PRODUCT_UNITS).optional(),
    qty: positiveInt,
    unitCostUsdCents: nonNegativeInt,
  })
  .superRefine(requireNamePair);

export const openingImportCreate = z.object({
  clientRequestId,
  invoiceRef: optionalText(100),
  note: optionalText(1000),
  rows: z.array(openingImportRow).min(1).max(2000),
});
export type OpeningImportInput = z.infer<typeof openingImportCreate>;

/** `POST /api/rates` — append a revision; USD has no rate row. */
export const rateCreate = z.object({
  currency: z.enum(RATE_CURRENCIES),
  effectiveDate: businessDate,
  unitsPerUsd: positiveDecimalString,
});
export type RateCreateInput = z.infer<typeof rateCreate>;

/** `POST /api/shifts/open` — ShiftOpenDto: explicit float per currency. */
export const shiftOpen = z.object({
  floats: currencyMinorRecord,
  businessDate: businessDate.optional(),
});
export type ShiftOpenInput = z.infer<typeof shiftOpen>;

/** `POST /api/shifts/:id/close` — ShiftCloseDto: full physical counts. */
export const shiftClose = z.object({
  countedCash: currencyMinorRecord,
  countedShamCash: currencyMinorRecord,
  notes: optionalText(1000),
});
export type ShiftCloseInput = z.infer<typeof shiftClose>;

/**
 * `POST /api/sales` — SaleRequest field-for-field (including
 * `tenderedMinor` / `shamcashReceiptNo` nullable optionals). Per-method
 * ShamCash rules are enforced by the route (Task 11), not here.
 */
export const saleCreate = z.object({
  clientRequestId,
  lines: z
    .array(
      z
        .object({
          productId: positiveInt,
          qty: positiveInt,
          /** Selling unit selected at checkout (1.5); defaults to product.unit. */
          unit: z.enum(PRODUCT_UNITS).optional(),
          /** Manual price per unit in payment-currency minor units (1.5). */
          unitPriceMinor: positiveInt.optional(),
          /** Legacy alias (USD cents) accepted for older clients. */
          unitPriceUsdCents: positiveInt.optional(),
        })
        .refine(
          (line) => line.unitPriceMinor !== undefined || line.unitPriceUsdCents !== undefined,
          'unitPriceMinor is required',
        ),
    )
    .min(1),
  paymentMethod: z.enum(PAYMENT_METHODS),
  paymentCurrency: z.enum(ACTIVE_CURRENCY_CODES),
  tenderedMinor: nonNegativeInt.nullable().optional(),
  shamcashReceiptNo: z.string().trim().max(100).nullable().optional(),
  acknowledgeDuplicateShamcash: z.boolean().optional(),
});
export type SaleCreateInput = z.infer<typeof saleCreate>;

/**
 * `POST /api/sales/:id/refunds` — Task 14 payload, extended in 1.4 for
 * partial returns. Omitted `lines` keeps the legacy full-remaining return.
 */
export const refundCreate = z.object({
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
});
export type RefundCreateInput = z.infer<typeof refundCreate>;

/**
 * `POST /api/expenses` — one drawer expense in the entered currency (1.5).
 * Non-USD amounts are converted at that day's pinned rate server-side.
 */
export const expenseCreate = z.object({
  clientRequestId,
  category: z.enum(EXPENSE_CATEGORIES),
  amountMinor: positiveInt,
  currency: z.enum(ACTIVE_CURRENCY_CODES),
  paymentMethod: z.enum(PAYMENT_METHODS),
  note: optionalText(500),
});
export type ExpenseCreateInput = z.infer<typeof expenseCreate>;

/** `DELETE /api/expenses/:id` — soft void with its own idempotency key. */
export const expenseVoid = z.object({
  clientRequestId,
  reason: optionalText(200),
});
export type ExpenseVoidInput = z.infer<typeof expenseVoid>;

/** `POST /api/products/:id/adjust` — Task 7 payload; reason is mandatory (C16). */
export const adjustmentCreate = z.object({
  clientRequestId,
  delta: z
    .number()
    .int()
    .refine(
      (value) => Number.isSafeInteger(value) && value !== 0,
      'delta must be a non-zero safe integer',
    ),
  reason: z.enum(ADJUSTMENT_REASONS),
  note: optionalText(1000),
});
export type AdjustmentCreateInput = z.infer<typeof adjustmentCreate>;

/* ------------------------------------------------------------------ */
/* Body parsing helper (see module doc for the never-throws contract). */
/* ------------------------------------------------------------------ */

export type ParseBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ErrorEnvelope; response: Response };

function validationFailure(
  message: string,
  details: unknown,
): Extract<ParseBodyResult<never>, { ok: false }> {
  const error: ErrorEnvelope = {
    error: { code: 'VALIDATION_ERROR', message, details },
  };
  return {
    ok: false,
    error,
    response: new Response(JSON.stringify(error), {
      status: 400,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    }),
  };
}

/**
 * Parse + validate a JSON request body against `schema`. Never throws
 * for malformed JSON or validation failures — see the module doc for
 * the `{ ok: true, data } | { ok: false, error, response }` contract.
 */

/** Hard cap on mutation request bodies (1 MiB). POS payloads are tiny;
 * anything larger is abuse or a bug, and is rejected pre-validation. */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

export async function parseBody<T>(
  schema: z.ZodType<T>,
  request: Request,
): Promise<ParseBodyResult<T>> {
  const contentLength = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
    return validationFailure('Request body is too large', [
      { path: [], message: 'Request body is too large' },
    ]);
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return validationFailure('Request body must be valid JSON', [
      { path: [], message: 'Request body must be valid JSON' },
    ]);
  }
  if (new TextEncoder().encode(rawBody).length > MAX_REQUEST_BODY_BYTES) {
    return validationFailure('Request body is too large', [
      { path: [], message: 'Request body is too large' },
    ]);
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch {
    return validationFailure('Request body must be valid JSON', [
      { path: [], message: 'Request body must be valid JSON' },
    ]);
  }

  const parsed = schema.safeParse(body);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }
  return validationFailure('Validation failed', parsed.error.issues);
}

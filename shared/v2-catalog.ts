/**
 * Barhomnz 2.0 catalog / inventory / purchasing payload schemas.
 *
 * These extend the legacy schemas in `./validation` with the additive v2
 * fields (product barcode/pricing/tax, category color/icon/sort, supplier
 * email/address, held carts and purchase orders). Enums and the body limit
 * stay imported from `./validation` so both modules agree.
 */
import { z } from 'zod';
import { ACTIVE_CURRENCY_CODES, PRODUCT_UNITS } from './validation';

/** Integer (may be negative) that stays inside the safe-integer range. */
const safeInt = z
  .number()
  .int()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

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
const clientRequestId = z.string().trim().min(1).max(128);

/** Payment term in whole days (0..365, safe integer). */
const paymentTermDays = z
  .number()
  .int()
  .min(0)
  .max(365)
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Categories and products require at least one localized name. */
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

const hexColor = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'must be a #RRGGBB hex colour');

const unitFactors = z
  .object({
    dozen: positiveInt.optional(),
    set: positiveInt.optional(),
    pack: positiveInt.optional(),
    carton: positiveInt.optional(),
  })
  .strict();

const taxRateBp = z
  .number()
  .int()
  .min(0)
  .max(10000)
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer')
  .nullable()
  .optional();

const barcode = z.string().trim().max(64).nullable().optional();

/**
 * Optional nullable price in minor units (v3 fixed per-currency prices and
 * wholesale price): absent = untouched/omitted, `null` = clear, otherwise a
 * non-negative safe integer.
 */
const nullablePriceMinor = nonNegativeInt.nullable().optional();

/**
 * Turkish Lira fixed price was removed in 4.1. The field is accepted only as
 * `null` (clearing a legacy value) or omitted; any numeric value is rejected.
 */
const retiredTlPriceMinor = z
  .null({ invalid_type_error: 'Turkish Lira fixed price is no longer supported' })
  .optional();

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

/** `POST /api/products` — v2 additive fields (barcode, price, tax...). */
export const productCreateV2 = z
  .object({
    /** Blank/omitted → the server assigns the next `A-0001` code. */
    sku: z.string().trim().max(64).optional(),
    nameEn: optionalText(200),
    nameAr: optionalText(200),
    categoryId: positiveInt.nullable().optional(),
    costUsdCents: nonNegativeInt,
    weightGrams: nonNegativeInt.nullable().optional(),
    onHand: nonNegativeInt.optional(),
    binLabel: optionalText(64),
    reorderPoint: nonNegativeInt.optional(),
    unit: z.enum(PRODUCT_UNITS).optional(),
    unitFactors: unitFactors.optional(),
    active: z.boolean().optional(),
    salePriceUsdCents: nonNegativeInt.optional(),
    wholesalePriceUsdCents: nullablePriceMinor,
    salePriceTlMinor: retiredTlPriceMinor,
    salePriceSypMinor: nullablePriceMinor,
    barcode,
    description: optionalText(1000),
    taxRateBp,
    isFavorite: z.boolean().optional(),
    lowStockThreshold: nonNegativeInt.nullable().optional(),
  })
  .superRefine(requireNamePair);
export type ProductCreateV2Input = z.infer<typeof productCreateV2>;

/** `PATCH /api/products/:id` — partial fields (never `onHand`). */
export const productPatchV2 = z.object({
  sku: z.string().trim().min(1).max(64).optional(),
  nameEn: optionalText(200),
  nameAr: optionalText(200),
  categoryId: positiveInt.nullable().optional(),
  costUsdCents: nonNegativeInt.optional(),
  weightGrams: nonNegativeInt.nullable().optional(),
  binLabel: optionalText(64),
  reorderPoint: nonNegativeInt.optional(),
  unit: z.enum(PRODUCT_UNITS).optional(),
  unitFactors: unitFactors.optional(),
  active: z.boolean().optional(),
  salePriceUsdCents: nonNegativeInt.optional(),
  wholesalePriceUsdCents: nullablePriceMinor,
  salePriceTlMinor: retiredTlPriceMinor,
  salePriceSypMinor: nullablePriceMinor,
  barcode,
  description: optionalText(1000),
  taxRateBp,
  isFavorite: z.boolean().optional(),
  lowStockThreshold: nonNegativeInt.nullable().optional(),
});
export type ProductPatchV2Input = z.infer<typeof productPatchV2>;

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */

/** `POST /api/categories` — v2 color/icon/sortOrder additions, v4.1 parent. */
export const categoryCreateV2 = z
  .object({
    nameEn: optionalText(120),
    nameAr: optionalText(120),
    active: z.boolean().optional(),
    color: hexColor.optional(),
    icon: z.string().trim().max(40).optional(),
    sortOrder: safeInt.optional(),
    /** Optional parent category for the item tree (v4.1). */
    parentId: positiveInt.nullable().optional(),
  })
  .superRefine(requireNamePair);
export type CategoryCreateV2Input = z.infer<typeof categoryCreateV2>;

/** `PATCH /api/categories/:id` — partial update. */
export const categoryPatchV2 = z.object({
  nameEn: optionalText(120),
  nameAr: optionalText(120),
  active: z.boolean().optional(),
  color: hexColor.optional(),
  icon: z.string().trim().max(40).optional(),
  sortOrder: safeInt.optional(),
  /** `null` detaches from the parent; absent leaves it untouched. */
  parentId: positiveInt.nullable().optional(),
});
export type CategoryPatchV2Input = z.infer<typeof categoryPatchV2>;

/* ------------------------------------------------------------------ */
/* Suppliers                                                           */
/* ------------------------------------------------------------------ */

/** `POST /api/suppliers` — v2 email/address additions. */
export const supplierCreateV2 = z.object({
  name: z.string().trim().min(1).max(200),
  phone: optionalText(50),
  notes: optionalText(1000),
  active: z.boolean().optional(),
  email: optionalText(160),
  address: optionalText(240),
  /** v5.0 payment term in days (0..365). */
  paymentTermDays: paymentTermDays.optional(),
});
export type SupplierCreateV2Input = z.infer<typeof supplierCreateV2>;

/** `PATCH /api/suppliers/:id` — partial update. */
export const supplierPatchV2 = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  phone: optionalText(50),
  notes: optionalText(1000),
  active: z.boolean().optional(),
  email: optionalText(160),
  address: optionalText(240),
  paymentTermDays: paymentTermDays.optional(),
});
export type SupplierPatchV2Input = z.infer<typeof supplierPatchV2>;

/* ------------------------------------------------------------------ */
/* Held carts                                                          */
/* ------------------------------------------------------------------ */

/** `POST /api/held-carts` — one parked POS cart. */
export const heldCartCreate = z.object({
  label: z.string().trim().min(1).max(120),
  customerId: positiveInt.nullable().optional(),
  payload: z.string().max(20000),
  totalMinor: nonNegativeInt,
  currency: z.enum(ACTIVE_CURRENCY_CODES),
  itemCount: nonNegativeInt,
});
export type HeldCartCreateInput = z.infer<typeof heldCartCreate>;

/* ------------------------------------------------------------------ */
/* Purchase orders                                                     */
/* ------------------------------------------------------------------ */

const purchaseOrderItem = z.object({
  productId: positiveInt,
  qty: positiveInt,
  unit: z.enum(PRODUCT_UNITS).optional(),
  unitCostUsdCents: nonNegativeInt,
});

/** `POST /api/purchase-orders` — create an order (no stock effect). */
export const purchaseOrderCreate = z.object({
  clientRequestId,
  supplierId: positiveInt,
  /** ISO timestamp or `YYYY-MM-DD`, stored trimmed as given. */
  expectedAt: optionalText(64),
  notes: optionalText(1000),
  items: z.array(purchaseOrderItem).min(1).max(500),
});
export type PurchaseOrderCreateInput = z.infer<typeof purchaseOrderCreate>;

/** `POST /api/purchase-orders/:id/receive` — receive lines (or revise). */
export const purchaseOrderReceive = z.object({
  clientRequestId,
  items: z
    .array(
      z.object({
        purchaseOrderItemId: positiveInt,
        /** `0` lines are ignored; the route rejects an all-zero request. */
        qty: nonNegativeInt,
      }),
    )
    .max(500)
    .optional(),
  note: optionalText(1000),
});
export type PurchaseOrderReceiveInput = z.infer<typeof purchaseOrderReceive>;

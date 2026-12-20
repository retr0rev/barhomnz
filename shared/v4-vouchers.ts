/**
 * Barhomnz 4.1 receipt / payment voucher payload schemas (shared by API
 * handlers and UI).
 *
 * Mirrors the voucher contract:
 * - create: kind (receipt|payment), voucherDate (YYYY-MM-DD), optional party
 *   (`customer`/`supplier` require a partyId; `other`/null carry an optional
 *   free partyName), contraAccountId, method (cash|shamcash|card|wallet),
 *   currency (USD|SYP only), positive integer amountMinor, description,
 *   optional reference / note / clientRequestId.
 * - reverse: optional entryDate and note.
 */
import { z } from 'zod';
import { isRealCalendarDate } from './v4-accounting';

export const VOUCHER_KINDS = ['receipt', 'payment'] as const;
export type VoucherKind = (typeof VOUCHER_KINDS)[number];

export const VOUCHER_METHODS = ['cash', 'shamcash', 'card', 'wallet'] as const;
export type VoucherMethod = (typeof VOUCHER_METHODS)[number];

export const VOUCHER_CURRENCIES = ['USD', 'SYP'] as const;
export type VoucherCurrency = (typeof VOUCHER_CURRENCIES)[number];

export const VOUCHER_PARTY_TYPES = ['customer', 'supplier', 'other'] as const;
export type VoucherPartyType = (typeof VOUCHER_PARTY_TYPES)[number];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Positive safe integer (ids / amounts). */
const positiveInt = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Optional trimmed text: empty string normalizes to null. */
function optionalTrimmedText(max: number) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(max).nullable().optional(),
  );
}

/** Optional idempotency key: null / blank normalizes to undefined. */
const optionalClientRequestId = z.preprocess(
  (value) =>
    value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value,
  z.string().trim().min(1).max(120).optional(),
);

/** Optional `YYYY-MM-DD` date (null / blank normalizes to undefined). */
const optionalCalendarDate = z.preprocess(
  (value) =>
    value === null || (typeof value === 'string' && value.trim() === '')
      ? undefined
      : typeof value === 'string'
        ? value.trim()
        : value,
  z
    .string()
    .regex(DATE_PATTERN, 'must be a YYYY-MM-DD date')
    .refine(isRealCalendarDate, 'must be a real calendar date')
    .nullable()
    .optional(),
);

/** `POST /api/accounting/vouchers` */
export const voucherCreate = z
  .object({
    kind: z.enum(VOUCHER_KINDS),
    voucherDate: z
      .string()
      .trim()
      .regex(DATE_PATTERN, 'must be a YYYY-MM-DD date')
      .refine(isRealCalendarDate, 'must be a real calendar date'),
    partyType: z.enum(VOUCHER_PARTY_TYPES).nullable().optional(),
    partyId: positiveInt.nullable().optional(),
    partyName: optionalTrimmedText(160),
    contraAccountId: positiveInt,
    method: z.enum(VOUCHER_METHODS),
    currency: z.enum(VOUCHER_CURRENCIES),
    amountMinor: positiveInt,
    reference: optionalTrimmedText(200),
    description: z.string().trim().min(1).max(300),
    note: optionalTrimmedText(1000),
    clientRequestId: optionalClientRequestId,
    costCenterId: positiveInt.nullable().optional(),
  })
  .superRefine((voucher, ctx) => {
    const partyType = voucher.partyType ?? null;
    const partyId = voucher.partyId ?? null;
    if (partyType === 'customer' || partyType === 'supplier') {
      if (partyId === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'partyId is required when partyType is customer or supplier',
          path: ['partyId'],
        });
      }
    } else if (partyId !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'partyId is only allowed when partyType is customer or supplier',
        path: ['partyId'],
      });
    }
  });
export type VoucherCreateInput = z.infer<typeof voucherCreate>;

/** `POST /api/accounting/vouchers/:id/reverse` */
export const voucherReverse = z.object({
  entryDate: optionalCalendarDate,
  note: optionalTrimmedText(1000),
});
export type VoucherReverseInput = z.infer<typeof voucherReverse>;

/**
 * Barhomnz 4.0 accounting payload schemas (shared by API handlers and UI).
 *
 * Validation mirrors the API contract:
 * - accountCreate / accountPatch: trimmed code (1..20), bilingual names
 *   (1..120), type enum, optional parent, note (<=300) and active flag.
 * - journalEntryCreate: balanced double-entry payload with at least two
 *   lines; every line carries exactly one positive debit or credit in USD
 *   cents (safe integers). Optional party and currency/amount memo fields
 *   are validated and normalized (a partyName without a partyType defaults
 *   the type to 'other').
 */
import { z } from 'zod';

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const JOURNAL_PARTY_TYPES = ['customer', 'supplier', 'other'] as const;
export type JournalPartyType = (typeof JOURNAL_PARTY_TYPES)[number];

const CURRENCIES = ['USD', 'SYP'] as const;
type JournalCurrency = (typeof CURRENCIES)[number];

/** Non-negative safe integer (money in USD cents / minor units). */
const nonNegativeInt = z
  .number()
  .int()
  .nonnegative()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

/** Positive safe integer (ids / amounts). */
const positiveInt = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value), 'must be a safe integer');

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** True when `value` is a real calendar date in `YYYY-MM-DD` form. */
export function isRealCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/* ------------------------------------------------------------------ */
/* Accounts                                                            */
/* ------------------------------------------------------------------ */

/** `POST /api/accounting/accounts` */
export const accountCreate = z.object({
  code: z.string().trim().min(1).max(20),
  nameAr: z.string().trim().min(1).max(120),
  nameEn: z.string().trim().min(1).max(120),
  type: z.enum(ACCOUNT_TYPES),
  parentId: positiveInt.nullable().optional(),
  note: z.string().trim().max(300).nullable().optional(),
  active: z.boolean().optional(),
});
export type AccountCreateInput = z.infer<typeof accountCreate>;

/** `PATCH /api/accounting/accounts/:id` — partial of the same fields. */
export const accountPatch = z.object({
  code: z.string().trim().min(1).max(20).optional(),
  nameAr: z.string().trim().min(1).max(120).optional(),
  nameEn: z.string().trim().min(1).max(120).optional(),
  type: z.enum(ACCOUNT_TYPES).optional(),
  parentId: positiveInt.nullable().optional(),
  note: z
    .string()
    .trim()
    .max(300)
    .nullable()
    .optional()
    .transform((value) => (value === '' ? null : value)),
  active: z.boolean().optional(),
});
export type AccountPatchInput = z.infer<typeof accountPatch>;

/* ------------------------------------------------------------------ */
/* Journal entries                                                     */
/* ------------------------------------------------------------------ */

type JournalLineCreateOutput = {
  accountId: number;
  debitUsdCents?: number;
  creditUsdCents?: number;
  memo?: string | null;
  partyType?: JournalPartyType | null;
  partyName?: string | null;
  partyId?: number | null;
  currency?: JournalCurrency | null;
  amountMinor?: number | null;
  costCenterId?: number | null;
};

const journalLineCreate = z
  .object({
    accountId: positiveInt,
    debitUsdCents: nonNegativeInt.optional(),
    creditUsdCents: nonNegativeInt.optional(),
    memo: z.string().trim().max(200).nullable().optional(),
    partyType: z.enum(JOURNAL_PARTY_TYPES).nullable().optional(),
    partyName: z.string().trim().max(160).nullable().optional(),
    partyId: positiveInt.nullable().optional(),
    currency: z.enum(CURRENCIES).nullable().optional(),
    amountMinor: nonNegativeInt.nullable().optional(),
    costCenterId: positiveInt.nullable().optional(),
  })
  .superRefine((line, ctx) => {
    const debit = line.debitUsdCents ?? 0;
    const credit = line.creditUsdCents ?? 0;
    const debitPositive = debit > 0;
    const creditPositive = credit > 0;
    if (debitPositive && creditPositive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a line cannot have both debitUsdCents and creditUsdCents',
        path: ['debitUsdCents'],
      });
    } else if (!debitPositive && !creditPositive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'exactly one of debitUsdCents or creditUsdCents must be greater than 0',
        path: ['debitUsdCents'],
      });
    }

    const hasPartyType = line.partyType !== undefined && line.partyType !== null;
    const partyName = typeof line.partyName === 'string' ? line.partyName.trim() : '';
    if (hasPartyType && partyName.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'partyName is required when partyType is set',
        path: ['partyName'],
      });
    }

    const hasCurrency = line.currency !== undefined && line.currency !== null;
    const hasAmountMinor = line.amountMinor !== undefined && line.amountMinor !== null;
    if (hasCurrency !== hasAmountMinor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'currency and amountMinor must be provided together',
        path: [hasCurrency ? 'amountMinor' : 'currency'],
      });
    }
  })
  .transform((line): JournalLineCreateOutput => {
    const out: JournalLineCreateOutput = { accountId: line.accountId };
    if (line.debitUsdCents !== undefined) out.debitUsdCents = line.debitUsdCents;
    if (line.creditUsdCents !== undefined) out.creditUsdCents = line.creditUsdCents;
    if (line.memo !== undefined) {
      out.memo = line.memo === null || line.memo === '' ? null : line.memo;
    }
    if (line.partyId !== undefined) out.partyId = line.partyId;
    if (line.currency !== undefined) out.currency = line.currency;
    if (line.amountMinor !== undefined) out.amountMinor = line.amountMinor;
    if (line.costCenterId !== undefined) out.costCenterId = line.costCenterId;

    const rawPartyName = line.partyName;
    const normalizedName =
      rawPartyName === undefined
        ? undefined
        : rawPartyName === null || rawPartyName.trim() === ''
          ? null
          : rawPartyName.trim();
    if (line.partyType !== undefined || rawPartyName !== undefined) {
      const normalizedType: JournalPartyType | null =
        line.partyType ?? (normalizedName ? 'other' : null);
      out.partyType = normalizedType;
      out.partyName = normalizedName ?? null;
    }
    return out;
  });

/** `POST /api/accounting/journal` — manual balanced double-entry. */
export const journalEntryCreate = z
  .object({
    entryDate: z
      .string()
      .trim()
      .regex(DATE_PATTERN, 'must be a YYYY-MM-DD date')
      .refine(isRealCalendarDate, 'must be a real calendar date'),
    description: z.string().trim().min(1).max(300),
    note: z
      .string()
      .trim()
      .max(1000)
      .nullable()
      .optional()
      .transform((value) => (value === '' ? null : value)),
    lines: z.array(journalLineCreate).min(2, 'at least two lines are required'),
  })
  .superRefine((entry, ctx) => {
    let totalDebit = 0;
    let totalCredit = 0;
    for (const line of entry.lines) {
      totalDebit += line.debitUsdCents ?? 0;
      totalCredit += line.creditUsdCents ?? 0;
    }
    if (
      !Number.isSafeInteger(totalDebit) ||
      !Number.isSafeInteger(totalCredit)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'entry totals exceed the safe integer range',
        path: ['lines'],
      });
      return;
    }
    if (totalDebit !== totalCredit || totalDebit <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'total debit must equal total credit and be greater than zero',
        path: ['lines'],
      });
    }
  });
export type JournalEntryCreateInput = z.infer<typeof journalEntryCreate>;

/* ------------------------------------------------------------------ */
/* Opening entry (Part 5)                                              */
/* ------------------------------------------------------------------ */

const openingLineCreate = z
  .object({
    accountId: positiveInt,
    debitUsdCents: nonNegativeInt.optional(),
    creditUsdCents: nonNegativeInt.optional(),
    memo: z.string().trim().max(200).nullable().optional(),
    partyType: z.enum(JOURNAL_PARTY_TYPES).nullable().optional(),
    partyId: positiveInt.nullable().optional(),
    partyName: z.string().trim().max(160).nullable().optional(),
  })
  .superRefine((line, ctx) => {
    const debit = line.debitUsdCents ?? 0;
    const credit = line.creditUsdCents ?? 0;
    const debitPositive = debit > 0;
    const creditPositive = credit > 0;
    if (debitPositive && creditPositive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a line cannot have both debitUsdCents and creditUsdCents',
        path: ['debitUsdCents'],
      });
    } else if (!debitPositive && !creditPositive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'exactly one of debitUsdCents or creditUsdCents must be greater than 0',
        path: ['debitUsdCents'],
      });
    }

    const partyType = line.partyType ?? null;
    const partyId = line.partyId ?? null;
    const partyName = typeof line.partyName === 'string' ? line.partyName.trim() : '';

    if (partyId !== null && partyType !== 'customer' && partyType !== 'supplier') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'partyId is only allowed when partyType is customer or supplier',
        path: ['partyId'],
      });
    }
    if (partyType !== null && partyId === null && partyName.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'partyName is required when partyType is set without partyId',
        path: ['partyName'],
      });
    }
  });

/** `POST /api/accounting/opening-entry` — manual opening entry. */
export const openingEntryCreate = z
  .object({
    entryDate: z
      .string()
      .trim()
      .regex(DATE_PATTERN, 'must be a YYYY-MM-DD date')
      .refine(isRealCalendarDate, 'must be a real calendar date'),
    description: z.string().trim().max(300).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    lines: z.array(openingLineCreate).min(2, 'at least two lines are required'),
  })
  .superRefine((entry, ctx) => {
    let totalDebit = 0;
    let totalCredit = 0;
    for (const line of entry.lines) {
      totalDebit += line.debitUsdCents ?? 0;
      totalCredit += line.creditUsdCents ?? 0;
    }
    if (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'entry totals exceed the safe integer range',
        path: ['lines'],
      });
      return;
    }
    if (totalDebit !== totalCredit || totalDebit <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'total debit must equal total credit and be greater than zero',
        path: ['lines'],
      });
    }
  });
export type OpeningEntryCreateInput = z.infer<typeof openingEntryCreate>;

/** `POST /api/accounting/opening-entry/:id/reverse` */
export const openingEntryReverse = z.object({
  entryDate: z
    .preprocess(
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
    ),
  note: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(1000).nullable().optional(),
  ),
});
export type OpeningEntryReverseInput = z.infer<typeof openingEntryReverse>;

/* ------------------------------------------------------------------ */
/* Fiscal-year closing (Part 6)                                        */
/* ------------------------------------------------------------------ */

/** Fiscal year number (accepts 1900..9999; numeric strings are coerced). */
export const fiscalYearSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && /^\d{4}$/.test(value.trim())
      ? Number(value.trim())
      : value,
  z.number().int().min(1900).max(9999),
);

/** `POST /api/accounting/closing` */
export const closingCreate = z.object({
  year: fiscalYearSchema,
  to: z.preprocess(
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
  ),
  clientRequestId: z.preprocess(
    (value) =>
      value === null || (typeof value === 'string' && value.trim() === '')
        ? undefined
        : value,
    z.string().trim().min(1).max(120).optional(),
  ),
});
export type ClosingCreateInput = z.infer<typeof closingCreate>;

/** `POST /api/accounting/closing/:id/reverse` */
export const closingReverse = z.object({
  entryDate: z.preprocess(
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
  ),
  note: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(1000).nullable().optional(),
  ),
});
export type ClosingReverseInput = z.infer<typeof closingReverse>;

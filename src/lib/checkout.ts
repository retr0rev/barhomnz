/**
 * Checkout validation helpers (Task 10b) — pure functions only: no fetch,
 * no React. The POS ticket (Pos.tsx) owns the state, this module owns the
 * rules:
 *
 * - `parseMoneyInput` turns a decimal text amount (discount / tendered,
 *   entered in the payment currency, spec C4) into integer minor units.
 * - `validateCheckout` is the ordered gate for the Pay CTA: it returns
 *   the *first* failure code, or `null` when the ticket may be submitted.
 *   The server re-validates everything against the DB (Task 11); this is
 *   only the client-side preview so the cashier never fires a doomed sale.
 * - `saleErrorKey` maps a server `ApiRequestError.code` to the
 *   `checkout.*` i18n suffix the component renders.
 * - `isAmbiguousSaleError` decides whether a failed submit may have
 *   posted server-side (network drop / 5xx / unknown transport). Only
 *   definitive 4xx rejections may unlock the ticket for edits; an
 *   ambiguous failure must be retried with the frozen payload first.
 */
import { MINOR_DIGITS, type CurrencyCode, type FxRate, type PaymentMethod } from '../../shared/types'
import { parseDecimalToMinor } from '../components/ShiftBar'
import { ApiRequestError } from './api'
import { CartError, previewTotals } from './cart'

export type { CurrencyCode, PaymentMethod }

/**
 * Parse a decimal money input into integer minor units of `currency`.
 * Empty text means "nothing entered" → `0`. Otherwise the exact
 * `parseDecimalToMinor` grammar from ShiftBar applies (no floats); its
 * `DecimalParseError` propagates so the caller can branch on `reason`
 * (`'digits'` → too many decimal places, `invalid`/`range` → bad number).
 */
export function parseMoneyInput(text: string, currency: CurrencyCode): number {
  if (text.trim() === '') return 0
  return parseDecimalToMinor(text, MINOR_DIGITS[currency])
}

/** Input for {@link validateCheckout} — the ticket's payment intent. */
export interface ValidateCheckoutInput {
  cartEmpty: boolean
  /**
   * Open-shift state: `true` open, `false` closed, `null` not loaded yet.
   * `false` fails with `NO_OPEN_SHIFT`; `null` fails with `SHIFT_UNKNOWN`
   * so the CTA stays disabled (loading) instead of inviting a doomed sale.
   */
  shiftOpen: boolean | null
  /** Selected payment currency. USD never needs a rate. */
  currency: CurrencyCode
  /** Whether today's rate exists for a non-USD currency. */
  ratePresent: boolean
  /**
   * Discount in payment-currency minor units, or `null` when the text
   * input failed to parse (the caller shows the parse error inline).
   */
  discountMinor: number | null
  /**
   * Cash tendered in payment-currency minor units, or `null` when no
   * tender was entered / the input failed to parse. `null` is allowed —
   * the server then defaults the tender to the amount due.
   */
  tenderedMinor: number | null
  method: PaymentMethod
  shamcashNo: string
  /**
   * Preview total due in payment minor units, or `null` when it cannot
   * be previewed yet (no rate, unparsable discount, discount exceeds).
   */
  totalDueMinor: number | null
  /**
   * Optional preview inputs for the `DISCOUNT_EXCEEDS_SUBTOTAL` check,
   * which runs the real `previewTotals` (Task 10a) and catches its
   * `CartError`. When `convertedSubtotalMinor` is given instead, the
   * check is a plain comparison against it.
   */
  subtotalUsdCents?: number
  rate?: FxRate | null
  convertedSubtotalMinor?: number | null
}

export interface CheckoutValidationFailure {
  code: string
}

/**
 * Ordered checkout gate — returns the first failure, `null` when valid.
 *
 * Order (first failure wins): `EMPTY_CART` → `SHIFT_UNKNOWN` /
 * `NO_OPEN_SHIFT` → `RATE_NOT_SET` → `INVALID_DISCOUNT` →
 * `DISCOUNT_EXCEEDS_SUBTOTAL` → `SHAMCASH_NO_REQUIRED` →
 * `INSUFFICIENT_TENDER`.
 *
 * `DISCOUNT_EXCEEDS_SUBTOTAL` is derived via `previewTotals` when the
 * caller supplied `subtotalUsdCents` (+ `rate` for non-USD sales), or via
 * `convertedSubtotalMinor` when supplied directly; with neither, the
 * check is skipped and the server stays the authority (its 422 maps
 * through {@link saleErrorKey}).
 */
export function validateCheckout(input: ValidateCheckoutInput): CheckoutValidationFailure | null {
  // Tolerate the `paymentMethod` spelling at runtime for call sites that
  // mirror the SaleRequest field name; the typed contract is `method`.
  const method: PaymentMethod =
    input.method ?? (input as { paymentMethod?: PaymentMethod }).paymentMethod ?? 'cash'

  if (input.cartEmpty) return { code: 'EMPTY_CART' }
  if (input.shiftOpen === null) return { code: 'SHIFT_UNKNOWN' }
  if (!input.shiftOpen) return { code: 'NO_OPEN_SHIFT' }
  if (input.currency !== 'USD' && !input.ratePresent) return { code: 'RATE_NOT_SET' }

  const discount = input.discountMinor
  if (discount === null || !Number.isSafeInteger(discount) || discount < 0) {
    return { code: 'INVALID_DISCOUNT' }
  }

  if (
    input.convertedSubtotalMinor !== null &&
    input.convertedSubtotalMinor !== undefined &&
    discount > input.convertedSubtotalMinor
  ) {
    return { code: 'DISCOUNT_EXCEEDS_SUBTOTAL' }
  }
  if (input.subtotalUsdCents !== undefined && (input.currency === 'USD' || input.rate != null)) {
    try {
      previewTotals({
        subtotalUsdCents: input.subtotalUsdCents,
        discountPaymentMinor: discount,
        rate: input.currency === 'USD' ? null : (input.rate ?? null),
        currency: input.currency,
      })
    } catch (error) {
      if (error instanceof CartError) return { code: error.code }
      throw error
    }
  }

  if (method === 'shamcash' && input.shamcashNo.trim() === '') {
    return { code: 'SHAMCASH_NO_REQUIRED' }
  }

  if (
    method === 'cash' &&
    input.tenderedMinor !== null &&
    input.totalDueMinor !== null &&
    input.tenderedMinor < input.totalDueMinor
  ) {
    return { code: 'INSUFFICIENT_TENDER' }
  }

  return null
}

/** `checkout.*` suffixes {@link saleErrorKey} can return. */
export type CheckoutErrorKey =
  | 'errEmptyCart'
  | 'errNoOpenShift'
  | 'errRateNotSet'
  | 'errInsufficientStock'
  | 'errDiscountExceeds'
  | 'errInsufficientTender'
  | 'errZeroTotalShamcash'
  | 'errShamcashRequired'
  | 'errProductNotFound'
  | 'errDuplicateShamcash'
  | 'errValidation'
  | 'errNetwork'
  | 'errGeneric'

const SALE_ERROR_KEYS: Readonly<Record<string, CheckoutErrorKey>> = {
  // Task 11 checkout codes (422/409/400 on POST /api/sales).
  NO_OPEN_SHIFT: 'errNoOpenShift',
  RATE_NOT_SET: 'errRateNotSet',
  INSUFFICIENT_STOCK: 'errInsufficientStock',
  DISCOUNT_EXCEEDS_SUBTOTAL: 'errDiscountExceeds',
  INSUFFICIENT_TENDER: 'errInsufficientTender',
  ZERO_TOTAL_SHAMCASH: 'errZeroTotalShamcash',
  SHAMCASH_NO_REQUIRED: 'errShamcashRequired',
  DUPLICATE_SHAMCASH: 'errDuplicateShamcash',
  PRODUCT_NOT_FOUND: 'errProductNotFound',
  // Client-side / envelope codes (api.ts `requestJson`).
  EMPTY_CART: 'errEmptyCart',
  VALIDATION_ERROR: 'errValidation',
  INVALID_DISCOUNT: 'errValidation',
  INVALID_TENDERED: 'errValidation',
  NETWORK_ERROR: 'errNetwork',
  HTTP_ERROR: 'errGeneric',
  INTERNAL_ERROR: 'errGeneric',
}

/**
 * Map a server (or client) error code to its `checkout.*` i18n suffix.
 * Unknown codes fall back to `errGeneric` — the ticket must always be
 * able to show *something* actionable instead of a raw code.
 */
export function saleErrorKey(code: string): CheckoutErrorKey {
  return SALE_ERROR_KEYS[code] ?? 'errGeneric'
}

/**
 * Whether a failed sale submit may have been posted server-side.
 *
 * Ambiguous (the client cannot know whether the sale exists):
 * - `ApiRequestError.status === 0` — the transport failed (offline, DNS,
 *   reset) after the request may have reached the server.
 * - any 5xx — the server accepted the request but failed while handling
 *   it (the atomic batch may or may not have committed).
 * - a non-`ApiRequestError` throw — unknown transport/runtime failure.
 *
 * Definitive failures are 4xx `ApiRequestError`s: the server validated and
 * rejected the request, so nothing was posted and the cashier may edit the
 * ticket (a new intent regenerates the idempotency key).
 *
 * Ambiguous submits must be retried with the **frozen** payload and the
 * same `clientRequestId` first: the replay either returns the original sale
 * (posted) or posts it now, instead of silently double-posting.
 */
export function isAmbiguousSaleError(err: unknown): boolean {
  if (err instanceof ApiRequestError) {
    if (err.status === 0) return true
    if (err.status >= 500) return true
    return false
  }
  // Unknown non-API error: assume the request might have reached the server.
  return true
}

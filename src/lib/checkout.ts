/**
 * Checkout validation helpers (Task 10b) — pure functions only: no fetch,
 * no React. The POS ticket (Pos.tsx) owns the state, this module owns the
 * rules:
 *
 * - `parseMoneyInput` turns a decimal text amount (a line price / tendered,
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
import { MINOR_DIGITS, type CurrencyCode, type PaymentMethod } from '../../shared/types'
import { parseDecimalToMinor } from '../components/ShiftBar'
import { ApiRequestError } from './api'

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

/**
 * Inverse of {@link parseMoneyInput} for prefilling an input: an integer
 * minor amount as its plain decimal text (`150` TL → `"1.50"`).
 */
export function formatMoneyInput(minor: number, currency: CurrencyCode): string {
  const safe = Number.isFinite(minor) ? Math.max(0, Math.trunc(minor)) : 0
  const digits = MINOR_DIGITS[currency]
  if (digits === 0) return String(safe)
  const scale = 10 ** digits
  const whole = Math.floor(safe / scale)
  const fraction = String(safe % scale).padStart(digits, '0')
  return `${whole}.${fraction}`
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
   * First unusable manual line price: `PRICE_REQUIRED` when a line is
   * still blank, `PRICE_NOT_ABOVE_COST` when it is at or below the
   * product cost (رأس المال). `null` when every line is priced.
   */
  priceError: 'PRICE_REQUIRED' | 'PRICE_NOT_ABOVE_COST' | null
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
   * be previewed yet (no rate, no priced lines).
   */
  totalDueMinor: number | null
}

export interface CheckoutValidationFailure {
  code: string
}

/**
 * Ordered checkout gate — returns the first failure, `null` when valid.
 *
 * Order (first failure wins): `EMPTY_CART` → `SHIFT_UNKNOWN` /
 * `NO_OPEN_SHIFT` → `RATE_NOT_SET` → `PRICE_REQUIRED` /
 * `PRICE_NOT_ABOVE_COST` → `SHAMCASH_NO_REQUIRED` →
 * `INSUFFICIENT_TENDER`.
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

  if (input.priceError !== null && input.priceError !== undefined) {
    return { code: input.priceError }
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
  | 'errPriceRequired'
  | 'errPriceNotAboveCost'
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
  PRICE_REQUIRED: 'errPriceRequired',
  PRICE_NOT_ABOVE_COST: 'errPriceNotAboveCost',
  INSUFFICIENT_TENDER: 'errInsufficientTender',
  ZERO_TOTAL_SHAMCASH: 'errZeroTotalShamcash',
  SHAMCASH_NO_REQUIRED: 'errShamcashRequired',
  DUPLICATE_SHAMCASH: 'errDuplicateShamcash',
  PRODUCT_NOT_FOUND: 'errProductNotFound',
  // Client-side / envelope codes (api.ts `requestJson`).
  EMPTY_CART: 'errEmptyCart',
  VALIDATION_ERROR: 'errValidation',
  INVALID_UNIT: 'errValidation',
  INVALID_QTY: 'errValidation',
  INVALID_LINE: 'errValidation',
  RATE_INVALID: 'errValidation',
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

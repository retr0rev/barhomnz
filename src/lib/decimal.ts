/*
 * Exact decimal ↔ minor-unit helpers, shared by shift counts, rate inputs
 * and money inputs. All math is exact string/BigInt — no floats.
 *
 * Moved here from `src/components/ShiftBar.tsx` (which re-exports them for
 * legacy imports/tests).
 */

export type DecimalParseReason = 'invalid' | 'digits' | 'range'

/** Raised by {@link parseDecimalToMinor}; `reason` picks the UI message. */
export class DecimalParseError extends Error {
  readonly reason: DecimalParseReason

  constructor(reason: DecimalParseReason, message: string) {
    super(message)
    this.name = 'DecimalParseError'
    this.reason = reason
  }
}

/** Same grammar as `shared/money.ts` / `shared/validation.ts` (non-negative). */
const DECIMAL_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/

/**
 * Parse a decimal text amount into integer minor units without floats.
 * `parseDecimalToMinor('123.4', 2)` → `12340`; SYP (`minorDigits` 0)
 * rejects any fractional part. Throws {@link DecimalParseError} on bad input.
 */
export function parseDecimalToMinor(text: string, minorDigits: number): number {
  const trimmed = text.trim()
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new DecimalParseError('invalid', `Invalid decimal amount: "${text}"`)
  }

  const dot = trimmed.indexOf('.')
  const whole = dot === -1 ? trimmed : trimmed.slice(0, dot)
  const fraction = dot === -1 ? '' : trimmed.slice(dot + 1)
  if (fraction.length > minorDigits) {
    throw new DecimalParseError(
      'digits',
      `At most ${minorDigits} decimal places are allowed: "${text}"`,
    )
  }

  const digits = `${whole || '0'}${fraction.padEnd(minorDigits, '0')}`
  const minor = BigInt(digits)
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DecimalParseError('range', `Amount is too large: "${text}"`)
  }
  return Number(minor)
}

/** Render integer minor units as canonical decimal text (no grouping). */
export function minorToDecimalText(minor: number, minorDigits: number): string {
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError(`minor must be a safe integer, got ${minor}`)
  }
  const negative = minor < 0
  const absolute = BigInt(Math.abs(minor))
  const scale = 10n ** BigInt(minorDigits)
  const whole = absolute / scale
  const remainder = absolute % scale
  const fraction =
    minorDigits > 0 ? `.${remainder.toString().padStart(minorDigits, '0')}` : ''
  return `${negative ? '-' : ''}${whole.toString()}${fraction}`
}

/** Positive canonical decimal string (used for FX rates, not minor money). */
export function isPositiveDecimalString(text: string): boolean {
  const trimmed = text.trim()
  return DECIMAL_PATTERN.test(trimmed) && /[1-9]/.test(trimmed)
}

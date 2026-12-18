/**
 * Legacy compatibility shim.
 *
 * The old ShiftBar UI has been replaced by the Shifts page and the Topbar
 * shift chip. A few legacy unit tests still import `DecimalParseError` from
 * this module path, so the decimal helpers now live in `src/lib/decimal.ts`
 * and are re-exported here unchanged.
 */
export {
  DecimalParseError,
  isPositiveDecimalString,
  minorToDecimalText,
  parseDecimalToMinor,
} from '../lib/decimal'
export type { DecimalParseReason } from '../lib/decimal'

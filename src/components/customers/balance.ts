/**
 * Customer balance display rule (v4.1).
 *
 * The server computes `ledgerBalanceUsdCents` / `hasLedgerActivity` from the
 * active AR journal lines and keeps the legacy `creditBalanceUsdCents` cached
 * column for compatibility. When any ledger activity exists the ledger balance
 * is authoritative; otherwise the legacy stored balance is shown.
 */
import type { CustomerDto } from '../../lib/api'

export interface CustomerDisplayBalance {
  /** Balance to display (ledger when activity exists, else legacy stored). */
  balanceUsdCents: number
  hasLedgerActivity: boolean
  /** Legacy stored `creditBalanceUsdCents`. */
  legacyUsdCents: number
  /** True when ledger activity exists and the stored legacy balance differs. */
  legacyMismatch: boolean
}

function finiteInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
}

export function customerDisplayBalance(customer: CustomerDto): CustomerDisplayBalance {
  const legacyUsdCents = finiteInt(customer.creditBalanceUsdCents)
  const hasActivity = customer.hasLedgerActivity === true
  const hasLedgerValue =
    typeof customer.ledgerBalanceUsdCents === 'number' &&
    Number.isFinite(customer.ledgerBalanceUsdCents)
  const ledgerUsdCents = hasLedgerValue ? Math.trunc(customer.ledgerBalanceUsdCents as number) : legacyUsdCents
  const balanceUsdCents = hasActivity ? ledgerUsdCents : legacyUsdCents
  return {
    balanceUsdCents,
    hasLedgerActivity: hasActivity,
    legacyUsdCents,
    legacyMismatch: hasActivity && ledgerUsdCents !== legacyUsdCents,
  }
}

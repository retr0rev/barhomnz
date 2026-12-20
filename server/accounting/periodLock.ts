/**
 * Accounting period lock derived from active fiscal closings.
 *
 * A period lock exists while at least one `fiscal_closings` row has
 * `status = 'active'`. The lock covers all history through the maximum
 * active `to_date` (ties resolved by the latest `id`), so any document or
 * journal entry dated on or before `lockedThrough` is rejected with
 * `PERIOD_LOCKED`. Reversing the active closing removes the lock and
 * reopens the period.
 */

export interface ActivePeriodLock {
  closingId: number;
  fiscalYear: number;
  fromDate: string;
  toDate: string;
}

interface PeriodLockRow {
  id: number;
  fiscal_year: number;
  from_date: string;
  to_date: string;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Active closing with the furthest `to_date` (ties: latest closing id). */
export async function getActivePeriodLock(
  db: DatabaseHandle,
): Promise<ActivePeriodLock | null> {
  const row = await db
    .prepare(
      `SELECT id, fiscal_year, from_date, to_date
         FROM fiscal_closings
        WHERE status = 'active'
        ORDER BY to_date DESC, id DESC
        LIMIT 1`,
    )
    .bind()
    .first<PeriodLockRow>();
  if (!row) return null;
  return {
    closingId: Number(row.id),
    fiscalYear: Number(row.fiscal_year),
    fromDate: row.from_date,
    toDate: row.to_date,
  };
}

/**
 * True when `date` falls on or before the active lock's `toDate`.
 * Non-`YYYY-MM-DD` values never match (callers validate dates separately).
 */
export function isDateLocked(
  lock: ActivePeriodLock | null | undefined,
  date: string,
): boolean {
  if (!lock) return false;
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) return false;
  return date <= lock.toDate;
}

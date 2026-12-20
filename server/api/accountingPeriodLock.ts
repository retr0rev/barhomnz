/**
 * Accounting — active period lock status API.
 *
 * Route (wired in server/routes.mjs):
 * - `GET /api/accounting/period-lock`
 *     → `{ locked, lockedThrough, closingId, fiscalYear }`
 *
 * Derived from the active `fiscal_closings` row with the furthest `to_date`
 * (see `server/accounting/periodLock.ts`).
 */
import { getActivePeriodLock } from '../accounting/periodLock';
import { json } from './_lib/errors';
import {
  accountingErrorResponse,
  internalErrorResponse,
  type AccountingContext,
} from './_lib/accountingExtras';

export interface PeriodLockDto {
  locked: boolean;
  lockedThrough: string | null;
  closingId: number | null;
  fiscalYear: number | null;
}

/** `GET /api/accounting/period-lock` — current lock status. */
export async function onRequestGet(context: AccountingContext): Promise<Response> {
  try {
    const lock = await getActivePeriodLock(context.env.DB);
    const dto: PeriodLockDto = {
      locked: lock !== null,
      lockedThrough: lock?.toDate ?? null,
      closingId: lock?.closingId ?? null,
      fiscalYear: lock?.fiscalYear ?? null,
    };
    return json(dto);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'period_lock.get');
  }
}

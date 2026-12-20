/**
 * Accounting — Aging API (v5.0 advanced accounting suite).
 *
 * Route (wired in server/routes.mjs):
 * - `GET /api/accounting/aging?partyType=customer|supplier&asOf=YYYY-MM-DD`
 *   → {@link AgingResult}. `asOf` defaults to today in the store timezone and
 *   must be a real calendar date; `partyType` is required.
 *
 * No permission check here: the frontend gate and route middleware handle
 * access like the other accounting read endpoints.
 */
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import {
  computeAging,
  isCalendarDateString,
  type AgingPartyType,
  type AgingResult,
} from '../accounting/aging';

export type { AgingResult } from '../accounting/aging';

export interface AccountingAgingEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingAgingContext {
  request: Request;
  env: AccountingAgingEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

/** `GET /api/accounting/aging?partyType=customer|supplier&asOf=` */
export async function onRequestGet(context: AccountingAgingContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const partyTypeRaw = url.searchParams.get('partyType');
  if (partyTypeRaw !== 'customer' && partyTypeRaw !== 'supplier') {
    return validationError('partyType', 'must be customer or supplier');
  }
  const partyType: AgingPartyType = partyTypeRaw;

  const asOfRaw = url.searchParams.get('asOf');
  let asOf: string;
  if (asOfRaw === null || asOfRaw.trim() === '') {
    asOf = businessDateInTz(new Date(), await storeTimezone(db));
  } else {
    const value = asOfRaw.trim();
    if (!isCalendarDateString(value)) {
      return validationError('asOf', 'must be a valid YYYY-MM-DD date');
    }
    asOf = value;
  }

  const result: AgingResult = await computeAging(db, { partyType, asOf });
  return json(result);
}

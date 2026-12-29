/**
 * Daily USD→SYP rate revisions (Task 9, spec §6/§7; TL retired in 4.1).
 *
 * Routes:
 *
 * - `GET /api/rates?date=YYYY-MM-DD` — latest revision per non-USD currency
 *   effective **exactly** on `date` (`ORDER BY created_at DESC, id DESC
 *   LIMIT 1` among that date's revisions; spec §7/C1 — no silent
 *   stale-rate reuse). `date` defaults to today's business date in
 *   `settings.timezone` (fallback `Asia/Damascus`). Response:
 *   `{ date, rates: { TL: null, SYP: FxRate | null } }` — `TL` is always
 *   null (legacy shape kept for compatibility); SYP with no revision
 *   effective exactly on `date` is `null`. Each FxRate carries `createdAt`
 *   from `exchange_rates.created_at` (v2).
 * - `POST /api/rates` — append a revision (`{ currency, effectiveDate,
 *   unitsPerUsd }`, validated by `rateCreate` in shared/validation.ts; SYP
 *   only, TL returns 422 `UNSUPPORTED_CURRENCY`).
 *   Rates are append-only: correcting a rate inserts a new row; history is
 *   never edited. A rate `< 1` is rejected `400 VALIDATION_ERROR` with
 *   `details { reason: 'RATE_TOO_SMALL' }` (M6). Returns `201 FxRate`.
 *
 * USD has no rate rows: it is the base currency (C5/§7).
 */
import { z } from 'zod';
import { parseBody, rateCreate } from '../../shared/validation';
import type { FxRate } from '../../shared/types';
import { fail, json } from './_lib/errors';
import { dbFromEnv } from './_lib/db';
import type { Actor } from './_lib/auth';
import { isRateAtLeastOne } from './_lib/pricing';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import {
  clearSpTodayApiKey,
  getAutoRateStatus,
  saveSpTodayApiKey,
  syncSpTodayRate,
} from './_lib/autoRates';

interface RatesEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

interface RatesContext {
  request: Request;
  env: RatesEnv;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface RateRow {
  id: number;
  currency: FxRate['currency'];
  effective_date: string;
  units_per_usd: string;
  created_at: string;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` naming a real calendar day (rejects 2026-02-31). */
function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Latest revision of one currency effective **exactly** on `date`, or
 * null (C1: a revision from an earlier day is never silently reused).
 */
async function latestRate(
  db: DatabaseHandle,
  currency: FxRate['currency'],
  date: string,
): Promise<FxRate | null> {
  const row = await db
    .prepare(
      `SELECT id, currency, effective_date, units_per_usd, created_at
         FROM exchange_rates
        WHERE currency = ? AND effective_date = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(currency, date)
    .first<RateRow>();
  if (!row) return null;
  return {
    id: row.id,
    currency: row.currency,
    effectiveDate: row.effective_date,
    unitsPerUsd: row.units_per_usd,
    createdAt: row.created_at,
  };
}

/** `GET /api/rates?date=YYYY-MM-DD` — rates for a business date. */
export async function onRequestGet(context: RatesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const requested = new URL(context.request.url).searchParams.get('date');

  let date: string;
  if (requested === null) {
    date = businessDateInTz(new Date(), await storeTimezone(db));
  } else if (DATE_PATTERN.test(requested) && isCalendarDate(requested)) {
    date = requested;
  } else {
    return fail('VALIDATION_ERROR', 400, 'date must be a valid YYYY-MM-DD calendar date', {
      date: requested,
    });
  }

  // Turkish Lira is retired: never serve TL rate values to new clients.
  const syp = await latestRate(db, 'SYP', date);

  return json({ date, rates: { TL: null, SYP: syp } });
}

/** `POST /api/rates` — append-only revision; returns `201 FxRate`. */
export async function onRequestPost(context: RatesContext): Promise<Response> {
  // Turkish Lira is removed from all new operations: reject TL explicitly
  // (422 UNSUPPORTED_CURRENCY) before schema validation can return a generic
  // 400, while other bad bodies keep the existing VALIDATION_ERROR path.
  let rawCurrency: unknown = undefined;
  try {
    const raw = (await context.request.clone().json()) as { currency?: unknown } | null;
    rawCurrency = raw && typeof raw === 'object' ? raw.currency : undefined;
  } catch {
    rawCurrency = undefined;
  }
  if (rawCurrency === 'TL') {
    return fail('UNSUPPORTED_CURRENCY', 422, 'Turkish Lira is no longer supported', {
      currency: 'TL',
    });
  }

  const parsed = await parseBody(rateCreate, context.request);
  if (!parsed.ok) return parsed.response;

  const { currency, effectiveDate, unitsPerUsd } = parsed.data;

  // M6: a sub-1 rate would invert the USD→payment conversion (and the
  // derived USD net could exceed the subtotal). Exact BigInt compare
  // shared with the pricing core — malformed values already failed
  // `rateCreate`, so anything reaching here parses as a decimal.
  if (!isRateAtLeastOne(unitsPerUsd)) {
    return fail('VALIDATION_ERROR', 400, 'unitsPerUsd must be at least 1', {
      reason: 'RATE_TOO_SMALL',
    });
  }

  const db = dbFromEnv(context.env);
  const actor = context.data?.actor?.email ?? null;

  const result = await db
    .prepare(
      `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(currency, effectiveDate, unitsPerUsd, actor)
    .run();

  const rate: FxRate = {
    id: Number(result.meta.last_row_id),
    currency,
    effectiveDate,
    unitsPerUsd,
  };
  return json(rate, 201);
}

/** `GET /api/rates/auto-status` — auto-sync config, daily quota, and today's SYP rate. */
export async function onRequestGetAutoStatus(context: RatesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const status = await getAutoRateStatus(db, context.env);
  return json(status);
}

const autoKeyPutSchema = z.object({
  apiKey: z.string().trim().min(8).max(256),
});

/**
 * `PUT /api/rates/auto-key` — write-only save/replace for the shop's sp-today.com API key.
 * Protected by `settings_manage` permission; never echoes the key back in any response.
 */
export async function onRequestPutAutoKey(context: RatesContext): Promise<Response> {
  const parsed = await parseBody(autoKeyPutSchema, context.request);
  if (!parsed.ok) return parsed.response;

  const db = dbFromEnv(context.env);
  const saved = await saveSpTodayApiKey(db, parsed.data.apiKey);
  if (!saved.ok) {
    return fail('VALIDATION_ERROR', 400, saved.message);
  }
  const status = await getAutoRateStatus(db, context.env);
  return json({ ok: true, status });
}

/** `DELETE /api/rates/auto-key` — remove the shop-saved sp-today.com API key. */
export async function onRequestDeleteAutoKey(context: RatesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  await clearSpTodayApiKey(db);
  const status = await getAutoRateStatus(db, context.env);
  return json({ ok: true, status });
}

/** `POST /api/rates/sync` — fetch today's USD→SYP rate from sp-today.com (capped at 3/day). */
export async function onRequestPostSync(context: RatesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const result = await syncSpTodayRate({
    db,
    env: context.env,
    force: true,
  });

  if (result.ok) {
    if (result.skipped) {
      return json({ synced: false, skipped: true, reason: result.reason, status: result.status });
    }
    return json({
      synced: true,
      changed: result.changed,
      rate: result.rate,
      quote: result.quote,
      status: result.status,
    });
  }

  switch (result.code) {
    case 'DAILY_LIMIT_REACHED':
      return fail(
        'RATE_SYNC_LIMIT_REACHED',
        429,
        'Daily automatic exchange rate sync limit reached (3 requests/day). You can still enter the rate manually.',
        { status: result.status },
      );
    case 'NOT_CONFIGURED':
      return fail(
        'FX_AUTO_NOT_CONFIGURED',
        503,
        'Automatic exchange rate sync is not configured on the server.',
        { status: result.status },
      );
    case 'OFFLINE':
      return fail(
        'FX_UPSTREAM_OFFLINE',
        503,
        'Could not reach sp-today.com. Check your internet connection or enter the rate manually.',
        { status: result.status },
      );
    case 'INVALID_API_KEY':
      return fail(
        'FX_INVALID_API_KEY',
        502,
        'sp-today.com rejected the configured API key.',
        { status: result.status },
      );
    case 'UPSTREAM_RATE_LIMIT':
      return fail(
        'FX_UPSTREAM_RATE_LIMIT',
        429,
        'sp-today.com rate limit reached. Try again later or enter the rate manually.',
        { status: result.status },
      );
    default:
      return fail(
        'FX_UPSTREAM_ERROR',
        502,
        'Could not read a valid USD→SYP rate from sp-today.com.',
        { status: result.status },
      );
  }
}

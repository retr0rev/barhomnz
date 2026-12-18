/**
 * Shop settings API (Task 9 UI dependency).
 *
 * Routes:
 *
 * - `GET /api/settings` → `{ key: value }` with every row in `settings`
 *   (the table is a simple key/value store; see `migrations/0001_init.sql`).
 * - `PUT /api/settings` → `{ values: { key: string } }`. Only the shop
 *   profile/settings keys the Settings UI owns may be written (see
 *   {@link SETTINGS_WHITELIST}, including the v2 tax/loyalty/receipt keys).
 *   Any other key is rejected with `400 VALIDATION_ERROR` listing the
 *   offenders under `details.unknownKeys`; nothing is written on rejection.
 *
 * Writes are an upsert (`INSERT … ON CONFLICT(key) DO UPDATE`), so the
 * first save creates the row even though the migration only seeds
 * `shop_address`. The `settings` table has no `updated_by` column, so the
 * actor is deliberately not recorded here (unlike financial writes).
 *
 * The timezone must be accepted by the runtime's Intl implementation —
 * a bogus zone name is a `422 INVALID_TIMEZONE` rather than a value that
 * would later crash business-date math.
 */
import { z } from 'zod';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { parseBody } from '../../shared/validation';

interface SettingsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

interface SettingsContext {
  request: Request;
  env: SettingsEnv;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface SettingRow {
  key: string;
  value: string;
}

/** Keys the Settings page may write (the rest of the table stays read-only). */
const SETTINGS_WHITELIST = [
  'shop_name_en',
  'shop_name_ar',
  'shop_phone',
  'shop_address_en',
  'shop_address_ar',
  'timezone',
  'return_window_days',
  'unit_factor_dozen',
  'unit_factor_set',
  'unit_factor_pack',
  'unit_factor_carton',
  // v2 additions (API.md Settings)
  'tax_rate_bp',
  'tax_inclusive',
  'low_stock_threshold',
  'receipt_footer',
  'loyalty_earn_rate',
  'loyalty_point_value_usd_cents',
  'cashier_name',
  'default_currency',
  'tax_number',
] as const;

const WRITABLE_KEYS: ReadonlySet<string> = new Set(SETTINGS_WHITELIST);

/** `PUT /api/settings` body: `{ values: Record<string, string> }`. */
const settingsPut = z.object({
  values: z.record(z.string().max(2000)),
});

/** Read every settings row as a plain `key → value` object. */
async function readSettings(db: DatabaseHandle): Promise<Record<string, string>> {
  const { results } = await db
    .prepare('SELECT key, value FROM settings ORDER BY key')
    .all<SettingRow>();

  const values: Record<string, string> = {};
  for (const row of results) values[row.key] = row.value;
  return values;
}

/** Whether the runtime accepts `timeZone` (same check the UI expects). */
function isValidTimeZone(timeZone: string): boolean {
  try {
    // Throws RangeError for an unknown IANA zone.
    new Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** `GET /api/settings` — full key/value map. */
export async function onRequestGet(context: SettingsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  return json(await readSettings(db));
}

/** Parse a non-negative integer setting strictly (`/^\d+$/`). */
function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/** `PUT /api/settings` — whitelisted upsert; returns the refreshed map. */
export async function onRequestPut(context: SettingsContext): Promise<Response> {
  const parsed = await parseBody(settingsPut, context.request);
  if (!parsed.ok) return parsed.response;

  const values = parsed.data.values;
  const unknownKeys = Object.keys(values).filter((key) => !WRITABLE_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return fail('VALIDATION_ERROR', 400, 'Unknown settings keys', { unknownKeys });
  }

  if (Object.prototype.hasOwnProperty.call(values, 'timezone')) {
    if (!isValidTimeZone(values.timezone)) {
      return fail('INVALID_TIMEZONE', 422, 'Invalid timezone', {
        timezone: values.timezone,
      });
    }
  }

  if (Object.prototype.hasOwnProperty.call(values, 'return_window_days')) {
    const raw = values.return_window_days.trim();
    const days = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(days) || days > 3650) {
      return fail('INVALID_RETURN_WINDOW', 422, 'Return window must be 0-3650 days', {
        returnWindowDays: values.return_window_days,
      });
    }
  }

  for (const key of [
    'unit_factor_dozen',
    'unit_factor_set',
    'unit_factor_pack',
    'unit_factor_carton',
  ] as const) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    const raw = values[key].trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
      return fail('INVALID_UNIT_FACTOR', 422, 'Unit factors must be integers between 1 and 1000000', {
        key,
        value: values[key],
      });
    }
    values[key] = String(value);
  }

  // v2 integer keys with explicit bounds.
  const boundedIntKeys: ReadonlyArray<{ key: string; min: number; max: number }> = [
    { key: 'tax_rate_bp', min: 0, max: 10_000 },
    { key: 'low_stock_threshold', min: 0, max: Number.MAX_SAFE_INTEGER },
    { key: 'loyalty_earn_rate', min: 0, max: 1_000 },
    { key: 'loyalty_point_value_usd_cents', min: 0, max: 100_000 },
  ];
  for (const { key, min, max } of boundedIntKeys) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    const parsedValue = parseNonNegativeInt(values[key]);
    if (parsedValue === null || parsedValue < min || parsedValue > max) {
      return fail('VALIDATION_ERROR', 422, `${key} must be an integer between ${min} and ${max}`, {
        key,
        value: values[key],
      });
    }
    values[key] = String(parsedValue);
  }

  if (Object.prototype.hasOwnProperty.call(values, 'tax_inclusive')) {
    if (values.tax_inclusive !== '0' && values.tax_inclusive !== '1') {
      return fail('VALIDATION_ERROR', 422, 'tax_inclusive must be "0" or "1"', {
        key: 'tax_inclusive',
        value: values.tax_inclusive,
      });
    }
  }

  if (Object.prototype.hasOwnProperty.call(values, 'default_currency')) {
    if (values.default_currency !== 'USD' && values.default_currency !== 'TL' && values.default_currency !== 'SYP') {
      return fail('VALIDATION_ERROR', 422, 'default_currency must be USD, TL or SYP', {
        key: 'default_currency',
        value: values.default_currency,
      });
    }
  }

  const textLimits: ReadonlyArray<{ key: string; max: number }> = [
    { key: 'receipt_footer', max: 1000 },
    { key: 'cashier_name', max: 120 },
    { key: 'tax_number', max: 64 },
  ];
  for (const { key, max } of textLimits) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    if (values[key].length > max) {
      return fail('VALIDATION_ERROR', 422, `${key} must be at most ${max} characters`, {
        key,
        value: values[key],
      });
    }
  }

  const db = dbFromEnv(context.env);
  const entries = Object.entries(values);
  if (entries.length > 0) {
    const upsert = db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    await db.batch(entries.map(([key, value]) => upsert.bind(key, value)));
  }

  return json(await readSettings(db));
}

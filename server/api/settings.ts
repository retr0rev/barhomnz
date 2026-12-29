/**
 * Shop settings API (Task 9 UI dependency).
 *
 * Routes:
 *
 * - `GET /api/settings` → `{ key: value }` with every row in `settings`
 *   (the table is a simple key/value store; see `migrations/0001_init.sql`).
 * - `PUT /api/settings` → `{ values: { key: string } }`. Only the shop
 *   profile/settings keys the Settings UI owns may be written (see
 *   {@link SETTINGS_WHITELIST}, including the v2 tax/loyalty/receipt keys
 *   and the v3 printer/label/cash-denomination/report keys).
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
  // v3 additions (docs/v3/CONTRACT.md — new settings keys)
  'printer_enabled',
  'printer_connection',
  'printer_host',
  'printer_port',
  'printer_name',
  'printer_encoding',
  'printer_codepage',
  'printer_cols',
  'auto_print_receipt',
  'auto_open_drawer',
  'print_copies',
  'receipt_show_qr',
  'label_width_mm',
  'label_height_mm',
  'blind_shift_close',
  'cash_denom_usd',
  'cash_denom_tl',
  'cash_denom_syp',
  'reorder_lead_days',
  'reorder_cover_days',
  'dead_stock_days',
  'rounding_step_tl',
  'rounding_step_syp',
  'label_show_cost',
  // v5 additions (scheduled backups). `backup_auto_last_at` is written by
  // the scheduler only and deliberately stays out of the client whitelist.
  'backup_auto_enabled',
  'backup_auto_interval_hours',
  'backup_auto_keep',
  'backup_extra_dir',
  'backup_on_shift_close',
  // v5.3 auto exchange rate preferences (quota counters remain server-only).
  'fx_auto_enabled',
  'fx_auto_city',
  'fx_auto_price_side',
] as const;

const WRITABLE_KEYS: ReadonlySet<string> = new Set(SETTINGS_WHITELIST);

/** `PUT /api/settings` body: `{ values: Record<string, string> }`. */
const settingsPut = z.object({
  values: z.record(z.string().max(2000)),
});

/** Read every non-secret settings row as a plain `key → value` object. */
async function readSettings(db: DatabaseHandle): Promise<Record<string, string>> {
  const { results } = await db
    .prepare("SELECT key, value FROM settings WHERE key != 'fx_auto_api_key' ORDER BY key")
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

  // Turkish Lira settings were removed in 4.1 — new writes are rejected and
  // never saved. Legacy stored values remain readable via GET.
  const retiredTlKeys = Object.keys(values).filter(
    (key) => key === 'rounding_step_tl' || key === 'cash_denom_tl',
  );
  if (retiredTlKeys.length > 0) {
    return fail(
      'UNSUPPORTED_CURRENCY',
      422,
      'Turkish Lira settings are no longer supported',
      { keys: retiredTlKeys },
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(values, 'default_currency') &&
    values.default_currency === 'TL'
  ) {
    return fail(
      'UNSUPPORTED_CURRENCY',
      422,
      'default_currency must be USD or SYP',
      { key: 'default_currency', value: values.default_currency },
    );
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

  // v2 integer keys with explicit bounds, plus v3 ranges.
  const boundedIntKeys: ReadonlyArray<{ key: string; min: number; max: number }> = [
    { key: 'tax_rate_bp', min: 0, max: 10_000 },
    { key: 'low_stock_threshold', min: 0, max: Number.MAX_SAFE_INTEGER },
    { key: 'loyalty_earn_rate', min: 0, max: 1_000 },
    { key: 'loyalty_point_value_usd_cents', min: 0, max: 100_000 },
    { key: 'printer_port', min: 1, max: 65_535 },
    { key: 'printer_codepage', min: 0, max: 255 },
    { key: 'printer_cols', min: 32, max: 64 },
    { key: 'print_copies', min: 1, max: 5 },
    { key: 'label_width_mm', min: 20, max: 120 },
    { key: 'label_height_mm', min: 15, max: 120 },
    { key: 'reorder_lead_days', min: 0, max: 365 },
    { key: 'reorder_cover_days', min: 0, max: 365 },
    { key: 'dead_stock_days', min: 1, max: 3650 },
    { key: 'rounding_step_syp', min: 0, max: Number.MAX_SAFE_INTEGER },
    { key: 'backup_auto_interval_hours', min: 1, max: 720 },
    { key: 'backup_auto_keep', min: 1, max: 365 },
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

  // v3 boolean switches ('0'/'1').
  for (const key of [
    'printer_enabled',
    'auto_print_receipt',
    'auto_open_drawer',
    'receipt_show_qr',
    'blind_shift_close',
    'label_show_cost',
    'backup_auto_enabled',
    'backup_on_shift_close',
    'fx_auto_enabled',
  ] as const) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    if (values[key] !== '0' && values[key] !== '1') {
      return fail('VALIDATION_ERROR', 422, `${key} must be "0" or "1"`, {
        key,
        value: values[key],
      });
    }
  }

  // v3 enum keys.
  const enumKeys: ReadonlyArray<{ key: string; allowed: readonly string[] }> = [
    { key: 'printer_connection', allowed: ['network', 'usb'] },
    { key: 'printer_encoding', allowed: ['cp1256', 'utf8'] },
    { key: 'fx_auto_city', allowed: ['damascus', 'alhasakah'] },
    { key: 'fx_auto_price_side', allowed: ['sell', 'buy', 'mid'] },
  ];
  for (const { key, allowed } of enumKeys) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    if (!allowed.includes(values[key])) {
      return fail(
        'VALIDATION_ERROR',
        422,
        `${key} must be one of: ${allowed.join(', ')}`,
        { key, value: values[key] },
      );
    }
  }

  // v3 cash denomination lists: comma-separated positive integers, trimmed,
  // at most 30 entries, stored normalized without spaces.
  for (const key of ['cash_denom_usd', 'cash_denom_syp'] as const) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    const parts = values[key].split(',').map((part) => part.trim());
    const normalized: string[] = [];
    let valid = parts.length >= 1 && parts.length <= 30;
    if (valid) {
      for (const part of parts) {
        if (!/^\d+$/.test(part)) {
          valid = false;
          break;
        }
        const amount = Number(part);
        if (!Number.isSafeInteger(amount) || amount < 1) {
          valid = false;
          break;
        }
        normalized.push(String(amount));
      }
    }
    if (!valid) {
      return fail(
        'VALIDATION_ERROR',
        422,
        `${key} must be a comma-separated list of at most 30 positive integers`,
        { key, value: values[key] },
      );
    }
    values[key] = normalized.join(',');
  }

  if (Object.prototype.hasOwnProperty.call(values, 'default_currency')) {
    if (values.default_currency !== 'USD' && values.default_currency !== 'SYP') {
      return fail('VALIDATION_ERROR', 422, 'default_currency must be USD or SYP', {
        key: 'default_currency',
        value: values.default_currency,
      });
    }
  }

  const textLimits: ReadonlyArray<{ key: string; max: number }> = [
    { key: 'receipt_footer', max: 1000 },
    { key: 'cashier_name', max: 120 },
    { key: 'tax_number', max: 64 },
    { key: 'printer_host', max: 120 },
    { key: 'printer_name', max: 200 },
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

  // v5: optional extra backup folder (e.g. a cloud-synced directory). Empty
  // is allowed; control characters/newlines are rejected before trimming.
  if (Object.prototype.hasOwnProperty.call(values, 'backup_extra_dir')) {
    const rawDir = values.backup_extra_dir;
    if (/[\u0000-\u001F\u007F]/.test(rawDir)) {
      return fail(
        'VALIDATION_ERROR',
        422,
        'backup_extra_dir must not contain control characters or newlines',
        { key: 'backup_extra_dir', value: rawDir },
      );
    }
    const trimmedDir = rawDir.trim();
    if (trimmedDir.length > 500) {
      return fail(
        'VALIDATION_ERROR',
        422,
        'backup_extra_dir must be at most 500 characters',
        { key: 'backup_extra_dir', value: rawDir },
      );
    }
    values.backup_extra_dir = trimmedDir;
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

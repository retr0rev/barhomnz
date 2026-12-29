/**
 * Automatic USD→SYP exchange rate sync via sp-today.com.
 *
 * Security & quota design:
 * - Reads `SPTODAY_API_KEY` exclusively on the server (`env` or `process.env`);
 *   never exposes the key in API responses, database rows, or logs.
 * - Pins the upstream host strictly to `https://api-v2.sp-today.com/api/v1/currencies`.
 * - Enforces a strict daily budget of at most 3 requests per business day
 *   (`FX_AUTO_MAX_PER_DAY = 3`), persisted in the SQLite `settings` table so
 *   app restarts never exceed quota, with 8-hour spacing between background
 *   syncs while the app stays open.
 * - Fails silently & safely when offline so manual rate entry always works.
 * - Appends a new `exchange_rates` revision (never mutating history) only when
 *   today's rate is missing or changed.
 */
import type { FxRate } from '../../../shared/types';
import { isRateAtLeastOne } from './pricing';
import { businessDateInTz, storeTimezone } from './shiftMath';

export const SPTODAY_ENDPOINT = 'https://api-v2.sp-today.com/api/v1/currencies';
export const FX_AUTO_MAX_PER_DAY = 3;
export const FX_AUTO_MIN_INTERVAL_MS = 8 * 60 * 60 * 1000; // 8 hours → max 3 evenly spaced syncs / 24h
export const FX_AUTO_RETRY_COOLDOWN_MS = 15 * 60 * 1000; // 15 min backoff when offline
export const FX_AUTO_TIMEOUT_MS = 8_000;
export const FX_AUTO_ACTOR = 'auto:sp-today';
/** Write-only settings key for a shop-saved sp-today.com API key (never returned by any GET). */
export const FX_AUTO_API_KEY_SETTING = 'fx_auto_api_key';

/**
 * Syria's redenominated (new) Syrian Pound removes two zeros from the old SYP
 * (e.g. `14250` old SYP → `142.5` new SYP). `sp-today.com` still publishes old-SYP
 * numbers, so values `>= OLD_SYP_REDENOM_THRESHOLD` are divided by 100; if upstream
 * later switches directly to new-SYP figures, they pass through unchanged.
 */
export const NEW_SYP_DIVISOR = 100;
export const OLD_SYP_REDENOM_THRESHOLD = 1_000;

export const FX_AUTO_CITIES = ['damascus', 'alhasakah'] as const;
export type FxAutoCity = (typeof FX_AUTO_CITIES)[number];

export const FX_AUTO_PRICE_SIDES = ['sell', 'buy', 'mid'] as const;
export type FxAutoPriceSide = (typeof FX_AUTO_PRICE_SIDES)[number];

export type AutoRateSyncErrorCode =
  | 'NOT_CONFIGURED'
  | 'DAILY_LIMIT_REACHED'
  | 'OFFLINE'
  | 'INVALID_API_KEY'
  | 'UPSTREAM_RATE_LIMIT'
  | 'UPSTREAM_ERROR'
  | 'INVALID_RESPONSE';

export interface ParsedAutoRateState {
  enabled: boolean;
  city: FxAutoCity;
  priceSide: FxAutoPriceSide;
  dailyDate: string;
  usedToday: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastSourceUpdatedAt: string | null;
  lastError: string | null;
  lastRate: string | null;
}

export interface AutoRateStatusDto {
  configured: boolean;
  /** Where the active key comes from (`saved` = Settings, `env` = environment variable, `null` = not set). Never exposes the key itself. */
  keySource: 'saved' | 'env' | null;
  enabled: boolean;
  city: FxAutoCity;
  priceSide: FxAutoPriceSide;
  maxPerDay: number;
  usedToday: number;
  remainingToday: number;
  businessDate: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastSourceUpdatedAt: string | null;
  lastError: string | null;
  lastRate: string | null;
  nextScheduledAt: string | null;
  todayRate: FxRate | null;
  todaySource: 'auto' | 'manual' | null;
}

export interface ParsedSpTodayQuote {
  unitsPerUsd: string;
  buy: number;
  sell: number;
  city: string;
  sourceUpdatedAt: string | null;
}

export type SyncSpTodayResult =
  | {
      ok: true;
      skipped: true;
      reason: 'disabled' | 'daily_limit' | 'retry_cooldown' | 'interval_not_elapsed' | 'not_configured';
      status: AutoRateStatusDto;
    }
  | {
      ok: true;
      skipped: false;
      changed: boolean;
      rate: FxRate;
      quote: ParsedSpTodayQuote;
      status: AutoRateStatusDto;
    }
  | {
      ok: false;
      code: AutoRateSyncErrorCode;
      status: AutoRateStatusDto;
    };

interface SettingRow {
  key: string;
  value: string;
}

interface LatestRateRow {
  id: number;
  currency: FxRate['currency'];
  effective_date: string;
  units_per_usd: string;
  created_at: string;
  actor: string | null;
}

const AUTO_SETTINGS_KEYS = [
  'fx_auto_enabled',
  'fx_auto_city',
  'fx_auto_price_side',
  'fx_auto_daily_date',
  'fx_auto_daily_count',
  'fx_auto_last_attempt_at',
  'fx_auto_last_success_at',
  'fx_auto_last_source_updated_at',
  'fx_auto_last_error',
  'fx_auto_last_rate',
] as const;

/** Resolve the server-only SP-Today API key from env or process.env. */
export function resolveSpTodayApiKey(env?: Record<string, unknown>): string | null {
  const fromEnv =
    env && typeof env.SPTODAY_API_KEY === 'string' ? env.SPTODAY_API_KEY.trim() : '';
  if (fromEnv.length > 0) return fromEnv;
  const fromProcess =
    typeof process !== 'undefined' && typeof process.env?.SPTODAY_API_KEY === 'string'
      ? process.env.SPTODAY_API_KEY.trim()
      : '';
  return fromProcess.length > 0 ? fromProcess : null;
}

/**
 * Resolve the active SP-Today API key from the shop's write-only SQLite secret
 * first, falling back to `env.SPTODAY_API_KEY` / `process.env.SPTODAY_API_KEY`.
 */
export async function resolveSpTodayApiKeyWithSource(
  db: DatabaseHandle,
  env?: Record<string, unknown>,
): Promise<{ key: string; source: 'saved' | 'env' } | null> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(FX_AUTO_API_KEY_SETTING)
    .first<{ value: string }>();
  const saved = typeof row?.value === 'string' ? row.value.trim() : '';
  if (saved.length > 0) {
    return { key: saved, source: 'saved' };
  }
  const fromEnv = resolveSpTodayApiKey(env);
  if (fromEnv) {
    return { key: fromEnv, source: 'env' };
  }
  return null;
}

/** Validate and save a write-only SP-Today API key on the server (never echoed back). */
export async function saveSpTodayApiKey(
  db: DatabaseHandle,
  rawKey: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const trimmed = rawKey.trim();
  if (trimmed.length < 8 || trimmed.length > 256 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, message: 'API key must be 8–256 non-whitespace characters' };
  }
  await writeSettings(db, [
    [FX_AUTO_API_KEY_SETTING, trimmed],
    ['fx_auto_last_error', ''],
  ]);
  return { ok: true };
}

/** Remove the shop-saved SP-Today API key from SQLite. */
export async function clearSpTodayApiKey(db: DatabaseHandle): Promise<void> {
  await db.prepare('DELETE FROM settings WHERE key = ?').bind(FX_AUTO_API_KEY_SETTING).run();
}

/** Parse the raw SQLite settings map into typed auto-rate state for `today`. */
export function parseAutoRateSettings(
  map: Record<string, string>,
  today: string,
): ParsedAutoRateState {
  const text = (key: string): string => (typeof map[key] === 'string' ? map[key].trim() : '');

  // Enabled by default whenever not explicitly switched off ('0').
  const enabled = text('fx_auto_enabled') !== '0';

  const rawCity = text('fx_auto_city');
  const city: FxAutoCity = (FX_AUTO_CITIES as readonly string[]).includes(rawCity)
    ? (rawCity as FxAutoCity)
    : 'damascus';

  const rawSide = text('fx_auto_price_side');
  const priceSide: FxAutoPriceSide = (FX_AUTO_PRICE_SIDES as readonly string[]).includes(rawSide)
    ? (rawSide as FxAutoPriceSide)
    : 'sell';

  const dailyDate = text('fx_auto_daily_date');
  const rawCount = text('fx_auto_daily_count');
  const parsedCount = /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
  const usedToday =
    dailyDate === today && Number.isSafeInteger(parsedCount) && parsedCount >= 0
      ? Math.min(FX_AUTO_MAX_PER_DAY, parsedCount)
      : 0;

  return {
    enabled,
    city,
    priceSide,
    dailyDate: dailyDate === today ? dailyDate : today,
    usedToday,
    lastAttemptAt: text('fx_auto_last_attempt_at') || null,
    lastSuccessAt: text('fx_auto_last_success_at') || null,
    lastSourceUpdatedAt: text('fx_auto_last_source_updated_at') || null,
    lastError: text('fx_auto_last_error') || null,
    lastRate: text('fx_auto_last_rate') || null,
  };
}

/** Convert an old-SYP quote (e.g. `14250`) to new SYP (`142.5`), leaving already-new quotes untouched. */
export function normalizeToNewSyp(rawRate: number): number {
  if (!Number.isFinite(rawRate) || rawRate <= 0) return rawRate;
  const scaled = rawRate >= OLD_SYP_REDENOM_THRESHOLD ? rawRate / NEW_SYP_DIVISOR : rawRate;
  return Math.round(scaled * 10_000) / 10_000;
}

/** Format a numeric rate cleanly as a canonical decimal string without scientific notation. */
function formatRateNumber(value: number): string | null {
  if (!Number.isFinite(value) || value < 1) return null;
  if (Number.isInteger(value)) return String(value);
  // Up to 4 decimal places, stripping trailing zeros.
  const fixed = value.toFixed(4).replace(/\.?0+$/, '');
  return isRateAtLeastOne(fixed) ? fixed : null;
}

/**
 * Extract the USD → new SYP rate from an `sp-today.com/api/v1/currencies` JSON payload.
 * Returns `null` if the payload is malformed or yields a rate `< 1`.
 */
export function parseSpTodayUsdRate(
  payload: unknown,
  city: FxAutoCity = 'damascus',
  priceSide: FxAutoPriceSide = 'sell',
): ParsedSpTodayQuote | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  if (root.ok !== true) return null;

  const data = root.data;
  if (!data || typeof data !== 'object') return null;
  const currencies = (data as Record<string, unknown>).currencies;
  if (!Array.isArray(currencies)) return null;

  const usd = currencies.find(
    (item): item is Record<string, unknown> =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).code === 'string' &&
      String((item as Record<string, unknown>).code).toUpperCase() === 'USD',
  );
  if (!usd) return null;

  const citiesObj = usd.cities;
  if (!citiesObj || typeof citiesObj !== 'object') return null;
  const cityMap = citiesObj as Record<string, unknown>;

  let chosenSlug: string = city;
  let cityQuote = cityMap[city];
  if (!cityQuote || typeof cityQuote !== 'object') {
    if (cityMap.damascus && typeof cityMap.damascus === 'object') {
      chosenSlug = 'damascus';
      cityQuote = cityMap.damascus;
    } else {
      const firstEntry = Object.entries(cityMap).find(
        ([, value]) => Boolean(value) && typeof value === 'object',
      );
      if (!firstEntry) return null;
      chosenSlug = firstEntry[0];
      cityQuote = firstEntry[1];
    }
  }

  const quoteRow = cityQuote as Record<string, unknown>;
  const rawBuy = Number(quoteRow.buy);
  const rawSell = Number(quoteRow.sell);
  if (!Number.isFinite(rawBuy) || !Number.isFinite(rawSell) || rawBuy < 1 || rawSell < 1) {
    return null;
  }

  const buy = normalizeToNewSyp(rawBuy);
  const sell = normalizeToNewSyp(rawSell);
  if (buy < 1 || sell < 1) return null;

  let selected: number;
  if (priceSide === 'buy') selected = buy;
  else if (priceSide === 'mid') selected = Math.round(((buy + sell) / 2) * 10_000) / 10_000;
  else selected = sell;

  const unitsPerUsd = formatRateNumber(selected);
  if (!unitsPerUsd || !isRateAtLeastOne(unitsPerUsd)) return null;

  const sourceUpdatedAt =
    typeof usd.updated_at === 'string' && usd.updated_at.trim() !== ''
      ? usd.updated_at.trim()
      : null;

  return {
    unitsPerUsd,
    buy,
    sell,
    city: chosenSlug,
    sourceUpdatedAt,
  };
}

/**
 * Decide whether a background automatic sync should fire at `now`.
 * Pure & deterministic for unit testing.
 */
export function evaluateAutoRateSchedule(
  state: ParsedAutoRateState,
  now: Date,
): {
  due: boolean;
  reason: 'disabled' | 'daily_limit' | 'retry_cooldown' | 'interval_not_elapsed' | 'due';
  nextScheduledAt: string | null;
} {
  const nowMs = now.getTime();
  if (!state.enabled) {
    return { due: false, reason: 'disabled', nextScheduledAt: null };
  }
  if (state.usedToday >= FX_AUTO_MAX_PER_DAY) {
    return { due: false, reason: 'daily_limit', nextScheduledAt: null };
  }

  if (state.usedToday === 0) {
    // If an offline attempt failed very recently, wait 15 minutes before retrying.
    if (state.lastAttemptAt && state.lastError) {
      const lastAttemptMs = Date.parse(state.lastAttemptAt);
      if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < FX_AUTO_RETRY_COOLDOWN_MS) {
        return {
          due: false,
          reason: 'retry_cooldown',
          nextScheduledAt: new Date(lastAttemptMs + FX_AUTO_RETRY_COOLDOWN_MS).toISOString(),
        };
      }
    }
    return { due: true, reason: 'due', nextScheduledAt: now.toISOString() };
  }

  // Already made 1 or 2 requests today: space remaining requests by 8 hours.
  const anchorIso = state.lastSuccessAt ?? state.lastAttemptAt;
  const anchorMs = anchorIso ? Date.parse(anchorIso) : NaN;
  if (Number.isFinite(anchorMs)) {
    const nextMs = anchorMs + FX_AUTO_MIN_INTERVAL_MS;
    if (nowMs < nextMs) {
      return {
        due: false,
        reason: 'interval_not_elapsed',
        nextScheduledAt: new Date(nextMs).toISOString(),
      };
    }
  }
  return { due: true, reason: 'due', nextScheduledAt: now.toISOString() };
}

async function readAutoSettingsMap(db: DatabaseHandle): Promise<Record<string, string>> {
  const placeholders = AUTO_SETTINGS_KEYS.map(() => '?').join(', ');
  const { results } = await db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...AUTO_SETTINGS_KEYS)
    .all<SettingRow>();
  const map: Record<string, string> = {};
  for (const row of results) {
    if (row && typeof row.key === 'string') map[row.key] = String(row.value ?? '');
  }
  return map;
}

async function writeSettings(
  db: DatabaseHandle,
  entries: ReadonlyArray<[string, string]>,
): Promise<void> {
  if (entries.length === 0) return;
  const upsert = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  await db.batch(entries.map(([key, value]) => upsert.bind(key, value)));
}

async function latestSypRateWithActor(
  db: DatabaseHandle,
  date: string,
): Promise<{ rate: FxRate; actor: string | null } | null> {
  const row = await db
    .prepare(
      `SELECT id, currency, effective_date, units_per_usd, created_at, actor
         FROM exchange_rates
        WHERE currency = 'SYP' AND effective_date = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(date)
    .first<LatestRateRow>();
  if (!row) return null;
  return {
    rate: {
      id: row.id,
      currency: row.currency,
      effectiveDate: row.effective_date,
      unitsPerUsd: row.units_per_usd,
      createdAt: row.created_at,
    },
    actor: row.actor ?? null,
  };
}

function buildStatusDto(
  keySource: 'saved' | 'env' | null,
  state: ParsedAutoRateState,
  businessDate: string,
  latest: { rate: FxRate; actor: string | null } | null,
  now: Date,
): AutoRateStatusDto {
  const configured = keySource !== null;
  const schedule = evaluateAutoRateSchedule(state, now);
  const todaySource =
    latest === null ? null : latest.actor === FX_AUTO_ACTOR ? 'auto' : 'manual';
  return {
    configured,
    keySource,
    enabled: state.enabled,
    city: state.city,
    priceSide: state.priceSide,
    maxPerDay: FX_AUTO_MAX_PER_DAY,
    usedToday: state.usedToday,
    remainingToday: Math.max(0, FX_AUTO_MAX_PER_DAY - state.usedToday),
    businessDate,
    lastAttemptAt: state.lastAttemptAt,
    lastSuccessAt: state.lastSuccessAt,
    lastSourceUpdatedAt: state.lastSourceUpdatedAt,
    lastError: state.lastError,
    lastRate: state.lastRate,
    nextScheduledAt: configured ? schedule.nextScheduledAt : null,
    todayRate: latest?.rate ?? null,
    todaySource,
  };
}

/**
 * If today's latest SYP rate was auto-synced from `sp-today.com` before the
 * new-SYP (÷ 100) conversion (e.g. `14250`), append a corrected `142.5`
 * revision immediately without burning a daily API request. Never touches
 * rates entered manually by the owner.
 */
export async function normalizeLegacyAutoSypRate(
  db: DatabaseHandle,
  now: Date = new Date(),
  log?: (message: string) => void,
): Promise<boolean> {
  const tz = await storeTimezone(db);
  const today = businessDateInTz(now, tz);
  const [map, latest] = await Promise.all([
    readAutoSettingsMap(db),
    latestSypRateWithActor(db, today),
  ]);

  let changed = false;
  const updates: Array<[string, string]> = [];

  if (latest && latest.actor === FX_AUTO_ACTOR) {
    const rawNumeric = Number(latest.rate.unitsPerUsd);
    if (Number.isFinite(rawNumeric) && rawNumeric >= OLD_SYP_REDENOM_THRESHOLD) {
      const normalized = formatRateNumber(normalizeToNewSyp(rawNumeric));
      if (normalized && normalized !== latest.rate.unitsPerUsd) {
        await db
          .prepare(
            `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
             VALUES ('SYP', ?, ?, ?)`,
          )
          .bind(today, normalized, FX_AUTO_ACTOR)
          .run();
        updates.push(['fx_auto_last_rate', normalized]);
        changed = true;
        log?.(
          `[fx-auto] converted legacy auto SYP rate ${latest.rate.unitsPerUsd} → ${normalized} (new SYP)`,
        );
      }
    }
  }

  const lastRateRaw = map.fx_auto_last_rate?.trim() ?? '';
  if (lastRateRaw !== '' && updates.length === 0) {
    const lastNumeric = Number(lastRateRaw);
    if (Number.isFinite(lastNumeric) && lastNumeric >= OLD_SYP_REDENOM_THRESHOLD) {
      const normalized = formatRateNumber(normalizeToNewSyp(lastNumeric));
      if (normalized && normalized !== lastRateRaw) {
        updates.push(['fx_auto_last_rate', normalized]);
      }
    }
  }

  if (updates.length > 0) {
    await writeSettings(db, updates);
  }
  return changed;
}

/** Read current auto-sync configuration, quota usage, and today's SYP rate. */
export async function getAutoRateStatus(
  db: DatabaseHandle,
  env?: Record<string, unknown>,
  now: Date = new Date(),
): Promise<AutoRateStatusDto> {
  await normalizeLegacyAutoSypRate(db, now);
  const resolved = await resolveSpTodayApiKeyWithSource(db, env);
  const tz = await storeTimezone(db);
  const today = businessDateInTz(now, tz);
  const [map, latest] = await Promise.all([
    readAutoSettingsMap(db),
    latestSypRateWithActor(db, today),
  ]);
  const state = parseAutoRateSettings(map, today);
  return buildStatusDto(resolved?.source ?? null, state, today, latest, now);
}

// Coalesce concurrent sync attempts on the same database handle so double-clicks
// or simultaneous timer + API calls never burn two daily quota slots.
const inFlightByDb = new WeakMap<object, Promise<SyncSpTodayResult>>();

/**
 * Sync today's USD → SYP exchange rate from sp-today.com.
 *
 * - `force = false` (background scheduler): obeys `fx_auto_enabled`, daily cap (3/day),
 *   8-hour interval spacing, and 15-min offline retry backoff.
 * - `force = true` (manual "Sync now" button): skips the 8-hour spacing wait and
 *   even works when background auto-sync is toggled off, while STILL enforcing the
 *   strict 3 requests/day cap so quota is never burned.
 */
export async function syncSpTodayRate(options: {
  db: DatabaseHandle;
  env?: Record<string, unknown>;
  force?: boolean;
  fetchImpl?: typeof fetch;
  now?: Date;
  log?: (message: string) => void;
}): Promise<SyncSpTodayResult> {
  const key = options.db as unknown as object;
  const existing = inFlightByDb.get(key);
  if (existing) return existing;

  const task = runSyncSpTodayRate(options).finally(() => {
    inFlightByDb.delete(key);
  });
  inFlightByDb.set(key, task);
  return task;
}

async function runSyncSpTodayRate({
  db,
  env,
  force = false,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  log,
}: {
  db: DatabaseHandle;
  env?: Record<string, unknown>;
  force?: boolean;
  fetchImpl?: typeof fetch;
  now?: Date;
  log?: (message: string) => void;
}): Promise<SyncSpTodayResult> {
  await normalizeLegacyAutoSypRate(db, now, log);
  const resolved = await resolveSpTodayApiKeyWithSource(db, env);
  const apiKey = resolved?.key ?? null;
  const keySource = resolved?.source ?? null;
  const tz = await storeTimezone(db);
  const today = businessDateInTz(now, tz);
  const map = await readAutoSettingsMap(db);
  const state = parseAutoRateSettings(map, today);
  const latest = await latestSypRateWithActor(db, today);

  if (!apiKey) {
    const status = buildStatusDto(null, state, today, latest, now);
    if (!force) {
      return { ok: true, skipped: true, reason: 'not_configured', status };
    }
    return { ok: false, code: 'NOT_CONFIGURED', status };
  }

  if (state.usedToday >= FX_AUTO_MAX_PER_DAY) {
    const status = buildStatusDto(keySource, state, today, latest, now);
    if (!force) {
      return { ok: true, skipped: true, reason: 'daily_limit', status };
    }
    return { ok: false, code: 'DAILY_LIMIT_REACHED', status };
  }

  if (!force) {
    const schedule = evaluateAutoRateSchedule(state, now);
    if (!schedule.due && schedule.reason !== 'due') {
      const status = buildStatusDto(keySource, state, today, latest, now);
      return { ok: true, skipped: true, reason: schedule.reason, status };
    }
  }

  const nowIso = now.toISOString();
  let response: Response;
  try {
    response = await fetchImpl(SPTODAY_ENDPOINT, {
      method: 'GET',
      headers: {
        'X-API-Key': apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(FX_AUTO_TIMEOUT_MS),
    });
  } catch {
    // Offline or timeout — do NOT burn a daily API slot, just record backoff.
    await writeSettings(db, [
      ['fx_auto_last_attempt_at', nowIso],
      ['fx_auto_last_error', 'OFFLINE'],
    ]);
    log?.('[fx-auto] sp-today.com unreachable (offline); keeping existing/manual rate');
    const updatedStatus = await getAutoRateStatus(db, env, now);
    return { ok: false, code: 'OFFLINE', status: updatedStatus };
  }

  // An HTTP response arrived from sp-today.com — count it against today's 3-request budget.
  const nextCount = Math.min(FX_AUTO_MAX_PER_DAY, state.usedToday + 1);
  await writeSettings(db, [
    ['fx_auto_daily_date', today],
    ['fx_auto_daily_count', String(nextCount)],
    ['fx_auto_last_attempt_at', nowIso],
  ]);

  if (!response.ok) {
    const code: AutoRateSyncErrorCode =
      response.status === 401 || response.status === 403
        ? 'INVALID_API_KEY'
        : response.status === 429
          ? 'UPSTREAM_RATE_LIMIT'
          : 'UPSTREAM_ERROR';
    await writeSettings(db, [['fx_auto_last_error', code]]);
    log?.(`[fx-auto] sp-today.com returned HTTP ${response.status} (${code})`);
    const updatedStatus = await getAutoRateStatus(db, env, now);
    return { ok: false, code, status: updatedStatus };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    await writeSettings(db, [['fx_auto_last_error', 'INVALID_RESPONSE']]);
    log?.('[fx-auto] sp-today.com returned non-JSON payload');
    const updatedStatus = await getAutoRateStatus(db, env, now);
    return { ok: false, code: 'INVALID_RESPONSE', status: updatedStatus };
  }

  const quote = parseSpTodayUsdRate(body, state.city, state.priceSide);
  if (!quote) {
    await writeSettings(db, [['fx_auto_last_error', 'INVALID_RESPONSE']]);
    log?.('[fx-auto] sp-today.com payload did not contain a valid USD→SYP rate');
    const updatedStatus = await getAutoRateStatus(db, env, now);
    return { ok: false, code: 'INVALID_RESPONSE', status: updatedStatus };
  }

  // Append a new exchange_rates revision only if today has no rate yet or the rate changed.
  let savedRate: FxRate;
  let changed = false;
  if (latest && latest.rate.unitsPerUsd === quote.unitsPerUsd) {
    savedRate = latest.rate;
  } else {
    const insertResult = await db
      .prepare(
        `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
         VALUES ('SYP', ?, ?, ?)`,
      )
      .bind(today, quote.unitsPerUsd, FX_AUTO_ACTOR)
      .run();
    const insertedId = Number(insertResult.meta.last_row_id);
    const fresh = await latestSypRateWithActor(db, today);
    savedRate = fresh?.rate ?? {
      id: insertedId,
      currency: 'SYP',
      effectiveDate: today,
      unitsPerUsd: quote.unitsPerUsd,
      createdAt: nowIso,
    };
    changed = true;
  }

  await writeSettings(db, [
    ['fx_auto_last_success_at', nowIso],
    ['fx_auto_last_source_updated_at', quote.sourceUpdatedAt ?? ''],
    ['fx_auto_last_error', ''],
    ['fx_auto_last_rate', quote.unitsPerUsd],
  ]);

  log?.(
    `[fx-auto] synced USD→SYP = ${quote.unitsPerUsd} (${quote.city}/${state.priceSide}, ${nextCount}/${FX_AUTO_MAX_PER_DAY} today${changed ? ', saved' : ', unchanged'})`,
  );

  const updatedStatus = await getAutoRateStatus(db, env, now);
  return {
    ok: true,
    skipped: false,
    changed,
    rate: savedRate,
    quote,
    status: updatedStatus,
  };
}

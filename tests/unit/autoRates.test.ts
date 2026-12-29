// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore -- test-only import of the local SQLite shim
import { openDatabase } from '../../server/sqlite.mjs';
import {
  FX_AUTO_ACTOR,
  FX_AUTO_MAX_PER_DAY,
  FX_AUTO_MIN_INTERVAL_MS,
  FX_AUTO_RETRY_COOLDOWN_MS,
  SPTODAY_ENDPOINT,
  evaluateAutoRateSchedule,
  getAutoRateStatus,
  normalizeLegacyAutoSypRate,
  normalizeToNewSyp,
  parseAutoRateSettings,
  parseSpTodayUsdRate,
  syncSpTodayRate,
} from '../../server/api/_lib/autoRates';
import * as ratesApi from '../../server/api/rates';
import * as settingsApi from '../../server/api/settings';

const tempDirs: string[] = [];
const handles: Array<{ close(): void }> = [];

afterEach(() => {
  for (const handle of handles.splice(0).reverse()) {
    try {
      handle.close();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function createTestDb(): Promise<DatabaseHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'barhomnz-autorates-'));
  tempDirs.push(dir);
  const db = openDatabase(join(dir, 'test.db')) as DatabaseHandle & { close(): void };
  handles.push(db);
  const migDir = join(process.cwd(), 'migrations');
  const files = readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(migDir, file), 'utf8').replace(/^\uFEFF/, '');
    await db.exec(sql);
  }
  return db;
}

const SAMPLE_SPTODAY_PAYLOAD = {
  ok: true,
  data: {
    cities: [
      { slug: 'damascus', name_en: 'General', name_ar: 'سوريا - عام' },
      { slug: 'alhasakah', name_en: 'Al-Hasakah', name_ar: 'الحسكة' },
    ],
    currencies: [
      {
        code: 'USD',
        cities: {
          damascus: { buy: 14150, sell: 14250 },
          alhasakah: { buy: 14250, sell: 14350 },
        },
        updated_at: '2026-12-29T00:11:45+03:00',
      },
      {
        code: 'EUR',
        cities: {
          damascus: { buy: 15030, sell: 15260 },
        },
        updated_at: '2026-12-29T00:11:45+03:00',
      },
    ],
  },
};

function okFetch(payload: unknown = SAMPLE_SPTODAY_PAYLOAD) {
  return vi.fn(async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ) as unknown as typeof fetch;
}

describe('parseSpTodayUsdRate', () => {
  it('converts old-SYP sp-today quotes (÷ 100) into new SYP for sell, buy, and midpoint', () => {
    expect(parseSpTodayUsdRate(SAMPLE_SPTODAY_PAYLOAD, 'damascus', 'sell')).toMatchObject({
      unitsPerUsd: '142.5',
      buy: 141.5,
      sell: 142.5,
      city: 'damascus',
      sourceUpdatedAt: '2026-12-29T00:11:45+03:00',
    });
    expect(parseSpTodayUsdRate(SAMPLE_SPTODAY_PAYLOAD, 'damascus', 'buy')?.unitsPerUsd).toBe(
      '141.5',
    );
    expect(parseSpTodayUsdRate(SAMPLE_SPTODAY_PAYLOAD, 'damascus', 'mid')?.unitsPerUsd).toBe(
      '142',
    );
    expect(parseSpTodayUsdRate(SAMPLE_SPTODAY_PAYLOAD, 'alhasakah', 'sell')?.unitsPerUsd).toBe(
      '143.5',
    );
  });

  it('passes through already-new-SYP upstream quotes without double-dividing', () => {
    expect(normalizeToNewSyp(14250)).toBe(142.5);
    expect(normalizeToNewSyp(142.5)).toBe(142.5);
    expect(
      parseSpTodayUsdRate(
        {
          ok: true,
          data: {
            currencies: [
              { code: 'USD', cities: { damascus: { buy: 141.5, sell: 142.5 } } },
            ],
          },
        },
        'damascus',
        'sell',
      ),
    ).toMatchObject({
      unitsPerUsd: '142.5',
      buy: 141.5,
      sell: 142.5,
    });
  });

  it('rejects malformed payloads and sub-1 rates', () => {
    expect(parseSpTodayUsdRate(null)).toBeNull();
    expect(parseSpTodayUsdRate({ ok: false, data: { currencies: [] } })).toBeNull();
    expect(
      parseSpTodayUsdRate({
        ok: true,
        data: {
          currencies: [{ code: 'USD', cities: { damascus: { buy: 0.5, sell: 0.8 } } }],
        },
      }),
    ).toBeNull();
  });
});

describe('evaluateAutoRateSchedule', () => {
  it('runs immediately on first sync of the day, enforces 8h spacing, and caps at 3/day', () => {
    const t0 = new Date('2026-12-28T06:00:00Z');
    const fresh = parseAutoRateSettings({}, '2026-12-28');
    expect(evaluateAutoRateSchedule(fresh, t0)).toMatchObject({ due: true, reason: 'due' });

    const after1 = parseAutoRateSettings(
      {
        fx_auto_daily_date: '2026-12-28',
        fx_auto_daily_count: '1',
        fx_auto_last_success_at: t0.toISOString(),
      },
      '2026-12-28',
    );
    expect(
      evaluateAutoRateSchedule(after1, new Date(t0.getTime() + FX_AUTO_MIN_INTERVAL_MS - 60_000)),
    ).toMatchObject({ due: false, reason: 'interval_not_elapsed' });
    expect(
      evaluateAutoRateSchedule(after1, new Date(t0.getTime() + FX_AUTO_MIN_INTERVAL_MS)),
    ).toMatchObject({ due: true, reason: 'due' });

    const atLimit = parseAutoRateSettings(
      {
        fx_auto_daily_date: '2026-12-28',
        fx_auto_daily_count: String(FX_AUTO_MAX_PER_DAY),
        fx_auto_last_success_at: t0.toISOString(),
      },
      '2026-12-28',
    );
    expect(
      evaluateAutoRateSchedule(atLimit, new Date(t0.getTime() + FX_AUTO_MIN_INTERVAL_MS * 2)),
    ).toMatchObject({ due: false, reason: 'daily_limit' });

    // Next business day resets counter back to 0 automatically.
    const nextDay = parseAutoRateSettings(
      {
        fx_auto_daily_date: '2026-12-28',
        fx_auto_daily_count: String(FX_AUTO_MAX_PER_DAY),
        fx_auto_last_success_at: t0.toISOString(),
      },
      '2026-12-29',
    );
    expect(nextDay.usedToday).toBe(0);
    expect(evaluateAutoRateSchedule(nextDay, new Date('2026-12-29T06:00:00Z'))).toMatchObject({
      due: true,
    });
  });

  it('applies 15-minute backoff after an offline error', () => {
    const t0 = new Date('2026-12-28T06:00:00Z');
    const afterOffline = parseAutoRateSettings(
      {
        fx_auto_last_attempt_at: t0.toISOString(),
        fx_auto_last_error: 'OFFLINE',
      },
      '2026-12-28',
    );
    expect(
      evaluateAutoRateSchedule(afterOffline, new Date(t0.getTime() + 5 * 60_000)),
    ).toMatchObject({ due: false, reason: 'retry_cooldown' });
    expect(
      evaluateAutoRateSchedule(afterOffline, new Date(t0.getTime() + FX_AUTO_RETRY_COOLDOWN_MS)),
    ).toMatchObject({ due: true, reason: 'due' });
  });
});

describe('syncSpTodayRate & /api/rates auto-sync integration', () => {
  it('syncs USD→SYP via X-API-Key header, enforces 3/day cap, and never leaks the API key', async () => {
    const db = await createTestDb();
    const secretKey = 'test-only-synthetic-key-do-not-leak';
    const env = { DB: db, SPTODAY_API_KEY: secretKey };
    const fetchMock = okFetch();
    const baseTime = new Date('2026-12-28T06:00:00Z');

    // Sync #1 saves new SYP rate and records actor = auto:sp-today
    const r1 = await syncSpTodayRate({
      db,
      env,
      force: false,
      fetchImpl: fetchMock,
      now: baseTime,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok || r1.skipped) throw new Error('expected first sync to run');
    expect(r1.changed).toBe(true);
    expect(r1.rate.unitsPerUsd).toBe('142.5');
    expect(r1.status.usedToday).toBe(1);
    expect(r1.status.todaySource).toBe('auto');

    // Verify exact pinned URL and header auth (never query string)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(SPTODAY_ENDPOINT);
    expect((calledInit.headers as Record<string, string>)['X-API-Key']).toBe(secretKey);

    // Scheduled check 1 hour later is skipped without calling fetch
    const skipped = await syncSpTodayRate({
      db,
      env,
      force: false,
      fetchImpl: fetchMock,
      now: new Date(baseTime.getTime() + 60 * 60_000),
    });
    expect(skipped.ok).toBe(true);
    if (skipped.ok) expect(skipped.skipped).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Sync #2 and #3 (force=true) succeed; identical rate does not duplicate exchange_rates rows
    const r2 = await syncSpTodayRate({
      db,
      env,
      force: true,
      fetchImpl: fetchMock,
      now: new Date(baseTime.getTime() + 2 * 60 * 60_000),
    });
    expect(r2.ok).toBe(true);
    if (r2.ok && !r2.skipped) expect(r2.changed).toBe(false);

    const r3 = await syncSpTodayRate({
      db,
      env,
      force: true,
      fetchImpl: fetchMock,
      now: new Date(baseTime.getTime() + 3 * 60 * 60_000),
    });
    expect(r3.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Sync #4 is strictly blocked at 3/day — fetch is NOT called
    const r4 = await syncSpTodayRate({
      db,
      env,
      force: true,
      fetchImpl: fetchMock,
      now: new Date(baseTime.getTime() + 4 * 60 * 60_000),
    });
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.code).toBe('DAILY_LIMIT_REACHED');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Manual override via POST /api/rates still works and supersedes auto-synced rate
    const postRes = await ratesApi.onRequestPost({
      request: new Request('http://local/api/rates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          currency: 'SYP',
          effectiveDate: '2026-12-28',
          unitsPerUsd: '146',
        }),
      }),
      env,
      data: { actor: { email: 'owner', source: 'password' } },
    });
    expect(postRes.status).toBe(201);

    const status = await getAutoRateStatus(db, env, new Date(baseTime.getTime() + 5 * 60 * 60_000));
    expect(status.todayRate?.unitsPerUsd).toBe('146');
    expect(status.todaySource).toBe('manual');
    expect(status.usedToday).toBe(3);

    // GET /api/rates/auto-status must NEVER contain the API key
    const statusRes = await ratesApi.onRequestGetAutoStatus({
      request: new Request('http://local/api/rates/auto-status'),
      env,
    });
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain(secretKey);
    expect(JSON.parse(statusText).configured).toBe(true);
  });

  it('handles offline errors gracefully without burning daily quota or clobbering manual rates', async () => {
    const db = await createTestDb();
    const env = { DB: db, SPTODAY_API_KEY: 'test-only-synthetic-key' };
    const now = new Date('2026-12-28T09:00:00Z');

    // Owner manually sets a rate first while offline
    await db
      .prepare(
        `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
         VALUES ('SYP', '2026-12-28', '145', 'Ahmad')`,
      )
      .run();

    const offlineFetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;

    const result = await syncSpTodayRate({
      db,
      env,
      force: true,
      fetchImpl: offlineFetch,
      now,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('OFFLINE');
      expect(result.status.usedToday).toBe(0); // offline did not burn quota
      expect(result.status.lastError).toBe('OFFLINE');
      expect(result.status.todayRate?.unitsPerUsd).toBe('145');
      expect(result.status.todaySource).toBe('manual');
    }
  });

  it('repairs an already auto-synced old-SYP rate (14250 → 142.5) without touching manual rates or quota', async () => {
    const db = await createTestDb();
    const env = { DB: db, SPTODAY_API_KEY: 'test-only-synthetic-key' };
    const now = new Date('2026-12-28T09:00:00Z');

    // Simulate a legacy auto-synced row from earlier today
    await db
      .prepare(
        `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
         VALUES ('SYP', '2026-12-28', '14250', ?)`,
      )
      .bind(FX_AUTO_ACTOR)
      .run();
    await db
      .prepare(
        `INSERT INTO settings (key, value) VALUES ('fx_auto_last_rate', '14250')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run();

    const repaired = await normalizeLegacyAutoSypRate(db, now);
    expect(repaired).toBe(true);

    const status = await getAutoRateStatus(db, env, now);
    expect(status.todayRate?.unitsPerUsd).toBe('142.5');
    expect(status.lastRate).toBe('142.5');
    expect(status.usedToday).toBe(0);

    // Manual owner entries (even large numbers) are NEVER touched
    await db
      .prepare(
        `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
         VALUES ('SYP', '2026-12-28', '14500', 'Ahmad')`,
      )
      .run();
    const repairedManual = await normalizeLegacyAutoSypRate(db, now);
    expect(repairedManual).toBe(false);
    const afterManual = await getAutoRateStatus(db, env, now);
    expect(afterManual.todayRate?.unitsPerUsd).toBe('14500');
    expect(afterManual.todaySource).toBe('manual');
  });

  it('saves, replaces, and removes write-only SP-Today API key without ever exposing it', async () => {
    const db = await createTestDb();
    const env = { DB: db };
    const firstKey = 'synthetic-saved-key-one-123456';
    const secondKey = 'synthetic-saved-key-two-987654';

    // Initially unconfigured
    const initial = await getAutoRateStatus(db, env);
    expect(initial.configured).toBe(false);
    expect(initial.keySource).toBeNull();

    // Reject too-short / whitespace keys
    const badRes = await ratesApi.onRequestPutAutoKey({
      request: new Request('http://local/api/rates/auto-key', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: 'short' }),
      }),
      env,
      data: { actor: { email: 'owner', source: 'password' } },
    });
    expect(badRes.status).toBe(400);

    // Save first key via PUT /api/rates/auto-key — response must NEVER echo the key
    const putRes = await ratesApi.onRequestPutAutoKey({
      request: new Request('http://local/api/rates/auto-key', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: firstKey }),
      }),
      env,
      data: { actor: { email: 'owner', source: 'password' } },
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(firstKey);
    expect(JSON.parse(putText)).toMatchObject({
      ok: true,
      status: { configured: true, keySource: 'saved' },
    });

    // GET /api/settings must NEVER return fx_auto_api_key or its value
    const settingsRes = await settingsApi.onRequestGet({
      request: new Request('http://local/api/settings'),
      env,
    });
    expect(settingsRes.status).toBe(200);
    const settingsText = await settingsRes.text();
    expect(settingsText).not.toContain('fx_auto_api_key');
    expect(settingsText).not.toContain(firstKey);

    // Sync uses the saved key from SQLite
    const fetchMock = okFetch();
    const syncRes = await syncSpTodayRate({
      db,
      env,
      force: true,
      fetchImpl: fetchMock,
      now: new Date('2026-12-28T07:00:00Z'),
    });
    expect(syncRes.ok).toBe(true);
    const [, init1] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect((init1.headers as Record<string, string>)['X-API-Key']).toBe(firstKey);

    // Replace with a second key anytime
    const replaceRes = await ratesApi.onRequestPutAutoKey({
      request: new Request('http://local/api/rates/auto-key', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: secondKey }),
      }),
      env,
      data: { actor: { email: 'owner', source: 'password' } },
    });
    expect(replaceRes.status).toBe(200);
    expect(await replaceRes.text()).not.toContain(secondKey);

    const syncRes2 = await syncSpTodayRate({
      db,
      env,
      force: true,
      fetchImpl: fetchMock,
      now: new Date('2026-12-28T08:00:00Z'),
    });
    expect(syncRes2.ok).toBe(true);
    const [, init2] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect((init2.headers as Record<string, string>)['X-API-Key']).toBe(secondKey);

    // Remove saved key via DELETE /api/rates/auto-key
    const delRes = await ratesApi.onRequestDeleteAutoKey({
      request: new Request('http://local/api/rates/auto-key', { method: 'DELETE' }),
      env,
      data: { actor: { email: 'owner', source: 'password' } },
    });
    expect(delRes.status).toBe(200);
    expect(JSON.parse(await delRes.text())).toMatchObject({
      ok: true,
      status: { configured: false, keySource: null },
    });
  });
});

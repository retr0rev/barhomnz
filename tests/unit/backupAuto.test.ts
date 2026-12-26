// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as settingsApi from '../../server/api/settings';
import * as backupApi from '../../server/api/backup';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';
// @ts-ignore -- server/backupAuto.mjs has no declaration file (imported for tests only)
import { isBackupDue, parseBackupAutoSettings, pickAutoBackupsToPrune, runScheduledBackup } from '../../server/backupAuto.mjs';
// @ts-ignore -- server/backup.mjs has no declaration file (imported for tests only)
import { backupDir, copyBackupToDir, createBackup, listBackups, removeBackup } from '../../server/backup.mjs';

const open: TestDatabase[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

function ctx(db: DatabaseHandle, request: Request) {
  return {
    request,
    env: { DB: db },
    data: { actor: { email: 'tester', source: 'password' as const } },
  };
}

async function putSettings(db: DatabaseHandle, values: Record<string, string>): Promise<Response> {
  return settingsApi.onRequestPut(
    ctx(db, jsonRequest('http://127.0.0.1/api/settings', 'PUT', { values })),
  );
}

async function getSettings(db: DatabaseHandle): Promise<Record<string, string>> {
  const response = await settingsApi.onRequestGet(
    ctx(db, new Request('http://127.0.0.1/api/settings')),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, string>;
}

async function readSetting(db: DatabaseHandle, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return row ? row.value : null;
}

describe('parseBackupAutoSettings', () => {
  it('returns defaults for empty, missing or malformed maps', () => {
    expect(parseBackupAutoSettings({})).toEqual({
      enabled: false,
      intervalHours: 24,
      keep: 7,
      extraDir: '',
      lastAt: null,
      onShiftClose: true,
      lastVerifiedAt: null,
      lastVerifiedFile: null,
    });
    expect(parseBackupAutoSettings(undefined)).toEqual({
      enabled: false,
      intervalHours: 24,
      keep: 7,
      extraDir: '',
      lastAt: null,
      onShiftClose: true,
      lastVerifiedAt: null,
      lastVerifiedFile: null,
    });
    expect(
      parseBackupAutoSettings({
        backup_auto_enabled: 'true',
        backup_auto_interval_hours: 'abc',
        backup_auto_keep: '12.5',
        backup_extra_dir: 42,
        backup_auto_last_at: '   ',
      }),
    ).toEqual({
      enabled: false,
      intervalHours: 24,
      keep: 7,
      extraDir: '',
      lastAt: null,
      onShiftClose: true,
      lastVerifiedAt: null,
      lastVerifiedFile: null,
    });
  });

  it('parses valid values and trims the extra folder and timestamp', () => {
    expect(
      parseBackupAutoSettings({
        backup_auto_enabled: '1',
        backup_auto_interval_hours: ' 12 ',
        backup_auto_keep: '3',
        backup_extra_dir: '  C:\\Sync\\Backups  ',
        backup_auto_last_at: ' 2026-12-01T00:00:00.000Z ',
      }),
    ).toEqual({
      enabled: true,
      intervalHours: 12,
      keep: 3,
      extraDir: 'C:\\Sync\\Backups',
      lastAt: '2026-12-01T00:00:00.000Z',
      onShiftClose: true,
      lastVerifiedAt: null,
      lastVerifiedFile: null,
    });
  });

  it('clamps out-of-range interval and keep values', () => {
    const low = parseBackupAutoSettings({
      backup_auto_interval_hours: '0',
      backup_auto_keep: '-5',
    });
    expect(low.intervalHours).toBe(1);
    expect(low.keep).toBe(1);

    const high = parseBackupAutoSettings({
      backup_auto_interval_hours: '9999',
      backup_auto_keep: '9999',
    });
    expect(high.intervalHours).toBe(720);
    expect(high.keep).toBe(365);
  });

  it('drops an extra folder containing control characters', () => {
    expect(parseBackupAutoSettings({ backup_extra_dir: 'C:\\bad\npath' }).extraDir).toBe('');
    expect(parseBackupAutoSettings({ backup_extra_dir: 'C:\\bad\tpath' }).extraDir).toBe('');
  });
});

describe('isBackupDue', () => {
  const now = new Date('2026-12-20T12:00:00.000Z');

  it('is due when there is no valid previous timestamp', () => {
    expect(isBackupDue(null, now, 24)).toBe(true);
    expect(isBackupDue(undefined, now, 24)).toBe(true);
    expect(isBackupDue('', now, 24)).toBe(true);
    expect(isBackupDue('not-a-date', now, 24)).toBe(true);
  });

  it('compares elapsed time against the interval', () => {
    const exactly24hAgo = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const justUnder = new Date(now.getTime() - 24 * 3600 * 1000 + 1).toISOString();
    const older = new Date(now.getTime() - 25 * 3600 * 1000).toISOString();

    expect(isBackupDue(exactly24hAgo, now, 24)).toBe(true);
    expect(isBackupDue(justUnder, now, 24)).toBe(false);
    expect(isBackupDue(older, now, 24)).toBe(true);

    const oneHourAgo = new Date(now.getTime() - 3600 * 1000).toISOString();
    expect(isBackupDue(oneHourAgo, now, 1)).toBe(true);
    expect(isBackupDue(oneHourAgo, now, 2)).toBe(false);
  });
});

describe('pickAutoBackupsToPrune', () => {
  const files = [
    { file: 'barhomnz-20261220-100000.db', createdAt: '2026-12-20T10:00:00.000Z' },
    { file: 'auto-20261218-100000.db', createdAt: '2026-12-18T10:00:00.000Z' },
    { file: 'pre-restore-20261219-100000.db', createdAt: '2026-12-19T10:00:00.000Z' },
    { file: 'auto-20261220-100000.db', createdAt: '2026-12-20T10:00:00.000Z' },
    { file: 'pre-migration-20261217-100000.db', createdAt: '2026-12-17T10:00:00.000Z' },
    { file: 'auto-20261219-100000.db', createdAt: '2026-12-19T10:00:00.000Z' },
  ];

  it('keeps the newest N auto backups and never lists manual or safety files', () => {
    expect(pickAutoBackupsToPrune(files, 2)).toEqual(['auto-20261218-100000.db']);
    expect(pickAutoBackupsToPrune(files, 1)).toEqual([
      'auto-20261219-100000.db',
      'auto-20261218-100000.db',
    ]);
    expect(pickAutoBackupsToPrune(files, 3)).toEqual([]);
    expect(pickAutoBackupsToPrune(files, 7)).toEqual([]);
  });

  it('prunes all auto backups when keep is zero and handles empty input', () => {
    expect(pickAutoBackupsToPrune(files, 0)).toEqual([
      'auto-20261220-100000.db',
      'auto-20261219-100000.db',
      'auto-20261218-100000.db',
    ]);
    expect(pickAutoBackupsToPrune([], 2)).toEqual([]);
  });
});

describe('copyBackupToDir', () => {
  it('mirrors a backup into an extra folder and overwrites existing copies', () => {
    const dataDir = tempDir('bh-copy-data-');
    const extraDir = tempDir('bh-copy-extra-');
    const file = 'auto-20261220-100000.db';
    mkdirSync(backupDir(dataDir), { recursive: true });
    writeFileSync(join(backupDir(dataDir), file), 'SQLite backup bytes');

    const destination = copyBackupToDir(dataDir, file, `  ${extraDir}  `);
    expect(destination).toBe(join(extraDir, file));
    expect(readFileSync(destination, 'utf8')).toBe('SQLite backup bytes');

    writeFileSync(join(backupDir(dataDir), file), 'newer bytes');
    copyBackupToDir(dataDir, file, extraDir);
    expect(readFileSync(destination, 'utf8')).toBe('newer bytes');
  });

  it('rejects unsafe names, missing folders and missing files', () => {
    const dataDir = tempDir('bh-copy-data-');
    expect(codeOf(() => copyBackupToDir(dataDir, '../evil.db', tempDir('bh-copy-extra-')))).toBe(
      'BACKUP_INVALID',
    );
    expect(codeOf(() => copyBackupToDir(dataDir, 'auto-20261220-100000.db', '  '))).toBe(
      'BACKUP_COPY_FAILED',
    );
    expect(
      codeOf(() => copyBackupToDir(dataDir, 'auto-20261220-100000.db', 'C:\\bad\ndir')),
    ).toBe('BACKUP_COPY_FAILED');
    expect(codeOf(() => copyBackupToDir(dataDir, 'auto-20261220-100000.db', tempDir('bh-copy-extra-')))).toBe(
      'BACKUP_NOT_FOUND',
    );
  });
});

describe('settings API: scheduled backup keys', () => {
  it('GET exposes the seeded backup_auto_* defaults', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const settings = await getSettings(testDb.db);
    expect(settings.backup_auto_enabled).toBe('1');
    expect(settings.backup_on_shift_close).toBe('1');
    expect(settings.backup_auto_interval_hours).toBe('24');
    expect(settings.backup_auto_keep).toBe('7');
    expect(settings.backup_extra_dir).toBe('');
    expect(settings.backup_auto_last_at).toBe('');
  });

  it('saves valid values, trims fields and accepts boundary values', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const response = await putSettings(testDb.db, {
      backup_auto_enabled: '1',
      backup_auto_interval_hours: ' 12 ',
      backup_auto_keep: ' 3 ',
      backup_extra_dir: '  C:\\Sync Folder\\Backups  ',
    });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as Record<string, string>;
    expect(saved.backup_auto_enabled).toBe('1');
    expect(saved.backup_auto_interval_hours).toBe('12');
    expect(saved.backup_auto_keep).toBe('3');
    expect(saved.backup_extra_dir).toBe('C:\\Sync Folder\\Backups');

    const reread = await getSettings(testDb.db);
    expect(reread.backup_extra_dir).toBe('C:\\Sync Folder\\Backups');

    const boundaries: Array<Record<string, string>> = [
      { backup_auto_enabled: '0' },
      { backup_auto_enabled: '1' },
      { backup_auto_interval_hours: '1' },
      { backup_auto_interval_hours: '720' },
      { backup_auto_keep: '1' },
      { backup_auto_keep: '365' },
      { backup_extra_dir: '' },
      { backup_extra_dir: '   ' },
      { backup_extra_dir: 'd'.repeat(500) },
    ];
    for (const values of boundaries) {
      const res = await putSettings(testDb.db, values);
      expect(res.status, JSON.stringify(values)).toBe(200);
    }
    expect((await getSettings(testDb.db)).backup_extra_dir).toBe('d'.repeat(500));
  });

  it('rejects invalid values with 422 and writes nothing', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    expect(
      (
        await putSettings(testDb.db, {
          backup_auto_enabled: '1',
          backup_auto_interval_hours: '24',
          backup_auto_keep: '7',
          backup_extra_dir: 'C:\\Good',
        })
      ).status,
    ).toBe(200);

    const invalid: Array<{ key: string; value: string }> = [
      { key: 'backup_auto_enabled', value: '2' },
      { key: 'backup_auto_enabled', value: 'true' },
      { key: 'backup_auto_enabled', value: '' },
      { key: 'backup_auto_interval_hours', value: '0' },
      { key: 'backup_auto_interval_hours', value: '721' },
      { key: 'backup_auto_interval_hours', value: '-1' },
      { key: 'backup_auto_interval_hours', value: '1.5' },
      { key: 'backup_auto_interval_hours', value: 'abc' },
      { key: 'backup_auto_interval_hours', value: ' ' },
      { key: 'backup_auto_keep', value: '0' },
      { key: 'backup_auto_keep', value: '366' },
      { key: 'backup_auto_keep', value: '-1' },
      { key: 'backup_auto_keep', value: 'abc' },
      { key: 'backup_extra_dir', value: 'd'.repeat(501) },
      { key: 'backup_extra_dir', value: 'C:\\bad\npath' },
      { key: 'backup_extra_dir', value: 'C:\\bad\rpath' },
      { key: 'backup_extra_dir', value: 'C:\\bad\tpath' },
      { key: 'backup_extra_dir', value: 'C:\\bad\u0000path' },
    ];
    for (const { key, value } of invalid) {
      const response = await putSettings(testDb.db, { [key]: value });
      expect(response.status, `${key}=${JSON.stringify(value)}`).toBe(422);
      const body = (await response.json()) as {
        error: { code: string; message: string; details?: Record<string, unknown> };
      };
      expect(body.error.code, `${key}=${JSON.stringify(value)}`).toBe('VALIDATION_ERROR');
      expect(body.error.details, `${key}=${JSON.stringify(value)}`).toMatchObject({ key });
    }

    // A valid key in the same rejected batch is not written either.
    const mixed = await putSettings(testDb.db, {
      backup_auto_keep: '10',
      backup_auto_interval_hours: '0',
    });
    expect(mixed.status).toBe(422);

    const settings = await getSettings(testDb.db);
    expect(settings.backup_auto_enabled).toBe('1');
    expect(settings.backup_auto_interval_hours).toBe('24');
    expect(settings.backup_auto_keep).toBe('7');
    expect(settings.backup_extra_dir).toBe('C:\\Good');
  });

  it('refuses client writes to backup_auto_last_at', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const response = await putSettings(testDb.db, {
      backup_auto_last_at: '2026-12-20T00:00:00.000Z',
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      error: { code: string; details?: { unknownKeys?: string[] } };
    };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.unknownKeys).toEqual(['backup_auto_last_at']);
    expect(await readSetting(testDb.db, 'backup_auto_last_at')).toBe('');
  });
});

describe('runScheduledBackup', () => {
  it('does nothing when disabled or not due', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-auto-data-');
    const now = new Date('2026-12-20T10:00:00.000Z');

    await putSettings(testDb.db, { backup_auto_enabled: '0' });
    expect(await runScheduledBackup({ db: testDb.db, dataDir, now })).toEqual({ ran: false });
    expect(listBackups(dataDir)).toEqual([]);

    await putSettings(testDb.db, {
      backup_auto_enabled: '1',
      backup_auto_interval_hours: '24',
      backup_auto_keep: '7',
    });
    const lastAt = new Date(now.getTime() - 3600 * 1000).toISOString();
    await putSettings(testDb.db, { backup_auto_enabled: '1' });
    await testDb.db
      .prepare('UPDATE settings SET value = ? WHERE key = ?')
      .bind(lastAt, 'backup_auto_last_at')
      .run();

    const notDue = await runScheduledBackup({ db: testDb.db, dataDir, now });
    expect(notDue.ran).toBe(false);
    expect(listBackups(dataDir)).toEqual([]);
  });

  it('creates an auto-* backup, mirrors it, updates last_at and prunes beyond keep', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-auto-data-');
    const extraDir = tempDir('bh-auto-extra-');

    expect(
      (
        await putSettings(testDb.db, {
          backup_auto_enabled: '1',
          backup_auto_interval_hours: '1',
          backup_auto_keep: '2',
          backup_extra_dir: `  ${extraDir}  `,
        })
      ).status,
    ).toBe(200);

    const firstNow = new Date('2026-12-20T10:00:00.000Z');
    const first = await runScheduledBackup({ db: testDb.db, dataDir, now: firstNow });
    expect(first.ran).toBe(true);
    expect(first.file).toMatch(/^auto-.*\.db$/);
    expect(existsSync(join(backupDir(dataDir), first.file))).toBe(true);
    expect(first.copiedTo).toBe(join(extraDir, first.file));
    expect(existsSync(first.copiedTo)).toBe(true);
    expect(readFileSync(first.copiedTo)).toEqual(readFileSync(join(backupDir(dataDir), first.file)));
    expect(first.pruned).toEqual([]);
    expect(await readSetting(testDb.db, 'backup_auto_last_at')).toBe(firstNow.toISOString());

    // Same instant again: not due.
    const second = await runScheduledBackup({ db: testDb.db, dataDir, now: firstNow });
    expect(second.ran).toBe(false);

    // One hour later: due again, keep=2 so no prune yet.
    const secondNow = new Date(firstNow.getTime() + 3600 * 1000);
    const third = await runScheduledBackup({ db: testDb.db, dataDir, now: secondNow });
    expect(third.ran).toBe(true);
    expect(third.file).not.toBe(first.file);
    expect(third.pruned).toEqual([]);
    expect(
      (listBackups(dataDir) as Array<{ file: string }>).filter((entry) =>
        entry.file.startsWith('auto-'),
      ),
    ).toHaveLength(2);
    expect(await readSetting(testDb.db, 'backup_auto_last_at')).toBe(secondNow.toISOString());

    // Two hours later: a third auto backup arrives and the oldest is pruned.
    const thirdNow = new Date(firstNow.getTime() + 2 * 3600 * 1000);
    const fourth = await runScheduledBackup({ db: testDb.db, dataDir, now: thirdNow });
    expect(fourth.ran).toBe(true);
    expect(fourth.pruned).toEqual([first.file]);
    expect(existsSync(join(backupDir(dataDir), first.file))).toBe(false);

    const autoFiles = (listBackups(dataDir) as Array<{ file: string }>).filter((entry) =>
      entry.file.startsWith('auto-'),
    );
    expect(autoFiles).toHaveLength(2);
    expect(autoFiles.map((entry) => entry.file)).toContain(third.file);
    expect(autoFiles.map((entry) => entry.file)).toContain(fourth.file);
    expect(await readSetting(testDb.db, 'backup_auto_last_at')).toBe(thirdNow.toISOString());
  });

  it('treats an invalid last_at as due and keeps manual/pre-restore files during prune', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-auto-data-');

    await putSettings(testDb.db, {
      backup_auto_enabled: '1',
      backup_auto_interval_hours: '24',
      backup_auto_keep: '1',
    });
    await testDb.db
      .prepare('UPDATE settings SET value = ? WHERE key = ?')
      .bind('not-a-timestamp', 'backup_auto_last_at')
      .run();

    // Seed manual and safety snapshots that must never be pruned.
    mkdirSync(backupDir(dataDir), { recursive: true });
    writeFileSync(join(backupDir(dataDir), 'barhomnz-20260101-000000.db'), 'manual');
    writeFileSync(join(backupDir(dataDir), 'pre-restore-20260101-000000.db'), 'safety');

    const now = new Date('2026-12-20T10:00:00.000Z');
    const first = await runScheduledBackup({ db: testDb.db, dataDir, now });
    expect(first.ran).toBe(true);
    const later = new Date(now.getTime() + 25 * 3600 * 1000);
    const second = await runScheduledBackup({ db: testDb.db, dataDir, now: later });
    expect(second.ran).toBe(true);
    expect(second.pruned).toEqual([first.file]);

    const remaining = (listBackups(dataDir) as Array<{ file: string }>).map((entry) => entry.file);
    expect(remaining).toContain(second.file);
    expect(remaining).toContain('barhomnz-20260101-000000.db');
    expect(remaining).toContain('pre-restore-20260101-000000.db');
  });

  it('keeps the local backup when the extra-folder copy fails', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-auto-data-');
    const extraPath = join(tempDir('bh-auto-extra-'), 'not-a-directory');
    writeFileSync(extraPath, 'file blocks directory creation');

    const now = new Date('2026-12-20T10:00:00.000Z');
    const result = await runScheduledBackup({
      db: testDb.db,
      dataDir,
      now,
      settings: {
        backup_auto_enabled: '1',
        backup_auto_interval_hours: '1',
        backup_auto_keep: '7',
        backup_extra_dir: extraPath,
        backup_auto_last_at: '',
      },
    });
    expect(result.ran).toBe(true);
    expect(typeof result.file).toBe('string');
    expect(existsSync(join(backupDir(dataDir), result.file))).toBe(true);
    expect(result.copiedTo).toBeNull();
    expect(typeof result.copyError).toBe('string');
    expect(await readSetting(testDb.db, 'backup_auto_last_at')).toBe(now.toISOString());
  });

  it('returns an error object instead of throwing on broken inputs', async () => {
    const dataDir = tempDir('bh-auto-data-');
    const missingDb = await runScheduledBackup({
      db: undefined as never,
      dataDir,
      settings: { backup_auto_enabled: '1' },
    });
    expect(missingDb.ran).toBe(false);
    expect(typeof missingDb.error).toBe('string');

    const brokenDb = await runScheduledBackup({
      db: { prepare: () => ({}) } as never,
      dataDir,
      settings: { backup_auto_enabled: '1', backup_auto_last_at: '' },
    });
    expect(brokenDb.ran).toBe(false);
    expect(typeof brokenDb.error).toBe('string');
  });
});

describe('POST /api/backup mirrors to backup_extra_dir', () => {
  it('copies a manual backup to the configured extra folder', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-manual-data-');
    const extraDir = tempDir('bh-manual-extra-');

    expect((await putSettings(testDb.db, { backup_extra_dir: extraDir })).status).toBe(200);

    const surface = {
      dir: backupDir(dataDir),
      dbPath: join(dataDir, 'barhomnz.db'),
      dbSizeBytes: () => 0,
      list: () => listBackups(dataDir),
      create: () => createBackup(testDb.db, dataDir),
      copyExtra: (file: string, extra: string) => copyBackupToDir(dataDir, file, extra),
      read: () => new Uint8Array(),
      remove: (file: string) => removeBackup(dataDir, file),
      restore: async () => ({ restoredFrom: '', safetyFile: '' }),
    };
    const response = await backupApi.onRequestPostCreate({
      request: new Request('http://127.0.0.1/api/backup', { method: 'POST' }),
      env: { DB: testDb.db, BACKUP: surface },
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      file: string;
      extraCopy?: string;
      extraCopyError?: string;
    };
    expect(body.file).toMatch(/^barhomnz-.*\.db$/);
    expect(body.extraCopy).toBe(join(extraDir, body.file));
    expect(existsSync(body.extraCopy as string)).toBe(true);
    expect(body.extraCopyError).toBeUndefined();
  });

  it('still returns 201 when the extra-folder copy fails', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-manual-data-');
    const extraPath = join(tempDir('bh-manual-extra-'), 'file-not-dir');
    writeFileSync(extraPath, 'blocking file');

    expect((await putSettings(testDb.db, { backup_extra_dir: extraPath })).status).toBe(200);

    const surface = {
      dir: backupDir(dataDir),
      dbPath: join(dataDir, 'barhomnz.db'),
      dbSizeBytes: () => 0,
      list: () => listBackups(dataDir),
      create: () => createBackup(testDb.db, dataDir),
      copyExtra: (file: string, extra: string) => copyBackupToDir(dataDir, file, extra),
      read: () => new Uint8Array(),
      remove: (file: string) => removeBackup(dataDir, file),
      restore: async () => ({ restoredFrom: '', safetyFile: '' }),
    };
    const response = await backupApi.onRequestPostCreate({
      request: new Request('http://127.0.0.1/api/backup', { method: 'POST' }),
      env: { DB: testDb.db, BACKUP: surface },
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      file: string;
      extraCopy?: string;
      extraCopyError?: string;
    };
    expect(body.file).toMatch(/^barhomnz-.*\.db$/);
    expect(existsSync(join(backupDir(dataDir), body.file))).toBe(true);
    expect(body.extraCopy).toBeUndefined();
    expect(typeof body.extraCopyError).toBe('string');
  });
});

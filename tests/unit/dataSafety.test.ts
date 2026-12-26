// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMigratedDb, type TestDatabase } from './testDatabase';
// @ts-ignore -- server modules have no declaration files (imported for tests only)
import { createBackup, listBackups, previewBackup } from '../../server/backup.mjs';
// @ts-ignore
import { runBackupVerification, runShiftCloseBackup } from '../../server/backupAuto.mjs';

const open: TestDatabase[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readSetting(db: DatabaseHandle, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row ? row.value : null;
}

describe('verified backups and restore preview', () => {
  it('creates a backup that passes verification and can be previewed read-only', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-safety-');
    const created = createBackup(testDb.db, dataDir, 'manual');
    expect(typeof created.file).toBe('string');
    expect(created.sizeBytes).toBeGreaterThan(0);

    const preview = previewBackup(dataDir, created.file);
    expect(preview.file).toBe(created.file);
    expect(preview.integrity).toBe('ok');
    expect(preview.counts.products).toBe(0);
    expect(preview.counts.sales).toBe(0);
    expect(preview.counts.users).toBe(0);
    expect(preview.latestSaleAt).toBeNull();
  });

  it('refuses unsafe names for preview', async () => {
    const dataDir = tempDir('bh-safety-');
    expect(() => previewBackup(dataDir, '../evil.db')).toThrow();
  });
});

describe('shift-close backups', () => {
  it('writes a verified shift-* snapshot, records the timestamp, and respects the off switch', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-shift-');

    const off = await runShiftCloseBackup({
      db: testDb.db,
      dataDir,
      settings: { backup_on_shift_close: '0' },
    });
    expect(off.ran).toBe(false);
    expect(listBackups(dataDir)).toEqual([]);

    const now = new Date('2026-12-26T10:00:00.000Z');
    const on = await runShiftCloseBackup({
      db: testDb.db,
      dataDir,
      now,
      settings: { backup_on_shift_close: '1' },
    });
    expect(on.ran).toBe(true);
    expect(on.file.startsWith('shift-')).toBe(true);
    expect(await readSetting(testDb.db, 'backup_shift_last_at')).toBe(now.toISOString());
    expect(await readSetting(testDb.db, 'backup_last_verified_at')).toBe(now.toISOString());
    const backups = listBackups(dataDir) as Array<{ file: string }>;
    expect(backups.map((b) => b.file)).toContain(on.file);
  });
});

describe('monthly backup verification', () => {
  it('verifies the newest backup when forced and records it; skips when recent unless forced', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const dataDir = tempDir('bh-verify-');
    expect(await runBackupVerification({ db: testDb.db, dataDir, force: true })).toMatchObject({
      verified: false,
      reason: 'no-backups',
    });

    const created = createBackup(testDb.db, dataDir, 'manual');
    const now = new Date('2026-12-26T10:00:00.000Z');
    const first = await runBackupVerification({ db: testDb.db, dataDir, now, force: true });
    expect(first.verified).toBe(true);
    expect(first.file).toBe(created.file);
    expect(await readSetting(testDb.db, 'backup_last_verified_file')).toBe(created.file);
    expect(await readSetting(testDb.db, 'backup_last_verified_at')).toBe(now.toISOString());

    const soon = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const skipped = await runBackupVerification({ db: testDb.db, dataDir, now: soon });
    expect(skipped.verified).toBe(false);
    expect(skipped.reason).toBe('not-due');

    const later = new Date(now.getTime() + 31 * 24 * 3600 * 1000);
    const second = await runBackupVerification({ db: testDb.db, dataDir, now: later });
    expect(second.verified).toBe(true);
    expect(await readSetting(testDb.db, 'backup_last_verified_at')).toBe(later.toISOString());
  });
});

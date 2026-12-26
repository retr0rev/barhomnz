// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- server/backup.mjs is plain JavaScript with no declaration file
import * as backup from '../../server/backup.mjs';
// @ts-expect-error -- server/main.mjs is plain JavaScript with no declaration file
import { publishRecoveredDatabase } from '../../server/main.mjs';
// @ts-ignore -- local SQLite shim has no declaration file
import { openDatabase } from '../../server/sqlite.mjs';

describe('backup restore failure recovery', () => {
  it('falls back to the safety snapshot and lets the server publish the recovered handle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'barhomnz-restore-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const dbPath = join(dataDir, 'barhomnz.db');
    let recovered: (DatabaseHandle & { close(): void }) | null = null;
    try {
      const db = openDatabase(dbPath) as DatabaseHandle & { close(): void };
      await db.exec(
        'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
      );
      const migrationDir = join(process.cwd(), 'migrations');
      for (const file of readdirSync(migrationDir).filter((name) => name.endsWith('.sql')).sort()) {
        await db.exec(readFileSync(join(migrationDir, file), 'utf8'));
        await db
          .prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)')
          .bind(file, new Date().toISOString())
          .run();
      }
      await db
        .prepare("INSERT INTO settings (key, value) VALUES ('restore_test_marker', 'original')")
        .bind()
        .run();
      const snapshot = backup.createBackup(db, dataDir, 'snapshot-original');
      await db
        .prepare("UPDATE settings SET value = 'live-after-backup' WHERE key = 'restore_test_marker'")
        .bind()
        .run();

      let reopenCalls = 0;
      let failure: unknown;
      try {
        backup.restoreBackup({
          db,
          dataDir,
          dbPath,
          name: snapshot.file,
          reopen: (path: string) => {
            reopenCalls += 1;
            // 1: reopen after swap; 2: direct recovery attempt. Both fail so
            // the code must stage the pre-restore safety snapshot back.
            if (reopenCalls <= 2) throw new Error('simulated reopen failure');
            recovered = openDatabase(path) as DatabaseHandle & { close(): void };
            return recovered;
          },
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: 'RESTORE_FAILED' });
      expect(reopenCalls).toBe(3);
      recovered = (failure as { recoveredDb: DatabaseHandle & { close(): void } }).recoveredDb;
      expect(recovered).toBeTruthy();

      // The swapped-in backup failed to reopen, so recovery went back to the
      // pre-restore safety snapshot (which contains the live value).
      const marker = await recovered!
        .prepare("SELECT value FROM settings WHERE key = 'restore_test_marker'")
        .bind()
        .first<{ value: string }>();
      expect(marker?.value).toBe('live-after-backup');

      const env: { DB: unknown } = { DB: { closed: true } };
      const logs: string[] = [];
      expect(await publishRecoveredDatabase(env, recovered, (line: string) => logs.push(line), dataDir)).toBe(
        true,
      );
      expect(env.DB).toBe(recovered);
      const usable = await (env.DB as DatabaseHandle & { close(): void })
        .prepare("SELECT value FROM settings WHERE key = 'restore_test_marker'")
        .bind()
        .first<{ value: string }>();
      expect(usable?.value).toBe('live-after-backup');
      expect(logs.some((line) => line.includes('failed to finish recovery'))).toBe(false);
    } finally {
      try {
        recovered?.close();
      } catch {
        // Already closed.
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

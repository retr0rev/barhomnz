/**
 * Throwaway SQLite database with every migration applied, for handler-level
 * unit tests. Uses a temp file under the OS temp dir — never `data/`.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore -- server/sqlite.mjs has no declaration file (imported for tests only)
import { openDatabase } from '../../server/sqlite.mjs';

export interface TestDatabase {
  db: DatabaseHandle & { close(): void };
  cleanup(): void;
}

export async function createMigratedDb(): Promise<TestDatabase> {
  const dir = mkdtempSync(join(tmpdir(), 'barhomnz-b2-'));
  const handle = openDatabase(join(dir, 'test.db')) as DatabaseHandle & { close(): void };
  const migrationsDir = join(process.cwd(), 'migrations');
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  // Match the real migration runner: the ledger table exists on every
  // migrated database (backup validation requires it).
  await handle.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
  for (const file of files) {
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    await handle.exec(sql);
    await handle
      .prepare('INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?)')
      .bind(file, new Date().toISOString())
      .run();
  }
  return {
    db: handle,
    cleanup: () => {
      try {
        handle.close();
      } catch {
        // Already closed.
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function insertRow(
  db: DatabaseHandle,
  table: string,
  row: Record<string, unknown>,
): Promise<number> {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  const result = await db
    .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`)
    .bind(...columns.map((column) => row[column]))
    .run();
  return Number(result.meta.last_row_id);
}

export function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

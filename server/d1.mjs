/**
 * D1Database-compatible shim over Node's built-in `node:sqlite`.
 *
 * The 19 Cloudflare Pages Functions in `functions/api/**` were written
 * against D1's API. Rather than rewrite them, this shim reproduces the
 * exact surface they use so the handlers run unchanged on a local file:
 *
 *   db.prepare(sql).bind(...args)  -> Statement
 *   stmt.all<T>()                  -> { results: T[], success, meta }
 *   stmt.first<T>()                -> T | null
 *   stmt.run()                     -> { success, meta }
 *   db.batch([stmt, ...])          -> [{ success, meta }, ...]
 *   db.exec(sql)                   -> undefined (migrations)
 *
 * Semantics deliberately matched to D1 (not to node:sqlite's own API):
 *  - `.first()` returns `null`, never `undefined`.
 *  - `meta.last_row_id` maps from `lastInsertRowid`.
 *  - `undefined`/`boolean` bound values are rejected the way D1 rejects
 *    them, except booleans which D1 stores as 1/0 — so those coerce.
 *  - `batch()` is atomic: BEGIN / per-statement / COMMIT, ROLLBACK on
 *    any failure, so `on_hand >= 0` CHECK violations abort the whole
 *    unit exactly like D1 does.
 */
import { DatabaseSync } from 'node:sqlite';

/** D1 rejects `undefined` bindings; it errors rather than storing NULL. */
function normalizeArg(value) {
  if (value === undefined) {
    throw new TypeError(
      'D1_TYPE_ERROR: undefined is not a valid binding (use null for SQL NULL)',
    );
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function metaOf(result, startedAt) {
  return {
    duration: Number(process.hrtime.bigint() - startedAt) / 1e6,
    changes: result ? Number(result.changes ?? 0) : 0,
    last_row_id: result ? Number(result.lastInsertRowid ?? 0) : 0,
    changed_db: result ? Number(result.changes ?? 0) > 0 : false,
    rows_read: 0,
    rows_written: result ? Number(result.changes ?? 0) : 0,
    size_after: 0,
  };
}

class Statement {
  #db;
  #sql;
  #args = [];

  constructor(db, sql, args = []) {
    this.#db = db;
    this.#sql = sql;
    this.#args = args;
  }

  /** D1: returns a NEW statement with these bindings (immutable). */
  bind(...args) {
    return new Statement(this.#db, this.#sql, args.map(normalizeArg));
  }

  #prepared() {
    return this.#db.raw.prepare(this.#sql);
  }

  /** D1 `.all()` — always an envelope, even for non-SELECT statements. */
  async all() {
    const startedAt = process.hrtime.bigint();
    const stmt = this.#prepared();
    let rows;
    try {
      rows = stmt.all(...this.#args);
    } catch (err) {
      // A statement with no result set (INSERT/UPDATE) throws in
      // node:sqlite when used with .all(); fall back to run() so the
      // envelope still matches D1's shape.
      if (!/does not return|no results|not a reader/i.test(String(err?.message))) {
        throw err;
      }
      const result = stmt.run(...this.#args);
      return { success: true, results: [], meta: metaOf(result, startedAt) };
    }
    return {
      success: true,
      results: rows.map((row) => ({ ...row })),
      meta: metaOf(null, startedAt),
    };
  }

  /** D1 `.first()` — the first row, or `null`. */
  async first(column) {
    const stmt = this.#prepared();
    const row = stmt.get(...this.#args);
    if (row === undefined) return null;
    if (column !== undefined) return row?.[column] ?? null;
    return { ...row };
  }

  /** D1 `.run()` — mutation envelope with `meta.last_row_id`. */
  async run() {
    const startedAt = process.hrtime.bigint();
    const result = this.#prepared().run(...this.#args);
    return { success: true, meta: metaOf(result, startedAt) };
  }

  /** D1 `.raw()` — arrays of arrays instead of objects. */
  async raw() {
    const stmt = this.#prepared();
    const rows = stmt.all(...this.#args);
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return rows.map((row) => columns.map((key) => row[key]));
  }
}

export class LocalD1 {
  #raw;
  #inBatch = false;

  constructor(filename) {
    this.#raw = new DatabaseSync(filename);
    // Match D1's defaults: FK enforcement on, WAL for concurrent reads.
    this.#raw.exec('PRAGMA foreign_keys = ON');
    this.#raw.exec('PRAGMA journal_mode = WAL');
    this.#raw.exec('PRAGMA busy_timeout = 5000');
  }

  get raw() {
    return this.#raw;
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  /** D1 `exec()` — multi-statement DDL/text, used by the migrator. */
  async exec(sql) {
    this.#raw.exec(sql);
    return { count: 0, duration: 0 };
  }

  /** D1 `batch()` — atomic: all statements commit or none do. */
  async batch(statements) {
    const results = [];
    this.#raw.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of statements) {
        results.push(await statement.run());
      }
      this.#raw.exec('COMMIT');
      return results;
    } catch (err) {
      try {
        this.#raw.exec('ROLLBACK');
      } catch {
        // Rollback failure must not mask the original error.
      }
      throw err;
    }
  }

  /** Not part of the D1 surface the handlers use; here for completeness. */
  async dump() {
    throw new Error('dump() is not implemented in the local shim');
  }

  /**
   * D1 read-replication sessions have no meaning for a local single-file
   * database. Present so `LocalD1` is structurally assignable to
   * `D1Database`; the "session" is just this connection.
   */
  withSession(_constraint) {
    return this;
  }

  close() {
    this.#raw.close();
  }
}

/** Open (creating if needed) the local shop database. */
export function openDatabase(filename) {
  return new LocalD1(filename);
}

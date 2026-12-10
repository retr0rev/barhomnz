/**
 * Ambient types for the D1-compatible SQLite shim (`d1.mjs`).
 *
 * The shim deliberately mirrors the subset of `D1Database` the Pages
 * Functions use, so `LocalD1` can be handed to handlers where a
 * `D1Database` is expected.
 */

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: {
    duration: number;
    changes: number;
    last_row_id: number;
    changed_db: boolean;
    rows_read: number;
    rows_written: number;
    size_after: number;
  };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  run(): Promise<{ success: boolean; meta: D1Result['meta'] }>;
  raw(): Promise<unknown[][]>;
}

export declare class LocalD1 {
  constructor(filename: string);
  prepare(sql: string): D1PreparedStatementLike;
  exec(sql: string): Promise<{ count: number; duration: number }>;
  batch(statements: D1PreparedStatementLike[]): Promise<{ success: boolean; meta: D1Result['meta'] }[]>;
  dump(): Promise<never>;
  withSession(constraint?: unknown): LocalD1;
  close(): void;
  readonly raw: unknown;
}

export declare function openDatabase(filename: string): LocalD1;

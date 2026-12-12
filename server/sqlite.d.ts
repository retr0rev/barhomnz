/**
 * Ambient types for the SQLite shim (`sqlite.mjs`).
 *
 * The shim deliberately mirrors the subset of the database surface the API
 * handlers use, so `LocalDatabase` can be handed to them where a
 * `DatabaseHandle` is expected.
 */

export interface QueryResult<T = Record<string, unknown>> {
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

export interface PreparedStatementLike {
  bind(...values: unknown[]): PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<QueryResult<T>>;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  run(): Promise<{ success: boolean; meta: QueryResult['meta'] }>;
  raw(): Promise<unknown[][]>;
}

export declare class LocalDatabase {
  constructor(filename: string);
  prepare(sql: string): PreparedStatementLike;
  exec(sql: string): Promise<{ count: number; duration: number }>;
  batch(statements: PreparedStatementLike[]): Promise<{ success: boolean; meta: QueryResult['meta'] }[]>;
  dump(): Promise<never>;
  withSession(constraint?: unknown): LocalDatabase;
  close(): void;
  readonly raw: unknown;
}

export declare function openDatabase(filename: string): LocalDatabase;

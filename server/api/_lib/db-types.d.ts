/**
 * Ambient types for the local SQLite shim (`server/sqlite.mjs`).
 *
 * The handlers in this tree were originally written against a hosted
 * database API; they now run on the shim, which reproduces exactly the
 * surface below. Declaring it locally keeps the dependency footprint empty
 * while preserving type safety for anyone who type-checks this directory.
 */

interface QueryResult<T = Record<string, unknown>> {
  results: T[]
  success: boolean
  meta: {
    duration: number
    changes: number
    last_row_id: number
    changed_db: boolean
    rows_read: number
    rows_written: number
    size_after: number
  }
}

interface PreparedStatement {
  bind(...values: unknown[]): PreparedStatement
  all<T = Record<string, unknown>>(): Promise<QueryResult<T>>
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>
  run(): Promise<{ success: boolean; meta: QueryResult['meta'] }>
  raw(): Promise<unknown[][]>
}

interface DatabaseHandle {
  prepare(sql: string): PreparedStatement
  batch(statements: PreparedStatement[]): Promise<{ success: boolean; meta: QueryResult['meta'] }[]>
  exec(sql: string): Promise<{ count: number; duration: number }>
  dump(): Promise<never>
}

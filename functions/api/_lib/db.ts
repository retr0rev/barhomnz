/// <reference types="@cloudflare/workers-types" />

/**
 * Minimal D1 access helper (Task 3). Later tasks extend this module
 * (prepared-statement and batch helpers); for now it just surfaces the
 * `DB` binding so handlers don't reach into `env` ad hoc.
 *
 * The `D1Database` type comes from `@cloudflare/workers-types` (pulled
 * in by the reference above — wrangler brings it transitively). Callers
 * pass the whole Pages `env`; only the `DB` binding is read.
 */
export function dbFromEnv(env: { DB: D1Database }): D1Database {
  return env.DB;
}

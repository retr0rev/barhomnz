/**
 * Minimal database access helper (Task 3). Later tasks extend this module
 * (prepared-statement and batch helpers); for now it just surfaces the
 * `DB` handle so handlers don't reach into `env` ad hoc.
 *
 * Callers pass the whole server `env`; only the `DB` binding is read.
 */
export function dbFromEnv(env: { DB: DatabaseHandle }): DatabaseHandle {
  return env.DB;
}

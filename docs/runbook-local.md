# Barhomnz — Local Runbook

Local development and test rehearsal only (spec §10): Vite build +
`wrangler pages dev` + local D1. Nothing here touches remote
Cloudflare resources, and no `wrangler login` is needed for local work.
Remote database/Pages creation and deploy require explicit owner
approval (see `docs/runbook-deploy.md`, Task 18).

All commands are Windows PowerShell, run from the repository root
unless stated otherwise.

## Prerequisites

- Node.js 18 or newer (the test suites use global `fetch`; developed
  against Node 24 / npm 11) and npm.
- Dependencies installed once:

  ```powershell
  npm install
  ```

- A free TCP port for the dev server (8797 below; the API suites
  historically used 8788/8789/8791/8792/8793/8795 — see the suite
  table). Check first:

  ```powershell
  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object LocalPort -eq 8797
  ```

  No output means the port is free.

## Fresh local DB reset

Use this before the E2E rehearsal (and to recover from a wedged local
database). It deletes **all local data** — products, sales, shifts —
and recreates the schema from `migrations/`. The database starts
empty except the seeded `settings` rows (timezone `Asia/Damascus`,
shop name). There is no seed catalog (spec C8).

1. **Stop any running dev server first** (Ctrl+C in the terminal
   running `wrangler pages dev`). Deleting state while Wrangler is
   running leaves it holding deleted SQLite files; do not do it.
2. Delete the local state directory. Verified on this machine: the
   local D1 lives under `.wrangler\state\v3\d1\` inside
   `.wrangler\state`, so removing `.wrangler\state` resets every
   local binding at once:

   ```powershell
   if (Test-Path .wrangler\state) { Remove-Item -Recurse -Force .wrangler\state }
   ```

3. Recreate and migrate the local database:

   ```powershell
   npm run db:migrate:local
   ```

   (`wrangler d1 migrations apply barhomnz --local`.)

## Build and serve

```powershell
npm run build
npx wrangler pages dev dist --port 8797
```

Leave the server running in its own terminal. Wait for Wrangler's
"Ready on http://localhost:8797" line, then (optional smoke check in
a second terminal):

```powershell
Invoke-RestMethod http://127.0.0.1:8797/api/health
# → @{ ok = True }
```

Local requests run under the fixed local owner identity
(`owner@local`); no login or headers are needed.

## E2E critical-flow rehearsal

Requires the fresh DB + running server above. The script
(`tests/e2e/critical-flow.mjs`) walks the full money path with fixed
fixtures — rates → category → supplier → products → purchase →
adjustment → shift open → cash/SYP/ShamCash sales (incl. the
duplicate-ShamCash warning + idempotent retry) → refund → daily &
profit reports → shift close/reconciliation → inventory KPIs — and
asserts absolute values at every step. Because the fixtures are
fixed, it is **not re-runnable against a used database**: reset per
above before each run.

```powershell
$env:TEST_BASE_URL = 'http://127.0.0.1:8797'
node tests/e2e/critical-flow.mjs
```

Expected: `Step 1 PASS` … `Step 16 PASS`, a final
`205/205 checks passed.` line, `critical-flow.mjs: ALL GREEN`, and
exit code 0. Any failed check prints `FAIL` with expected vs actual
and the script exits non-zero.

Clear the override when done: `Remove-Item Env:TEST_BASE_URL`.

## Unit tests

No server or database needed:

```powershell
npm test
```

## API integration suites — run sequentially, never in parallel

Every suite in `tests/api/` talks to one shared local D1 and fights
over the single open shift (one open shift at a time is a hard
invariant): each suite closes any stale shift and opens its own, so
two suites running at once close each other's shifts mid-run and
fail spuriously. **Run one suite at a time, to completion, including
the E2E rehearsal above.**

Each suite defaults to its own port and reads its own base-URL env
var (the names are not uniform — use the one listed). Either start
the server on the suite's default port, or point its env var at the
server you already have:

| Suite | Port / env handling (as found in the file) | Command (PowerShell) |
|---|---|---|
| `tests/api/catalog.mjs` | `CATALOG_BASE_URL` ?? `http://127.0.0.1:8788` | `$env:CATALOG_BASE_URL='http://127.0.0.1:8797'; node tests/api/catalog.mjs` |
| `tests/api/adjustments.mjs` | `TEST_BASE_URL` ?? `http://127.0.0.1:8789` | `$env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/api/adjustments.mjs` |
| `tests/api/purchases.mjs` | `PURCHASES_BASE_URL` ?? `http://127.0.0.1:8788` | `$env:PURCHASES_BASE_URL='http://127.0.0.1:8797'; node tests/api/purchases.mjs` |
| `tests/api/shifts.mjs` | `API_BASE` ?? `http://127.0.0.1:8788` | `$env:API_BASE='http://127.0.0.1:8797'; node tests/api/shifts.mjs` |
| `tests/api/sales.mjs` | `TEST_BASE_URL` ?? `http://127.0.0.1:8791` | `$env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/api/sales.mjs` |
| `tests/api/refunds.mjs` | `TEST_BASE_URL` ?? `http://127.0.0.1:8792` | `$env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/api/refunds.mjs` |
| `tests/api/reports.mjs` | `TEST_BASE_URL` ?? `http://127.0.0.1:8793` | `$env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/api/reports.mjs` |
| `tests/api/concurrency.mjs` | `TEST_BASE_URL` ?? `http://127.0.0.1:8795` | `$env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/api/concurrency.mjs` |
| `tests/e2e/critical-flow.mjs` | `TEST_BASE_URL` ?? `http://127.0.0.1:8797` | `$env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/e2e/critical-flow.mjs` (fresh DB only) |

Notes:

- The `??` defaults assume a server on that port; the env override
  is the supported way to run everything against one server.
- Suites other than the E2E rehearsal are re-runnable against a used
  database (random-suffix fixtures, delta/baseline assertions) and
  close any shift they leave open. Only `critical-flow.mjs` needs
  the fresh reset.
- `npm run cf:dev` is a shortcut for `wrangler pages dev dist
  --port 8788` if you prefer the suites' most common default port.
- Unset overrides between runs (`Remove-Item Env:<NAME>`) so a stale
  `TEST_BASE_URL` doesn't silently redirect a later suite.

## Stop the server and verify ports are free

Ctrl+C in the server terminal, then confirm nothing is left
listening on the ports used above:

```powershell
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object LocalPort -in 8788,8789,8791,8792,8793,8795,8797 |
  Format-Table LocalAddress, LocalPort, OwningProcess
```

No rows = clean. If a row remains, it names the owning process;
stop it only if it is the Wrangler dev server you started
(`Stop-Process -Id <OwningProcess>`).

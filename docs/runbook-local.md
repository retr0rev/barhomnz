# Barhomnz — Local Desktop Runbook

Everything runs on this machine: one Tauri window, a bundled Node sidecar on
`127.0.0.1:8787`, and one SQLite file. There is no server to deploy and no
account to sign in to anywhere outside the app.

All commands are Windows PowerShell, run from the repository root.

## Prerequisites

- Node.js 22+ and npm.
- Dependencies installed once:

  ```powershell
  npm install
  ```

## Run the app (development)

```powershell
npm run local
```

This bundles `server/main.mjs` + `server/api/**` into `server/dist/`, opens
`data\barhomnz.db` (creating and migrating it on first run), seeds the owner
account if the database is empty, and serves the built UI at
`http://127.0.0.1:8787`.

The UI itself is built separately (the server serves `dist/`):

```powershell
npm run build          # tsc + vite build
```

For the packaged desktop shell with hot reload of the UI:

```powershell
npm run app            # tauri dev
```

First sign-in: the owner account is seeded once as `Ahmad` / `Ahmad123##` —
**change it in Settings → Change password** on the first run.

## Reset the local database

Stops the data by deleting the file; everything (products, sales, shifts,
users) starts over, and migrations re-run on the next start.

1. Stop the server (Ctrl+C, or close the Tauri window).
2. Delete the data file and its sidecars:

   ```powershell
   Remove-Item -Force data\barhomnz.db, data\barhomnz.db-wal, data\barhomnz.db-shm -ErrorAction SilentlyContinue
   ```

3. Start again: `npm run local`.

Backups live in `data\backups\` (in the installed app: the same `backups`
folder next to the database in the app-data directory). Deleting the data
file does not delete backups.

## Unit tests

No server needed:

```powershell
npm test
```

## Backup / restore suite

This is the integration suite written for the desktop server. It logs in with
the seeded owner, takes a snapshot, writes a marker product, restores the
snapshot, and checks the marker is gone.

With `npm run local` running:

```powershell
node tests/api/backup.mjs
# or: $env:TEST_BASE_URL='http://127.0.0.1:8787'; node tests/api/backup.mjs
# credentials: $env:BH_USER / $env:BH_PASS if the password was changed
```

## Legacy API suites

`tests/api/{catalog,adjustments,purchases,shifts,sales,refunds,reports,concurrency}.mjs`
and `tests/e2e/critical-flow.mjs` were written for the pre-desktop web build,
where the local server ran without a login. The desktop server requires a
session cookie for every `/api/*` route, so these suites return `401` until
they are given a login bootstrap. They are kept for reference; do not treat
them as part of the desktop verification loop.

## Stop and check the port

```powershell
Get-NetTCPConnection -State Listen -LocalPort 8787 -ErrorAction SilentlyContinue |
  Format-Table LocalAddress, LocalPort, OwningProcess
```

No rows = clean. The sidecar exits by itself when the Tauri window closes; in
development it also exits when the parent process disappears.

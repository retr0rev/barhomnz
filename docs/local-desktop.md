# Barhomnz — local desktop app

## Where things live

| What | Path |
| --- | --- |
| **Project (source)** | `C:\Users\MFSYR\OneDrive\Documents\Barhomnz` |
| **Installer to share** | `C:\Users\MFSYR\OneDrive\Documents\Barhomnz\src-tauri\target\release\bundle\nsis\Barhomnz_0.1.0_x64-setup.exe` |
| **Installed app** | `C:\Users\MFSYR\AppData\Local\Barhomnz\barhomnz.exe` |
| **Your shop data (back this up)** | `C:\Users\MFSYR\AppData\Roaming\com.barhomnz.pos\barhomnz.db` |
| **Startup / server logs** | `C:\Users\MFSYR\AppData\Roaming\com.barhomnz.pos\startup.log`, `server.log` |

## Printing

Receipts print through the browser/WebView2 print dialog onto an **80mm**
roll (`@page { size: 80mm auto }`), so a thermal receipt printer works out
of the box, and A4 also works. Only the receipt is printed — the app UI is
excluded by print-only CSS.

## PDF / CSV exports

The Tauri webview cannot save `blob:` downloads, so exports go through a
Rust command that opens a **native Save dialog**. If saving ever fails,
check `startup.log` and confirm the capability grants `allow-save-file`
(`src-tauri/capabilities/default.json`).

The shop app is fully local. No Cloudflare, no Worker, no deploy: the UI
and API run on `127.0.0.1` inside a Tauri window, backed by one SQLite
file. The machine needs nothing installed — Node, the server bundle and
the migrations are all packaged inside the installer.

## Architecture

```
┌──────────────────────── Tauri window (WebView2) ───────────────────────┐
│  http://127.0.0.1:8787                                                 │
└───────────────────────────────┬────────────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────────────┐
│  server/main.mjs  (bundled, runs on the packaged node.exe)             │
│   ├── dist/            the React UI                                    │
│   ├── functions/api/** the original Pages handlers, unchanged           │
│   └── server/d1.mjs    D1-compatible shim over node:sqlite              │
└───────────────────────────────┬────────────────────────────────────────┘
                                │
                    %APPDATA%\com.barhomnz.pos\barhomnz.db
```

The Cloudflare handlers were **not rewritten**. `server/d1.mjs`
reproduces the exact D1 surface they call (`prepare/bind/all/first/run/batch/exec`),
so the same code that ran on Pages now runs against a local file.

## Sign in

The app is gated by username + password. The account is seeded once:

```bash
npm run seed -- --username Ahmad --password 'Ahmad123##'
```

- Passwords are stored as PBKDF2-SHA256 (`pbkdf2-sha256$iterations$salt$hash`),
  never plaintext.
- The session is an opaque cookie; only its SHA-256 is stored, so a leaked
  database row cannot be replayed.
- Change the password in **Settings → Change password** (requires the
  current password). That bumps `password_version` and instantly revokes
  every existing session.

To reset the password from the command line:

```bash
npm run seed -- --username Ahmad --password 'NewPass123' --reset
```

## Development

```bash
npm install
npm run build          # UI -> dist/
npm run server:build   # bundle server + handlers -> server/dist/
npm run local          # serve http://127.0.0.1:8787 (browser)
```

Useful scripts:

| Script | Purpose |
|---|---|
| `npm run local` | Run the local server (browser use) |
| `npm test` | Unit tests (vitest) |
| `npm run verify:auth` | Auth/session checks against real SQLite |
| `npm run seed` | Create/reset the owner account |
| `npm run icons` | Regenerate app icons |
| `npm run stage` | Copy runtime files into `src-tauri/app-resources/` |

## Building the installer

```bash
scripts\tauri.cmd build
```

Output: `src-tauri/target/release/bundle/nsis/Barhomnz_0.1.0_x64-setup.exe`

`scripts\tauri.cmd` loads the MSVC environment first. That is required:
Git-bash ships a GNU `link.exe` that shadows MSVC's linker, and rustc
fails with `link: extra operand` without `vcvars64.bat` applied.

## What the user gets

Hand the shop PC the `*-setup.exe`. It installs to the current user's
profile, creates a Start-menu shortcut, and needs **no** Rust, Node, or
Visual Studio on that machine — only Windows 10/11 with WebView2
(built into Windows 11; the installer fetches it on Windows 10).

Data lives in `%APPDATA%\com.barhomnz.pos\barhomnz.db`. Back that file
up to back up the shop.

## Security posture

- Server binds `127.0.0.1` only — not reachable from the network.
- Every `/api/*` route except `login`/`logout`/`me`/`health` requires a
  valid session; the SPA shell is never mounted while signed out.
- Mutations require same-origin `application/json` (CSRF guard retained
  from the Pages middleware).
- Login failures are uniform (`401 INVALID_CREDENTIALS`) for unknown user
  and wrong password, with a dummy PBKDF2 verify to flatten timing.

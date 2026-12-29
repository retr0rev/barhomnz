/**
 * Local application server for Barhomnz (Tauri sidecar).
 *
 * Serves the shop app offline with:
 *  - the unchanged React bundle in `dist/`
 *  - the `server/api/**` handlers, fed a SQLite-backed shim
 *  - a single SQLite file on disk
 *
 * Binds to 127.0.0.1 only — never 0.0.0.0 — so the shop app is not
 * reachable from the network. The Tauri window loads this origin; no
 * port is ever exposed externally.
 */
import { createServer } from 'node:http';
import { readFile, stat, mkdir, readdir } from 'node:fs/promises';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join, extname, dirname, relative, isAbsolute, sep, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { openDatabase } from './sqlite.mjs';
import {
  MAX_REQUEST_BODY_BYTES,
  RequestBodyTooLargeError,
  readBodyLimited,
} from './requestBody.mjs';
import {
  backupDir,
  copyBackupToDir,
  createBackup,
  listBackups,
  previewBackup,
  readBackupFile,
  removeBackup,
  restoreBackup,
} from './backup.mjs';
import { runBackupVerification, runScheduledBackup, runShiftCloseBackup } from './backupAuto.mjs';
import { resolveRoute } from './routes.mjs';
import { onRequest as authMiddleware } from './api/_middleware.ts';
import { hashPassword } from './api/_lib/password.ts';
import { normalizePathname } from './api/_lib/path.ts';
import { normalizeLegacyAutoSypRate, syncSpTodayRate } from './api/_lib/autoRates.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Locate the project root. Works both for the source entry
 * (`server/main.mjs`) and the bundled entry (`server/dist/server.mjs`):
 * walk up until a directory holds both `package.json` and `migrations/`.
 */
function findRoot(start) {
  let dir = start;
  for (let depth = 0; depth < 6; depth += 1) {
    const hasPkg = existsSync(join(dir, 'package.json'));
    const hasMigrations = existsSync(join(dir, 'migrations'));
    if (process.env.BARHOMNZ_DEBUG_ROOT === '1') {
      console.log(`[root] probe ${dir} package.json=${hasPkg} migrations=${hasMigrations}`);
    }
    if (hasPkg && hasMigrations) return dir;
    const parent = resolvePath(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const ROOT = process.env.BARHOMNZ_ROOT ?? findRoot(HERE);

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

/** Determine the external protocol (respecting reverse-proxy X-Forwarded-Proto). */
function requestProtocol(req) {
  const forwarded = req.headers['x-forwarded-proto'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof first === 'string' && first.split(',')[0].trim().toLowerCase() === 'https') {
    return 'https';
  }
  return 'http';
}

/** Headers applied to every static response. */
function staticSecurityHeaders(contentType, allowIframe = false) {
  const framePolicy = allowIframe ? '' : "; frame-ancestors 'none'";
  return {
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
      "worker-src 'self' blob:; frame-src 'self' blob:; base-uri 'self'; " +
      `form-action 'self'; object-src 'none'${framePolicy}`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Type': contentType,
  };
}

/** Local clock stamp for pre-migration snapshots, e.g. `20261213-184502`. */
function backupStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** Quote a filesystem path for a SQL string literal. */
function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Snapshot a live database into `<dataDir>/backups/pre-migration-<stamp>.db`
 * before pending migrations run. Best-effort: a failure is logged and the
 * migrations still proceed (they are additive and covered by tests).
 */
async function createPreMigrationBackup(db, log, dataDir) {
  try {
    const dir = join(dataDir, 'backups');
    mkdirSync(dir, { recursive: true });
    const stamp = backupStamp();
    let file = `pre-migration-${stamp}.db`;
    if (existsSync(join(dir, file))) {
      for (let index = 2; index < 1000; index += 1) {
        const candidate = `pre-migration-${stamp}-${index}.db`;
        if (!existsSync(join(dir, candidate))) {
          file = candidate;
          break;
        }
      }
    }
    const path = join(dir, file);
    await db.exec(`VACUUM INTO ${sqlString(path)}`);
    log(`[db] pre-migration backup: ${path}`);
    return path;
  } catch (error) {
    log(`[db] pre-migration backup failed (continuing): ${error?.message ?? error}`);
    return null;
  }
}

/**
 * Apply every `.sql` file in `migrations/` exactly once, tracked in a
 * `_migrations` table. Files are applied in filename order.
 *
 * When a database that already has applied migrations is about to receive
 * pending ones, a full snapshot is written to `<dataDir>/backups/` first.
 */
export async function applyMigrations(db, log, dataDir) {
  const write = log ?? ((msg) => console.log(msg));
  const dir = join(ROOT, 'migrations');
  if (!existsSync(dir)) {
    write(`[db] no migrations directory at ${dir}; skipping`);
    return;
  }
  await db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');

  const applied = new Set(
    (
      await db.prepare('SELECT name FROM _migrations').all()
    ).results.map((row) => row.name),
  );

  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const pending = files.filter((file) => !applied.has(file));
  if (pending.length > 0 && applied.size > 0 && dataDir) {
    await createPreMigrationBackup(db, write, dataDir);
  }
  for (const file of pending) {
    const rawSql = await readFile(join(dir, file), 'utf8');
    const sql = rawSql.replace(/^\uFEFF/, '');
    write(`[db] applying ${file}`);
    // The schema change AND its `_migrations` bookkeeping commit in one
    // transaction: a crash can never leave a migration applied but untracked
    // (which would re-run it) or tracked but not applied.
    const appliedAt = new Date().toISOString();
    const ledger = `INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES ('${String(file).replace(/'/g, "''")}', '${appliedAt}');`;
    const hasOwnTx = /^\s*BEGIN\b/im.test(sql);
    let script;
    if (hasOwnTx) {
      const commits = [...sql.matchAll(/^\s*COMMIT\s*;\s*$/gim)];
      if (commits.length === 0) {
        throw new Error(`Migration ${file} opens a transaction but has no COMMIT`);
      }
      const last = commits[commits.length - 1];
      script = `${sql.slice(0, last.index)}${ledger}\n${sql.slice(last.index)}`;
    } else {
      script = `BEGIN IMMEDIATE;\n${sql}\n${ledger}\nCOMMIT;`;
    }
    // exec() runs multi-statement scripts; the shim maps to raw exec.
    // Migrations that open their own transaction (0006 rebuilds products)
    // now carry the ledger insert inside that same transaction; the others
    // are wrapped above. Roll back on failure so the next launch retries and
    // restore the foreign-key guard in case the migration disabled it.
    try {
      await db.exec(script);
    } catch (error) {
      try {
        await db.exec('ROLLBACK');
      } catch {
        // No active transaction (the failure came before BEGIN).
      }
      await db.exec('PRAGMA foreign_keys = ON');
      throw error;
    }
  }
  write(`[db] migrations up to date (${files.length} file(s))`);
}

/**
 * Create the owner account on first run so a freshly installed app is
 * usable without any command line.
 *
 * Only runs when the `users` table is empty, so it can never overwrite a
 * password the owner has since changed. The initial credentials are the
 * ones handed over with the app; the owner is expected to change the
 * password from Settings on first sign-in.
 */
async function ensureOwner(db, log) {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM users').first();
  if (Number(row?.n ?? 0) > 0) return;

  const username = process.env.BARHOMNZ_OWNER_USER ?? 'Ahmad';
  const password = process.env.BARHOMNZ_OWNER_PASSWORD ?? 'Ahmad123##';

  const hash = await hashPassword(password);
  await db
    .prepare(
      `INSERT INTO users (username, password_hash, password_version)
       VALUES (?, ?, 1)`,
    )
    .bind(username, hash)
    .run();
  log(`[auth] created first-run owner "${username}" — change this password in Settings`);
}

/**
 * Publish a recovered handle after a failed restore and bring its schema up
 * to date. Returns true when the handle was adopted. Recovery migration
 * errors are logged but do not hide the original restore failure.
 */
export async function publishRecoveredDatabase(env, recovered, log, dataDir) {
  if (!recovered) return false;
  env.DB = recovered;
  try {
    await applyMigrations(env.DB, log, dataDir);
    await ensureOwner(env.DB, log);
  } catch (recoveryError) {
    log(
      `[db] failed to finish recovery after restore error: ${
        recoveryError?.message ?? recoveryError
      }`,
    );
  }
  return true;
}

/** Build a web `Request` from the Node request. */
async function toWebRequest(req, body, requestUrl) {
  const proto = requestProtocol(req);
  const url =
    requestUrl ??
    new URL(req.url ?? '/', `${proto}://${req.headers.host ?? `${DEFAULT_HOST}:${DEFAULT_PORT}`}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else headers.set(key, value);
  }
  const method = (req.method ?? 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD' && body.length > 0;
  return new Request(url.toString(), { method, headers, body: hasBody ? body : undefined });
}

/** Write a web `Response` back to the Node response. */
async function sendWebResponse(nodeRes, response) {
  const buffer = Buffer.from(await response.arrayBuffer());
  const headers = {};
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    headers[key] = value;
  }
  // getSetCookie() keeps multiple cookies distinct (login + logout).
  const cookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
  // All headers must be handed to writeHead at once; Node rejects
  // appendHeader() after the headers have been flushed.
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  nodeRes.writeHead(response.status, headers);
  nodeRes.end(buffer);
}

/** Serve a file from `dist/`, falling back to index.html for SPA routes. */
async function serveStatic(nodeRes, pathname, distDir, allowIframe = false) {
  let relative = decodeURIComponent(pathname).replace(/^\/+/, '');
  if (relative === '') relative = 'index.html';

  // Reject traversal: the resolved path must stay inside dist/.
  const candidate = resolvePath(distDir, relative);
  if (!isInsideDirectory(distDir, candidate)) {
    nodeRes.writeHead(403, { 'Content-Type': 'text/plain' });
    nodeRes.end('Forbidden');
    return;
  }

  let filePath = candidate;
  let fileStat = existsSync(filePath) ? await stat(filePath) : null;
  if (fileStat?.isDirectory()) {
    filePath = join(filePath, 'index.html');
    fileStat = existsSync(filePath) ? await stat(filePath) : null;
  }

  // SPA fallback: unknown non-asset paths render the shell.
  if (!fileStat) {
    if (extname(relative) !== '') {
      nodeRes.writeHead(404, { 'Content-Type': 'text/plain' });
      nodeRes.end('Not found');
      return;
    }
    filePath = join(distDir, 'index.html');
    fileStat = await stat(filePath);
  }

  const ext = extname(filePath);
  const contentType = MIME[ext] ?? 'application/octet-stream';
  const body = await readFile(filePath);
  const headers = staticSecurityHeaders(contentType, allowIframe);
  headers['Content-Length'] = String(body.length);
  if (ext === '.html') headers['Cache-Control'] = 'no-cache';
  else if (filePath.includes(`${'assets'}`)) {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  } else headers['Cache-Control'] = 'no-cache';

  nodeRes.writeHead(200, headers);
  nodeRes.end(body);
}

/** True when `target` is the root directory or a child of `root`. */
function isInsideDirectory(root, target) {
  const rel = relative(root, target);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Start the local server. Returns `{ server, db, port }` so the caller
 * (Tauri sidecar or `npm run local`) can shut it down cleanly.
 */
export async function startServer(options = {}) {
  const log = options.log ?? ((msg) => console.log(msg));
  const host = options.host ?? process.env.BARHOMNZ_HOST ?? DEFAULT_HOST;
  const port = Number(options.port ?? process.env.PORT ?? process.env.BARHOMNZ_PORT ?? DEFAULT_PORT);
  const allowIframe =
    options.allowIframe ?? (process.env.BARHOMNZ_ALLOW_IFRAME === '1' || host === '0.0.0.0');
  const dataDir = options.dataDir ?? process.env.BARHOMNZ_DATA ?? join(ROOT, 'data');
  const distDir = options.distDir ?? join(ROOT, 'dist');

  await mkdir(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'barhomnz.db');

  const db = openDatabase(dbPath);
  await applyMigrations(db, log, dataDir);
  await ensureOwner(db, log);
  await normalizeLegacyAutoSypRate(db, new Date(), log);
  log(`[db] ${dbPath}`);

  if (!existsSync(join(distDir, 'index.html'))) {
    log('[warn] dist/index.html missing — run `npm run build` first');
  }

  const env = { DB: db, ENVIRONMENT: 'local' };

  /*
   * Backup surface for `server/api/backup.ts`. The handlers live in the
   * shared `server/api` tree (no Node imports there), so all filesystem
   * work stays in this process and is injected here.
   */
  env.BACKUP = {
    dataDir,
    dbPath,
    dir: backupDir(dataDir),
    dbSizeBytes: () => {
      try {
        return statSync(dbPath).size;
      } catch {
        return 0;
      }
    },
    list: () => listBackups(dataDir),
    create: () => createBackup(env.DB, dataDir),
    copyExtra: (file, extraDir) => copyBackupToDir(dataDir, file, extraDir),
    preview: (name) => previewBackup(dataDir, name),
    onShiftClosed: async () => {
      const result = await runShiftCloseBackup({ db: env.DB, dataDir, log });
      if (result.ran) {
        log(`[backup-shift] created ${result.file}${result.copiedTo ? ` (copied to ${result.copiedTo})` : ''}${result.error ? ` — ${result.error}` : ''}`);
      } else if (result.error) {
        log(`[backup-shift] skipped — ${result.error}`);
      }
      return result;
    },
    read: (name) => readBackupFile(dataDir, name),
    remove: (name) => removeBackup(dataDir, name),
    restore: async (name) => {
      let result;
      try {
        result = restoreBackup({
          db: env.DB,
          dataDir,
          dbPath,
          name,
          reopen: openDatabase,
        });
      } catch (error) {
        // restoreBackup always tries to hand back a usable handle on failure
        // (either the unchanged live DB or the pre-restore safety snapshot).
        // Publish it before surfacing the error; otherwise env.DB would keep
        // pointing at the handle that restoreBackup closed.
        await publishRecoveredDatabase(env, error?.recoveredDb, log, dataDir);
        throw error;
      }
      // Publish the new handle before any await, then bring its schema up
      // to date in case the backup predates a migration.
      env.DB = result.db;
      await applyMigrations(env.DB, log, dataDir);
      await ensureOwner(env.DB, log);
      log(`[db] restored ${name} (safety copy ${result.safetyFile})`);
      return { restoredFrom: result.restoredFrom, safetyFile: result.safetyFile };
    },
  };

  const server = createServer(async (req, nodeRes) => {
    try {
      const proto = requestProtocol(req);
      const url = new URL(req.url ?? '/', `${proto}://${req.headers.host ?? `${host}:${port}`}`);
      // The router, permission matrix and handlers all consume this one
      // canonical path. Interior `//` must never make them disagree.
      url.pathname = normalizePathname(url.pathname);
      const pathname = url.pathname;

      if (!pathname.startsWith('/api')) {
        await serveStatic(nodeRes, pathname, distDir, allowIframe);
        return;
      }

      let body;
      try {
        body = await readBodyLimited(req, MAX_REQUEST_BODY_BYTES);
      } catch (error) {
        if (!(error instanceof RequestBodyTooLargeError)) throw error;
        const response = new Response(
          JSON.stringify({
            error: {
              code: 'PAYLOAD_TOO_LARGE',
              message: `Request body exceeds the ${error.limit}-byte limit`,
            },
          }),
          {
            status: 413,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              connection: 'close',
            },
          },
        );
        await sendWebResponse(nodeRes, response);
        return;
      }
      const request = await toWebRequest(req, body, url);

      // `/api` and `/api/health` are the unauthenticated liveness probe.
      if (pathname === '/api' || pathname === '/api/health') {
        const response = new Response(
          JSON.stringify({ ok: true, app: 'barhomnz', storage: 'sqlite', version: 1 }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
        );
        await sendWebResponse(nodeRes, response);
        return;
      }

      const match = resolveRoute(request.method, pathname);
      if (!match) {
        const response = new Response(
          JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Unknown API route' } }),
          { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } },
        );
        await sendWebResponse(nodeRes, response);
        return;
      }

      const { route, params } = match;
      const context = { request, env, params, data: {} };
      // Public routes (login/logout/me) skip the session gate; everything
      // else runs the auth middleware first, which populates data.actor.
      const response = route.public
        ? await route.handler(context)
        : await authMiddleware({ ...context, next: async () => route.handler(context) });

      await sendWebResponse(nodeRes, response);
    } catch (err) {
      log(`[error] ${err?.stack ?? err}`);
      if (!nodeRes.headersSent) {
        nodeRes.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      nodeRes.end(
        JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Internal error' } }),
      );
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  log(`[server] http://${host}:${actualPort}`);

  // Scheduled backups: check once at startup and every 5 minutes. Settings
  // default to disabled, so this is a no-op until the owner enables it.
  const runAutoBackupCheck = async (reason) => {
    try {
      const result = await runScheduledBackup({ db: env.DB, dataDir, log });
      if (result.ran) {
        log(
          `[backup-auto] ${reason}: created ${result.file}` +
            (result.copiedTo ? ` (copied to ${result.copiedTo})` : '') +
            (result.error ? ` — ${result.error}` : ''),
        );
      } else if (result.error) {
        log(`[backup-auto] ${reason}: skipped — ${result.error}`);
      }
    } catch (error) {
      log(`[backup-auto] ${reason} failed: ${error?.message ?? error}`);
    }
    try {
      const check = await runBackupVerification({ db: env.DB, dataDir, log });
      if (check.verified) log(`[backup-verify] newest backup verified: ${check.file}`);
      else if (check.error) log(`[backup-verify] newest backup failed: ${check.error}`);
    } catch (error) {
      log(`[backup-verify] failed: ${error?.message ?? error}`);
    }
  };
  const BACKUP_AUTO_CHECK_MS = 5 * 60 * 1000;
  const backupTimer = setInterval(() => {
    void runAutoBackupCheck('scheduled');
  }, BACKUP_AUTO_CHECK_MS);
  backupTimer.unref?.();
  server.once('close', () => clearInterval(backupTimer));
  void runAutoBackupCheck('startup');

  // Automatic USD→SYP exchange rate sync via sp-today.com (strictly capped at
  // 3 requests per business day, spaced 8 hours apart while the app is open).
  const runAutoRateCheck = async (reason) => {
    try {
      const result = await syncSpTodayRate({ db: env.DB, env, force: false, log });
      if (!result.ok && result.code !== 'OFFLINE' && result.code !== 'NOT_CONFIGURED') {
        log(`[fx-auto] ${reason}: ${result.code}`);
      }
    } catch (error) {
      log(`[fx-auto] ${reason} failed: ${error?.message ?? error}`);
    }
  };
  const FX_AUTO_CHECK_MS = 30 * 60 * 1000;
  const fxStartupTimer = setTimeout(() => {
    void runAutoRateCheck('startup');
  }, 2_000);
  fxStartupTimer.unref?.();
  const fxTimer = setInterval(() => {
    void runAutoRateCheck('scheduled');
  }, FX_AUTO_CHECK_MS);
  fxTimer.unref?.();
  server.once('close', () => {
    clearTimeout(fxStartupTimer);
    clearInterval(fxTimer);
  });

  watchParent(log);

  return { server, db, port: actualPort, dbPath };
}

/**
 * Exit when the desktop shell that spawned us disappears.
 *
 * Closing the window normally kills this child (Tauri's Exit event), but
 * a crash or Task Manager "End task" on the shell would otherwise leave an
 * 88 MB node.exe holding the database. The shell passes its own pid as
 * BARHOMNZ_PARENT_PID; once that process is gone, shut down.
 */
function watchParent(log) {
  const parentPid = Number(process.env.BARHOMNZ_PARENT_PID ?? '');
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return;
  // Fast fallback (the desktop shell also binds us to a kill-on-close Windows
  // job): when the shell exits for an update, release node.exe file locks
  // almost immediately so the installer never asks the user to press Retry.
  setInterval(() => {
    try {
      // Signal 0 probes existence without touching the process.
      process.kill(parentPid, 0);
    } catch {
      log('[lifecycle] parent process is gone; shutting down');
      process.exit(0);
    }
  }, 400).unref?.();
}

// Run directly (`node server/main.mjs`) — used by `npm run local` and `npm run dev`.
if (process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url))) {
  startServer()
    .then(({ port }) => {
      const host = process.env.BARHOMNZ_HOST ?? DEFAULT_HOST;
      console.log(`\n  Barhomnz running at http://${host}:${port}\n  Press Ctrl+C to stop.\n`);
    })
    .catch((err) => {
      console.error('Failed to start:', err);
      process.exit(1);
    });
}

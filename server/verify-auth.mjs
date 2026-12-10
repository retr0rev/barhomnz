/**
 * Session/auth integration checks against real SQLite.
 *
 * Runs under plain Node (no Vite), so `node:sqlite` loads normally.
 * Exits non-zero on the first failure. Usage: `npm run verify:auth`.
 */
import { openDatabase } from './d1.mjs';
import {
  createSession,
  getActor,
  hashPassword,
  resolveSession,
  revokeSessionByToken,
  verifyPassword,
  SESSION_COOKIE,
} from '../functions/api/_lib/auth.ts';

const SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX idx_users_username_nocase ON users (username COLLATE NOCASE);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  password_version INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
`;

let passed = 0;
let failed = 0;

function check(name, condition) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}`);
  }
}

function requestWith(token) {
  const headers = {};
  if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
  return new Request('http://127.0.0.1:8787/api/products', { headers });
}

async function rejects(fn) {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

async function main() {
  const db = openDatabase(':memory:');
  await db.exec(SCHEMA);

  const hash = await hashPassword('Ahmad123##');
  const inserted = await db
    .prepare('INSERT INTO users (username, password_hash, password_version) VALUES (?, ?, 1)')
    .bind('Ahmad', hash)
    .run();
  const user = { id: Number(inserted.meta.last_row_id), password_version: 1 };

  console.log('\npassword');
  check('correct password verifies', await verifyPassword('Ahmad123##', hash));
  check('wrong password rejected', !(await verifyPassword('nope', hash)));

  console.log('\nsessions');
  const { token } = await createSession(db, user);
  const rows = await db.prepare('SELECT token_hash FROM sessions').all();
  check('session row created', rows.results.length === 1);
  check('raw token is NOT stored', rows.results[0].token_hash !== token);
  check('token stored as sha256 hex', /^[0-9a-f]{64}$/.test(rows.results[0].token_hash));

  const actor = await getActor({ request: requestWith(token), env: { DB: db } });
  check('actor resolved from cookie', actor.email === 'Ahmad' && actor.source === 'password');

  check(
    'missing cookie rejected',
    await rejects(() => getActor({ request: requestWith(null), env: { DB: db } })),
  );
  check(
    'unknown token rejected',
    await rejects(() => getActor({ request: requestWith('bogus'), env: { DB: db } })),
  );
  check(
    'no DB rejected (fail closed)',
    await rejects(() => getActor({ request: requestWith('x'), env: {} })),
  );

  console.log('\nexpiry');
  const expiring = await createSession(db, user);
  await db
    .prepare('UPDATE sessions SET expires_at = ? WHERE token_hash IS NOT NULL')
    .bind(new Date(Date.now() - 1000).toISOString())
    .run();
  check(
    'expired session rejected',
    await rejects(() => getActor({ request: requestWith(expiring.token), env: { DB: db } })),
  );

  console.log('\npassword change revocation');
  const before = await createSession(db, user);
  await db.prepare('UPDATE users SET password_version = 2 WHERE id = ?').bind(user.id).run();
  check('old session no longer resolves', (await resolveSession(db, before.token)) === null);
  check(
    'old session rejected by middleware',
    await rejects(() => getActor({ request: requestWith(before.token), env: { DB: db } })),
  );

  console.log('\nlogout');
  const fresh = await createSession(db, { id: user.id, password_version: 2 });
  await revokeSessionByToken(db, fresh.token);
  check('session row deleted', (await resolveSession(db, fresh.token)) === null);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

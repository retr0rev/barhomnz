/**
 * Seed the owner account.
 *
 * Creates (or resets) a single user with a PBKDF2-hashed password. Safe
 * to run repeatedly: with `--reset` it updates the existing row and
 * bumps `password_version`, which invalidates every open session.
 *
 * Usage:
 *   node server/seed.mjs --username Ahmad --password 'Ahmad123##'
 *   node server/seed.mjs --username Ahmad --password 'NewPass#1' --reset
 *
 * The password is read from the command line for the initial setup only;
 * after that the owner changes it from the app (Settings → Password),
 * which never takes the plaintext through argv.
 */
import { join, dirname, resolve as resolvePath } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { openDatabase } from './d1.mjs';
import { hashPassword } from '../functions/api/_lib/password.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');

function parseArgs(argv) {
  const out = { reset: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--reset') out.reset = true;
    else if (arg === '--username') out.username = argv[++i];
    else if (arg === '--password') out.password = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.username || !args.password) {
    console.error("Usage: node server/seed.mjs --username <name> --password <pass> [--reset]");
    process.exit(1);
  }
  if (args.password.length < 8) {
    console.error('Password must be at least 8 characters.');
    process.exit(1);
  }

  const dataDir = process.env.BARHOMNZ_DATA ?? join(ROOT, 'data');
  await mkdir(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'barhomnz.db');

  const db = openDatabase(dbPath);

  // Ensure the auth tables exist even if migrations have not run yet.
  await db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');

  const hash = await hashPassword(args.password);

  const existing = await db
    .prepare('SELECT id, password_version FROM users WHERE username = ? COLLATE NOCASE')
    .bind(args.username)
    .first();

  if (existing && !args.reset) {
    console.log(
      `User "${args.username}" already exists (id=${existing.id}). ` +
        'Re-run with --reset to change the password.',
    );
    return;
  }

  if (existing) {
    await db
      .prepare(
        `UPDATE users
            SET password_hash = ?, password_version = password_version + 1,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(hash, existing.id)
      .run();
    // Changing the password revokes every session.
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(existing.id).run();
    console.log(`Password reset for "${args.username}" (id=${existing.id}); sessions revoked.`);
  } else {
    const result = await db
      .prepare(
        `INSERT INTO users (username, password_hash, password_version)
         VALUES (?, ?, 1)`,
      )
      .bind(args.username, hash)
      .run();
    console.log(
      `Created user "${args.username}" (id=${result.meta.last_row_id}).`,
    );
  }

  console.log(`Database: ${dbPath}`);
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});

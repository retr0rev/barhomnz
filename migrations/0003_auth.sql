-- Single-owner username/password auth (replaces Cloudflare Access).
--
-- users: one row for the shop owner (seeded by hand — never a migration
-- value, never plaintext). password_hash is a self-describing PBKDF2
-- string `pbkdf2-sha256$<iterations>$<base64 salt>$<base64 hash>`; see
-- functions/api/_lib/password.ts. username is stored as typed; lookups
-- are case-insensitive (COLLATE NOCASE unique index), so "Ahmad" and
-- "ahmad" are the same account, but the password check stays exact.
--
-- sessions: opaque-token sessions. Only SHA-256(token) is stored, so a
-- leaked DB row cannot be replayed as a cookie (see _lib/session.ts).
-- password_version is bumped on every password change; sessions carry
-- the version they were minted under and die when it no longer matches.

CREATE TABLE users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  username        TEXT NOT NULL,
  password_hash   TEXT NOT NULL CHECK (length(password_hash) > 0),
  password_version INTEGER NOT NULL DEFAULT 1 CHECK (password_version >= 1),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE UNIQUE INDEX idx_users_username_nocase
  ON users (username COLLATE NOCASE);

CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash       TEXT NOT NULL UNIQUE,
  password_version INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  expires_at       TEXT NOT NULL,
  last_seen_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

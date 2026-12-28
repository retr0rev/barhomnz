/**
 * Owner authentication: username + password sessions (local desktop app).
 *
 * There is no cloud identity provider. The shop owner signs in with a
 * username and password stored (hashed) in the local SQLite database and
 * receives an HttpOnly session cookie. Nothing is reachable without a
 * valid session.
 *
 * - **Login** (`POST /api/auth/login`): constant-shape failure —
 *   `401 INVALID_CREDENTIALS` with identical bytes for an unknown
 *   username and a wrong password, plus a dummy PBKDF2 verify on the
 *   unknown-user path so timing does not reveal which accounts exist.
 *   On success a fresh opaque token is minted; only its SHA-256 is
 *   stored, and the cookie is `HttpOnly; SameSite=Strict; Path=/`
 *   (no `Secure`, because the app is served over http://127.0.0.1 and a
 *   Secure cookie would never be sent back — login would silently fail).
 * - **Session cookie** (`bh_session`): resolved on every request. Valid
 *   only while unexpired AND `sessions.password_version` still equals
 *   the user's current `password_version`, so changing the password
 *   instantly revokes every previously minted session.
 * - **Actor**: handlers read `context.data.actor.email` and write it
 *   onto financial/stock rows. For password sessions that carries the
 *   username, so the audit trail reads `actor = Ahmad`.
 *
 * Failure contract: `401 UNAUTHORIZED` for a missing/unknown/expired/
 * revoked session or a missing DB binding. There is no 403 path: one
 * owner, one password, a valid session or nothing.
 */
import { ApiError } from './errors';
import { hashSessionToken, newSessionId, newSessionToken } from './password';
import { rolePermissions } from '../../../shared/v3-users';

export { hashPassword, verifyPassword, DUMMY_PASSWORD_HASH } from './password';

/**
 * Authenticated actor attached to `context.data.actor` by the middleware.
 * `email` still carries the username so existing handlers are unchanged;
 * the v3 multi-user fields are additive.
 */
export interface Actor {
  /** The signed-in user's username; named `email` so existing handlers are unchanged. */
  email: string;
  source: 'password';
  userId?: number;
  role?: string;
  active?: boolean;
  permissions?: string[];
  maxDiscountPercent?: number;
}

/** Environment bindings read by auth. `DB` is required in every mode. */
export interface Env {
  DB?: DatabaseHandle;
  [key: string]: unknown;
}

/** Minimal context needed to resolve the actor. */
export interface AuthContext {
  request: Request;
  env: Env;
}

export const SESSION_COOKIE = 'bh_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Loopback HTTP origin: no `Secure` flag, Strict same-site. */
const SESSION_COOKIE_ATTRS = 'HttpOnly; SameSite=Strict; Path=/';

/** HTTPS reverse-proxy / iframe origin: SameSite=None + Secure so cookies work inside preview iframes. */
const SECURE_SESSION_COOKIE_ATTRS = 'HttpOnly; SameSite=None; Secure; Path=/; Partitioned';

export interface CookieOptions {
  secure?: boolean;
}

function cookieAttrs(options?: CookieOptions): string {
  return options?.secure ? SECURE_SESSION_COOKIE_ATTRS : SESSION_COOKIE_ATTRS;
}

function unauthorized(message = 'Unauthorized'): ApiError {
  return new ApiError('UNAUTHORIZED', 401, message);
}

/** Read the `bh_session` cookie value. */
export function sessionTokenFromRequest(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${SESSION_COOKIE}=`)) {
      const value = trimmed.slice(SESSION_COOKIE.length + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/** `Set-Cookie` value that installs a session. */
export function sessionCookieHeader(
  token: string,
  expiresAt: Date,
  options?: CookieOptions,
): string {
  return `${SESSION_COOKIE}=${token}; ${cookieAttrs(options)}; Expires=${expiresAt.toUTCString()}`;
}

/** `Set-Cookie` value that clears the cookie (logout). */
export function clearSessionCookieHeader(options?: CookieOptions): string {
  return `${SESSION_COOKIE}=; ${cookieAttrs(options)}; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0`;
}

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  password_version: number;
  role?: string;
  active?: number;
  max_discount_percent?: number;
  approval_pin_hash?: string | null;
}

export interface SessionRow {
  id: string;
  user_id: number;
  password_version: number;
  expires_at: string;
}

/** Look up a user by username (case-insensitive). `null` when absent. */
export async function findUserByUsername(
  db: DatabaseHandle,
  username: string,
): Promise<UserRow | null> {
  return db
    .prepare(
      `SELECT id, username, password_hash, password_version,
              role, active, max_discount_percent, approval_pin_hash
         FROM users WHERE username = ? COLLATE NOCASE`,
    )
    .bind(username)
    .first<UserRow>();
}

const USER_EXTENDED_COLUMNS =
  'id, username, password_hash, password_version, role, active, max_discount_percent, approval_pin_hash';
const USER_LEGACY_COLUMNS = 'id, username, password_hash, password_version';

/**
 * Fetch a user by id with the v3 columns, falling back to the legacy
 * pre-0014 shape for old test schemas (treated as active owner).
 */
async function findUserByIdForSession(
  db: DatabaseHandle,
  id: number,
): Promise<UserRow | null> {
  try {
    return await db
      .prepare(`SELECT ${USER_EXTENDED_COLUMNS} FROM users WHERE id = ?`)
      .bind(id)
      .first<UserRow>();
  } catch {
    return db
      .prepare(`SELECT ${USER_LEGACY_COLUMNS} FROM users WHERE id = ?`)
      .bind(id)
      .first<UserRow>();
  }
}

/**
 * Resolve a session token to its user. Returns `null` on any failure
 * (unknown token, expired row, password-version mismatch, DB error) so
 * every caller fails closed.
 */
export async function resolveSession(
  db: DatabaseHandle,
  token: string,
): Promise<{ user: UserRow; session: SessionRow } | null> {
  const tokenHash = await hashSessionToken(token);
  const session = await db
    .prepare(
      `SELECT id, user_id, password_version, expires_at
         FROM sessions WHERE token_hash = ?`,
    )
    .bind(tokenHash)
    .first<SessionRow>();
  if (!session) return null;
  if (Date.parse(session.expires_at) <= Date.now()) return null;

  const user = await findUserByIdForSession(db, session.user_id);
  if (!user) return null;
  if (user.password_version !== session.password_version) return null;
  // Deactivated users are treated exactly like a revoked session.
  if (user.active === 0) return null;
  return { user, session };
}

/**
 * Resolve the actor for a request from the session cookie. Throws
 * `ApiError` 401 — there is no unauthenticated path.
 */
export async function getActor(context: AuthContext): Promise<Actor> {
  const db = context.env.DB;
  if (!db) {
    throw unauthorized('Database binding is not configured');
  }

  const token = sessionTokenFromRequest(context.request);
  if (!token) {
    throw unauthorized();
  }

  let resolved: Awaited<ReturnType<typeof resolveSession>>;
  try {
    resolved = await resolveSession(db, token);
  } catch {
    throw unauthorized();
  }
  if (!resolved) {
    throw unauthorized();
  }
  const { user } = resolved;
  // Legacy schemas (before migration 0014) have no role/active columns:
  // treat them as an active owner, matching the migration default.
  const role = user.role ?? 'owner';
  const active = user.active !== 0;
  if (!active) {
    throw unauthorized();
  }
  return {
    email: user.username,
    source: 'password',
    userId: user.id,
    role,
    active,
    permissions: rolePermissions(role),
    maxDiscountPercent: user.max_discount_percent ?? 0,
  };
}

/** Mint a fresh session; returns the raw token for the cookie. */
export async function createSession(
  db: DatabaseHandle,
  user: Pick<UserRow, 'id' | 'password_version'>,
): Promise<{ token: string; expiresAt: Date }> {
  const token = newSessionToken();
  const tokenHash = await hashSessionToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, password_version, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      newSessionId(),
      user.id,
      tokenHash,
      user.password_version,
      expiresAt.toISOString(),
    )
    .run();
  return { token, expiresAt };
}

/** Delete every session for a user, optionally sparing one. */
export async function revokeUserSessions(
  db: DatabaseHandle,
  userId: number,
  exceptSessionId?: string,
): Promise<void> {
  if (exceptSessionId) {
    await db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?')
      .bind(userId, exceptSessionId)
      .run();
  } else {
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
  }
}

/** Delete the session named by a raw token (logout). */
export async function revokeSessionByToken(
  db: DatabaseHandle,
  token: string,
): Promise<void> {
  const tokenHash = await hashSessionToken(token);
  await db
    .prepare('DELETE FROM sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .run();
}

/** Drop expired session rows (housekeeping; cheap and idempotent). */
export async function pruneExpiredSessions(db: DatabaseHandle): Promise<void> {
  try {
    await db
      .prepare('DELETE FROM sessions WHERE expires_at <= ?')
      .bind(new Date().toISOString())
      .run();
  } catch {
    // Housekeeping only; never fail a request over it.
  }
}

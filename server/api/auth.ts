/**
 * Authentication endpoints for the local desktop app.
 *
 * - `POST /api/auth/login`           `{ username, password }` → `{ username }`
 *   + `Set-Cookie: bh_session=…`. Wrong username and wrong password
 *   return the identical `401 INVALID_CREDENTIALS` envelope, and the
 *   unknown-user path still runs a dummy PBKDF2 verify so response
 *   timing does not distinguish the two cases.
 * - `POST /api/auth/logout`          deletes the session row + clears the
 *   cookie. Idempotent: no session is still a 200.
 * - `GET  /api/auth/me`              `{ username }` for a valid session,
 *   else `401`. The SPA calls this on boot to decide login vs. app.
 * - `POST /api/auth/change-password` `{ currentPassword, newPassword }`.
 *   Requires the current password, re-hashes with a fresh salt, bumps
 *   `password_version` (which revokes every existing session), then
 *   mints a fresh cookie for the caller so they stay signed in.
 */
import { z } from 'zod';
import { parseBody } from '../../shared/validation';
import {
  clearSessionCookieHeader,
  createSession,
  findUserByUsername,
  getActor,
  hashPassword,
  revokeSessionByToken,
  revokeUserSessions,
  sessionCookieHeader,
  sessionTokenFromRequest,
  verifyPassword,
  DUMMY_PASSWORD_HASH,
  type UserRow,
} from './_lib/auth';
import { ApiError, fail, json } from './_lib/errors';
import { permissionsForRole } from './_lib/permissions';

interface AuthEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

interface AuthEndpointContext {
  request: Request;
  env: AuthEnv;
  data?: Record<string, unknown>;
  params?: Record<string, string>;
}

/** Minimum accepted password length for a new password. */
const MIN_PASSWORD_LENGTH = 8;

const loginBody = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(200),
});

const changePasswordBody = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH).max(200),
});

/** True when the incoming request arrived over HTTPS (directly or via reverse proxy). */
function isSecureRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Attach a header to a JSON response (used for Set-Cookie). */
function withHeader(response: Response, name: string, value: string): Response {
  const headers = new Headers(response.headers);
  headers.append(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Uniform failure for both "unknown user" and "wrong password". */
function invalidCredentials(): Response {
  return fail('INVALID_CREDENTIALS', 401, 'Invalid username or password');
}

/**
 * `GET /api/auth/me` — the current owner, or 401. Deliberately public in
 * the route table so the SPA can probe for an existing session without
 * triggering a redirect loop.
 */
export async function onRequestGetMe(context: AuthEndpointContext): Promise<Response> {
  try {
    const actor = await getActor(context);
    const role = actor.role ?? 'owner';
    return json({
      username: actor.email,
      role,
      permissions: actor.permissions ?? permissionsForRole(role),
      maxDiscountPercent: actor.maxDiscountPercent ?? 0,
    });
  } catch {
    return fail('UNAUTHORIZED', 401, 'Not signed in');
  }
}

/** `POST /api/auth/login` */
export async function onRequestPostLogin(
  context: AuthEndpointContext,
): Promise<Response> {
  const parsed = await parseBody(loginBody, context.request);
  if (!parsed.ok) return parsed.response;

  const { username, password } = parsed.data;
  const db = context.env.DB;

  let user: UserRow | null = null;
  try {
    user = await findUserByUsername(db, username);
  } catch {
    return fail('INTERNAL_ERROR', 500, 'Could not complete sign-in');
  }

  // Unknown user: burn a PBKDF2 verify anyway so timing is flat.
  if (!user) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    return invalidCredentials();
  }

  const passwordOk = await verifyPassword(password, user.password_hash ?? '');
  if (!passwordOk) {
    return invalidCredentials();
  }
  // Deactivated accounts fail with the same uniform 401 shape.
  if (user.active === 0) {
    return invalidCredentials();
  }

  const role = user.role ?? 'owner';
  const session = await createSession(db, user);
  const response = json({
    username: user.username,
    role,
    permissions: permissionsForRole(role),
    maxDiscountPercent: user.max_discount_percent ?? 0,
  });
  return withHeader(
    response,
    'Set-Cookie',
    sessionCookieHeader(session.token, session.expiresAt, {
      secure: isSecureRequest(context.request),
    }),
  );
}

/** `POST /api/auth/logout` — idempotent. */
export async function onRequestPostLogout(
  context: AuthEndpointContext,
): Promise<Response> {
  const token = sessionTokenFromRequest(context.request);
  if (token) {
    try {
      await revokeSessionByToken(context.env.DB, token);
    } catch {
      // Deleting a session that is already gone is not an error.
    }
  }
  const response = json({ ok: true });
  return withHeader(
    response,
    'Set-Cookie',
    clearSessionCookieHeader({ secure: isSecureRequest(context.request) }),
  );
}

/**
 * `POST /api/auth/change-password` — requires a live session AND the
 * current password. Bumps `password_version`, killing every other
 * session, then re-issues a cookie so this device stays signed in.
 */
export async function onRequestPostChangePassword(
  context: AuthEndpointContext,
): Promise<Response> {
  let actor;
  try {
    actor = await getActor(context);
  } catch (err) {
    if (err instanceof ApiError) return err.toResponse();
    return fail('UNAUTHORIZED', 401, 'Not signed in');
  }

  const parsed = await parseBody(changePasswordBody, context.request);
  if (!parsed.ok) return parsed.response;
  const { currentPassword, newPassword } = parsed.data;

  if (currentPassword === newPassword) {
    return fail(
      'VALIDATION_ERROR',
      400,
      'The new password must differ from the current password',
    );
  }

  const db = context.env.DB;
  const user = await findUserByUsername(db, actor.email);
  if (!user) {
    return fail('UNAUTHORIZED', 401, 'Not signed in');
  }

  const currentOk = await verifyPassword(currentPassword, user.password_hash);
  if (!currentOk) {
    return fail('INVALID_CREDENTIALS', 401, 'Current password is incorrect');
  }

  const nextHash = await hashPassword(newPassword);
  const nextVersion = user.password_version + 1;

  try {
    await db
      .prepare(
        `UPDATE users
            SET password_hash = ?,
                password_version = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(nextHash, nextVersion, user.id)
      .run();
  } catch {
    return fail('INTERNAL_ERROR', 500, 'Could not update the password');
  }

  // Every session minted under the old version is now invalid; clear the
  // old rows and issue a fresh cookie for this caller.
  await revokeUserSessions(db, user.id);
  const session = await createSession(db, {
    id: user.id,
    password_version: nextVersion,
  });

  const response = json({ ok: true, username: user.username });
  return withHeader(
    response,
    'Set-Cookie',
    sessionCookieHeader(session.token, session.expiresAt, {
      secure: isSecureRequest(context.request),
    }),
  );
}

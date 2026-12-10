/**
 * Client-side auth calls for the local app.
 *
 * The session lives in an HttpOnly cookie, so this module never sees or
 * stores the token — it only asks the server who is signed in
 * (`/api/auth/me`) and posts credentials. `credentials: 'same-origin'`
 * is explicit so cookies travel with every request.
 */

export interface SessionUser {
  username: string;
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Unexpected response (${response.status})`);
  }
}

/** Error carrying the server's envelope code so the UI can localize it. */
export class AuthError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
  }
}

function authErrorFrom(status: number, body: unknown): AuthError {
  const envelope = body as { error?: { code?: string; message?: string } } | null;
  const code = envelope?.error?.code ?? 'UNKNOWN';
  const message = envelope?.error?.message ?? 'Request failed';
  return new AuthError(code, status, message);
}

/** `GET /api/auth/me` — the signed-in owner, or `null`. Never throws. */
export async function fetchSession(): Promise<SessionUser | null> {
  try {
    const response = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    const body = await readJson<{ username?: string }>(response);
    return body.username ? { username: body.username } : null;
  } catch {
    return null;
  }
}

/** `POST /api/auth/login` — throws {@link AuthError} on bad credentials. */
export async function login(username: string, password: string): Promise<SessionUser> {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await readJson<{ username?: string }>(response);
  if (!response.ok) throw authErrorFrom(response.status, body);
  return { username: body.username ?? username };
}

/** `POST /api/auth/logout` — always resolves; the cookie is cleared. */
export async function logout(): Promise<void> {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  } catch {
    // Offline logout still drops the client-side state in the caller.
  }
}

/**
 * `POST /api/auth/change-password` — throws {@link AuthError} when the
 * current password is wrong or the new one is rejected.
 */
export async function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  const response = await fetch('/api/auth/change-password', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  if (!response.ok) {
    const body = await readJson<unknown>(response).catch(() => null);
    throw authErrorFrom(response.status, body);
  }
}

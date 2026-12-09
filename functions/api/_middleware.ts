/**
 * Auth + same-origin mutation gate for every `/api/*` Pages Function
 * (Task 3 / hardening, spec §9).
 *
 * Order (deliberate): auth first, so unauthenticated callers always see
 * `401 UNAUTHORIZED` and never learn the origin/content-type rules.
 * Then, for mutations only, {@link checkMutationOrigin}; then
 * `context.next()`.
 *
 * Resolves the actor via {@link getActor}, stores it as
 * `context.data.actor` (`{ email, source: 'access' | 'local' }`) for
 * downstream handlers, then calls `context.next()`. On any auth failure
 * it returns the error-envelope response WITHOUT calling `next()` —
 * fail-closed, including in production for `/api/health`.
 *
 * Same-origin mutation contract (`checkMutationOrigin`, exported for
 * unit tests): methods other than GET/HEAD/OPTIONS must be JSON
 * mutations from the same origin.
 *
 * 1. `Origin` header, when present, must equal the request URL origin →
 *    otherwise `403 { code: 'CSRF_ORIGIN' }`.
 * 2. `Sec-Fetch-Site`, when present, must be `same-origin` or `none` →
 *    otherwise `403 { code: 'CSRF_ORIGIN' }`.
 * 3. `Content-Type` must include `application/json` →
 *    otherwise `403 { code: 'CSRF_CONTENT_TYPE' }`.
 *
 * Missing `Origin`/`Sec-Fetch-Site` (non-browser clients such as the
 * integration suites) skip rules 1–2; rule 3 still applies.
 *
 * Handler contract: read the actor as
 * `(context.data as { actor: Actor }).actor` (or type your context's
 * `data` accordingly). Local dev passes with the local identity.
 */
import { getActor, type Actor, type AuthContext } from './_lib/auth';
import { ApiError, fail } from './_lib/errors';

export interface MiddlewareContext extends AuthContext {
  data: { actor?: Actor } & Record<string, unknown>;
  next: () => Promise<Response>;
}

/** Methods that never mutate state and therefore skip the CSRF guard. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Fetch Metadata values that are acceptable for a same-origin mutation. */
const SAME_ORIGIN_FETCH_SITES = new Set(['same-origin', 'none']);

/**
 * Enforce the same-origin JSON mutation contract for a request. Returns
 * a ready-to-return `403` error-envelope response on a violation, or
 * `null` when the request passes (safe method, or same-origin JSON).
 * Pure: no I/O.
 */
export function checkMutationOrigin(request: Request): Response | null {
  const method = request.method.toUpperCase();
  if (SAFE_METHODS.has(method)) {
    return null;
  }

  const requestOrigin = new URL(request.url).origin;
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== requestOrigin) {
    return fail('CSRF_ORIGIN', 403, 'Cross-origin mutations are not allowed');
  }

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && !SAME_ORIGIN_FETCH_SITES.has(fetchSite.toLowerCase())) {
    return fail('CSRF_ORIGIN', 403, 'Cross-origin mutations are not allowed');
  }

  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return fail('CSRF_CONTENT_TYPE', 403, 'Mutations must be sent as application/json');
  }

  return null;
}

export async function onRequest(context: MiddlewareContext): Promise<Response> {
  let actor: Actor;
  try {
    actor = await getActor(context);
  } catch (err) {
    if (err instanceof ApiError) {
      return err.toResponse();
    }
    // Fail closed: an unexpected auth error must never reach a handler.
    return fail('UNAUTHORIZED', 401, 'Unauthorized');
  }

  const csrfError = checkMutationOrigin(context.request);
  if (csrfError) {
    return csrfError;
  }

  context.data = context.data ?? {};
  context.data.actor = actor;
  return context.next();
}

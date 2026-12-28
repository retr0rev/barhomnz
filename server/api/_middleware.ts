/**
 * Auth + same-origin mutation gate for every `/api/*` request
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
 * 3. `Content-Type` must include `application/json` when the request
 *    carries a body → otherwise `403 { code: 'CSRF_CONTENT_TYPE' }`.
 *    A body-less mutation (e.g. `POST /api/backup`) is allowed: browsers
 *    cannot produce a cross-origin body-less POST that passes rule 1 with
 *    an attacker origin, and forms always carry a different content type.
 *
 * Missing `Origin`/`Sec-Fetch-Site` (non-browser clients such as the
 * integration suites) skip rules 1–2; rule 3 still applies.
 *
 * Every `/api/*` response also carries hardening headers
 * ({@link withSecurityHeaders}): a `default-src 'none'` CSP (JSON needs
 * no scripts, styles, or frames), `nosniff`, and `Cache-Control:
 * no-store`. These mirror the CSP applied to the static assets.
 *
 * Handler contract: read the actor as
 * `(context.data as { actor: Actor }).actor` (or type your context's
 * `data` accordingly). Local dev passes with the local identity.
 */
import { getActor, type Actor, type AuthContext } from './_lib/auth';
import { ApiError, fail } from './_lib/errors';
import { hasPermission, permissionForRequest } from './_lib/permissions';

export interface MiddlewareContext extends AuthContext {
  data: { actor?: Actor } & Record<string, unknown>;
  next: () => Promise<Response>;
}

/** Methods that never mutate state and therefore skip the CSRF guard. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Fetch Metadata values that are acceptable for a same-origin mutation. */
const SAME_ORIGIN_FETCH_SITES = new Set(['same-origin', 'none']);

/** CSP for JSON API responses. */
const FUNCTIONS_CSP = "default-src 'none'; frame-ancestors 'none'";

/**
 * Attach hardening headers to an API response. JSON bodies need no
 * scripts, styles, or frames; `no-store` keeps shop data out of any
 * cache. Applied to every middleware-produced response (including 401s
 * and CSRF rejections) — handler responses pass through `next()` and
 * are left as-is (they already set `cache-control: no-store` via
 * `_lib/errors.ts`).
 */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', FUNCTIONS_CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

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

  // Inside a cross-site preview iframe (e.g., AI Studio), browsers mark even
  // same-origin fetches as `Sec-Fetch-Site: cross-site` due to the parent frame,
  // while `Origin` still proves the exact same-origin initiator.
  const fetchSite = request.headers.get('sec-fetch-site');
  if (
    origin !== requestOrigin &&
    fetchSite !== null &&
    !SAME_ORIGIN_FETCH_SITES.has(fetchSite.toLowerCase())
  ) {
    return fail('CSRF_ORIGIN', 403, 'Cross-origin mutations are not allowed');
  }

  const contentLength = request.headers.get('content-length');
  const hasBody = request.body !== null && contentLength !== '0';
  if (hasBody) {
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return fail('CSRF_CONTENT_TYPE', 403, 'Mutations must be sent as application/json');
    }
  }

  return null;
}

export async function onRequest(context: MiddlewareContext): Promise<Response> {
  let actor: Actor;
  try {
    actor = await getActor(context);
  } catch (err) {
    if (err instanceof ApiError) {
      return withSecurityHeaders(err.toResponse());
    }
    // Fail closed: an unexpected auth error must never reach a handler.
    return withSecurityHeaders(fail('UNAUTHORIZED', 401, 'Unauthorized'));
  }

  // Permission check (after authentication, before the CSRF guard):
  // unauthenticated callers still see 401 above; authenticated callers who
  // lack the permission for this route get 403 FORBIDDEN.
  const requiredPermission = permissionForRequest(
    context.request.method,
    new URL(context.request.url).pathname,
  );
  if (requiredPermission !== null && !hasPermission(actor, requiredPermission)) {
    return withSecurityHeaders(
      fail('FORBIDDEN', 403, 'You do not have permission to perform this action'),
    );
  }

  const csrfError = checkMutationOrigin(context.request);
  if (csrfError) {
    return withSecurityHeaders(csrfError);
  }

  context.data = context.data ?? {};
  context.data.actor = actor;
  return context.next();
}

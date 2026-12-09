/**
 * JSON response + error-envelope helpers for Pages Functions (Task 3).
 *
 * Every API failure uses the shared envelope from `shared/types.ts`:
 * `{ error: { code, message, details? } }`. `details` is omitted (not
 * null) when no details are supplied, so clients can rely on the key
 * being absent rather than empty.
 */
import type { ErrorEnvelope } from '../../../shared/types';

/** Serialize `data` as a JSON response with no-store caching. */
export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/**
 * Build an error-envelope response, e.g.
 * `fail('UNAUTHORIZED', 401, 'Unauthorized')`.
 */
export function fail(code: string, status: number, message: string, details?: unknown): Response {
  const error: ErrorEnvelope['error'] =
    details === undefined ? { code, message } : { code, message, details };
  const body: ErrorEnvelope = { error };
  return json(body, status);
}

/**
 * Throw-style counterpart to {@link fail}: handlers may `throw new
 * ApiError(...)` and convert with `toResponse()` (the auth middleware
 * does exactly this), instead of returning `fail(...)` directly.
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  toResponse(): Response {
    return fail(this.code, this.status, this.message, this.details);
  }
}

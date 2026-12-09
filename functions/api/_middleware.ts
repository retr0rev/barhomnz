/**
 * Auth gate for every `/api/*` Pages Function (Task 3, spec §9).
 *
 * Resolves the actor via {@link getActor}, stores it as
 * `context.data.actor` (`{ email, source: 'access' | 'local' }`) for
 * downstream handlers, then calls `context.next()`. On any auth failure
 * it returns the error-envelope response WITHOUT calling `next()` —
 * fail-closed, including in production for `/api/health`.
 *
 * Handler contract: read the actor as
 * `(context.data as { actor: Actor }).actor` (or type your context's
 * `data` accordingly). Local dev always passes with the local identity.
 */
import { getActor, type Actor, type AuthContext } from './_lib/auth';
import { ApiError, fail } from './_lib/errors';

export interface MiddlewareContext extends AuthContext {
  data: { actor?: Actor } & Record<string, unknown>;
  next: () => Promise<Response>;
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

  context.data = context.data ?? {};
  context.data.actor = actor;
  return context.next();
}

/**
 * Pages file-routing shim for `PATCH /api/categories/:id`.
 *
 * Cloudflare Pages routes by file path: `functions/api/categories.ts`
 * only matches `/api/categories` exactly — requests to
 * `/api/categories/:id` fall through to the SPA (verified locally:
 * subpath requests are not dispatched to the parent-resource file).
 * All logic lives in `../categories.ts`; this file exists solely so
 * the `:id` route has a file to match, and `context.params.id` is
 * populated by Pages.
 */
export { onRequestPatch } from '../categories';

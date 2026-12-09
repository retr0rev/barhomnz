/**
 * Pages file-routing shim for `PATCH /api/products/:id`.
 *
 * Cloudflare Pages routes by file path: `functions/api/products.ts`
 * only matches `/api/products` exactly — requests to
 * `/api/products/:id` fall through to the SPA (verified locally:
 * subpath requests are not dispatched to the parent-resource file).
 * All logic lives in `../products.ts`; this file exists solely so
 * the `:id` route has a file to match, and `context.params.id` is
 * populated by Pages.
 */
export { onRequestPatch } from '../products';

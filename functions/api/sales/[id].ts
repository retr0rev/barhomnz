/**
 * Pages file-routing shim for `GET /api/sales/:id`.
 *
 * Cloudflare Pages routes by file path: `functions/api/sales.ts` only
 * matches `/api/sales` exactly — requests to `/api/sales/:id` fall
 * through to the SPA (verified locally for categories/products).
 * All logic lives in `../sales.ts`; this file exists solely so the
 * `:id` route has a file to match, and `context.params.id` is
 * populated by Pages.
 */
export { onRequestGet } from '../sales';

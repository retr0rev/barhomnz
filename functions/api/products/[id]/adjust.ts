/**
 * Pages file-routing shim for `POST /api/products/:id/adjust` (Task 7).
 *
 * Cloudflare Pages routes by file path: `functions/api/products.ts`
 * only matches `/api/products` exactly, and `products/[id].ts` matches
 * `/api/products/:id` — the `/adjust` subpath needs its own file at
 * `products/[id]/adjust.ts` (note: the `[id].ts` file and the `[id]/`
 * directory coexist; they are different filesystem names). All logic
 * lives in `../../products.ts`; this file exists solely so the route
 * has a file to match, and Pages populates `context.params.id`.
 */
export { onRequestAdjust as onRequestPost } from '../../products';

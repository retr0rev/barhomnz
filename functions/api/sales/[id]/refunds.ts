/**
 * Pages file-routing shim for `POST /api/sales/:id/refunds` (Task 14).
 *
 * Cloudflare Pages routes by file path: `functions/api/sales.ts` matches
 * `/api/sales` exactly and `functions/api/sales/[id].ts` matches
 * `/api/sales/:id` — the `/refunds` subpath needs its own file at
 * `sales/[id]/refunds.ts` (the `[id].ts` file and the `[id]/` directory
 * coexist; they are different filesystem names, same as
 * `products/[id].ts` + `products/[id]/adjust.ts`). All logic lives in
 * `../../refunds.ts`; this file exists solely so the route has a file to
 * match, and Pages populates `context.params.id`.
 */
export { onRequestPost } from '../../refunds';

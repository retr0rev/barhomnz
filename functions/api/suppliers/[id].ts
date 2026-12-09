/**
 * Pages file-routing shim for `PATCH /api/suppliers/:id`.
 *
 * Cloudflare Pages routes by file path: `functions/api/suppliers.ts`
 * only matches `/api/suppliers` exactly. All logic lives in
 * `../suppliers.ts`; this file exists solely so the `:id` route has a
 * file to match, and `context.params.id` is populated by Pages.
 */
export { onRequestPatch } from '../suppliers';

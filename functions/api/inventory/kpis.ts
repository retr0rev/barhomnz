/**
 * Pages file-routing shim for `GET /api/inventory/kpis`.
 *
 * Cloudflare Pages routes by file path: `functions/api/inventory.ts`
 * only matches `/api/inventory` exactly — requests to
 * `/api/inventory/kpis` fall through to the SPA (verified locally:
 * the subpath returned the SPA HTML). All logic lives in
 * `../inventory.ts`; this file exists solely so the `/kpis` route
 * has a file to match.
 */
export { onRequestGet } from '../inventory';

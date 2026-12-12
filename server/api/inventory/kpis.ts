/**
 * Route adapter for `GET /api/inventory/kpis`.
 *
 * All logic lives in `../inventory.ts`; the route table imports this thin
 * re-export so the `/kpis` path has its own handler entry.
 */
export { onRequestGet } from '../inventory';

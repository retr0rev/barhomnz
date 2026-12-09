/**
 * Catch-all for `/api/shifts/*` (Pages Functions maps one file to one exact
 * route, so the subpaths need a splat). The dispatcher, handlers and DTO
 * mapping all live in `../shifts.ts`; this file only forwards.
 */
export { onRequest } from '../shifts';

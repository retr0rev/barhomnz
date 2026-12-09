/**
 * Catch-all for `/api/reports/*` (Pages Functions maps one file to one exact
 * route, so the subpaths need a splat — same pattern as
 * `shifts/[[path]].ts`). The dispatcher and every report implementation live
 * in `../reports.ts`; this file only forwards.
 */
export { onRequest } from '../reports';

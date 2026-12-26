/**
 * Canonical HTTP pathname used by the router, permission checks and request
 * handlers.
 *
 * Collapses repeated slashes and removes trailing slashes (except for the
 * root). Without one canonical form, `/api//system/reset` reaches handlers
 * through the router's segment matching while method-specific permission
 * regexes never recognize it, silently bypassing the permission check.
 */
export function normalizePathname(pathname: unknown): string {
  let path = typeof pathname === 'string' && pathname.length > 0 ? pathname : '/';
  if (!path.startsWith('/')) path = `/${path}`;
  path = path.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path.length > 0 ? path : '/';
}

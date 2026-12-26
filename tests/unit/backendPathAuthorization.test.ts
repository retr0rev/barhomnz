import { describe, expect, it } from 'vitest';
import { normalizePathname } from '../../server/api/_lib/path';
import {
  hasPermission,
  permissionForRequest,
  permissionsForRole,
} from '../../server/api/_lib/permissions';
// @ts-expect-error -- server/routes.mjs is plain JavaScript with no declaration file
import { resolveRoute } from '../../server/routes.mjs';

describe('canonical API path authorization', () => {
  it('collapses repeated slashes and trailing slashes to one pathname', () => {
    expect(normalizePathname('/api//system/reset')).toBe('/api/system/reset');
    expect(normalizePathname('/api///users//')).toBe('/api/users');
    expect(normalizePathname('/')).toBe('/');
    expect(normalizePathname('')).toBe('/');
  });

  it.each([
    ['POST', '/api/system/reset', '/api//system/reset', 'data_reset'],
    ['POST', '/api/users', '/api//users', 'users_manage'],
    ['POST', '/api/accounting/journal', '/api//accounting/journal', 'accounting_manage'],
    ['POST', '/api/products', '/api///products', 'products_manage'],
    ['POST', '/api/backup/restore', '/api//backup/restore', 'data_reset'],
    ['GET', '/api/audit', '/api//audit', 'audit_view'],
  ])(
    '%s %s and its repeated-slash variant resolve to the same protected route and permission',
    (method, canonical, messy, expectedPermission) => {
      const expectedRoute = resolveRoute(method, canonical);
      const actualRoute = resolveRoute(method, messy);
      expect(expectedRoute).not.toBeNull();
      expect(actualRoute?.route.pattern).toBe(expectedRoute?.route.pattern);
      expect(permissionForRequest(method, canonical)).toBe(expectedPermission);
      const messyPermission = permissionForRequest(method, messy);
      expect(messyPermission).toBe(expectedPermission);
      expect(
        hasPermission(
          { role: 'cashier', permissions: permissionsForRole('cashier') },
          messyPermission!,
        ),
      ).toBe(false);
    },
  );

  it('does not invent permissions for unknown or non-API paths', () => {
    expect(permissionForRequest('GET', '/api//does-not-exist')).toBeNull();
    expect(permissionForRequest('GET', '/api//health')).toBeNull();
    expect(permissionForRequest('GET', '/not-api//thing')).toBeNull();
  });
});

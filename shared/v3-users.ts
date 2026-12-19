/**
 * Shared role + permission matrix for Barhomnz 3.0 multi-user support.
 *
 * Used by both the server (`server/api/_lib/permissions.ts`, middleware,
 * handlers) and the frontend (`src/lib/permissions.ts`). Kept plain TS with
 * no runtime dependencies so any test/bundler can import it.
 */

export type Role = 'owner' | 'manager' | 'cashier' | 'stockkeeper';

/** Permission strings understood by the backend. */
export type Permission =
  | '*'
  | 'pos_sell'
  | 'sales_view'
  | 'refunds_manage'
  | 'products_view'
  | 'products_manage'
  | 'inventory_view'
  | 'inventory_adjust'
  | 'stocktake_view'
  | 'stocktake_manage'
  | 'purchases_view'
  | 'purchases_manage'
  | 'reports_view'
  | 'expenses_view'
  | 'expenses_manage'
  | 'shifts_view'
  | 'shifts_manage'
  | 'promotions_view'
  | 'promotions_manage'
  | 'settings_manage'
  | 'audit_view'
  | 'users_manage'
  | 'data_reset'
  | 'accounting_view'
  | 'accounting_manage';

export const ROLES: readonly Role[] = [
  'owner',
  'manager',
  'cashier',
  'stockkeeper',
] as const;

export const ROLE_PERMISSIONS: Record<Role, readonly string[]> = {
  owner: ['*'],
  manager: [
    'pos_sell',
    'sales_view',
    'refunds_manage',
    'products_view',
    'products_manage',
    'inventory_view',
    'inventory_adjust',
    'stocktake_view',
    'stocktake_manage',
    'purchases_view',
    'purchases_manage',
    'reports_view',
    'expenses_view',
    'expenses_manage',
    'shifts_view',
    'shifts_manage',
    'promotions_view',
    'promotions_manage',
    'settings_manage',
    'audit_view',
    'accounting_view',
    'accounting_manage',
  ],
  cashier: ['pos_sell', 'sales_view', 'shifts_view', 'shifts_manage'],
  stockkeeper: [
    'products_view',
    'products_manage',
    'inventory_view',
    'inventory_adjust',
    'stocktake_view',
    'stocktake_manage',
    'purchases_view',
    'purchases_manage',
  ],
};

/** True when `role` is one of the four known roles. */
export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Permission list for a role. Unknown/missing role yields an empty list. */
export function rolePermissions(role: string | null | undefined): string[] {
  if (!isRole(role)) return [];
  return [...ROLE_PERMISSIONS[role]];
}

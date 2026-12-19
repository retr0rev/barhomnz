/**
 * Frontend role/permission matrix (docs/v3/CONTRACT.md B2).
 *
 * Mirrors the server matrix exactly; UI gating is cosmetic — the server
 * still enforces every permission. Kept dependency-free (no router import)
 * so both the auth store and route helpers can share it without cycles.
 */

export type Role = 'owner' | 'manager' | 'cashier' | 'stockkeeper'

export const ROLE_PERMISSIONS: Record<Role, string[]> = {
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
}

export interface PermissionUser {
  role?: string
  permissions?: string[]
}

export function permissionsForRole(role: Role): string[] {
  const perms = ROLE_PERMISSIONS[role]
  return perms ? [...perms] : []
}

/** Owner or `*` grants everything; else the explicit permissions list. */
export function hasPermission(
  user: PermissionUser | null | undefined,
  perm: string,
): boolean {
  if (!user) return false
  if (user.role === 'owner') return true
  const perms = Array.isArray(user.permissions)
    ? user.permissions
    : user.role && user.role in ROLE_PERMISSIONS
      ? ROLE_PERMISSIONS[user.role as Role]
      : []
  return perms.includes('*') || perms.includes(perm)
}

/** Route → required permission; `null` means any authenticated user. */
export const ROUTE_PERMISSIONS: Record<string, string | null> = {
  dashboard: 'reports_view',
  pos: 'pos_sell',
  customers: 'sales_view',
  sales: 'sales_view',
  products: 'products_view',
  inventory: 'inventory_view',
  stocktakes: 'stocktake_view',
  purchases: 'purchases_view',
  reports: 'reports_view',
  accounting: 'accounting_view',
  shifts: 'shifts_view',
  expenses: 'expenses_view',
  promotions: 'promotions_view',
  settings: null,
  display: null,
}

export type RouteLike = string

export const DEFAULT_ROUTE_PRIORITY: RouteLike[] = [
  'dashboard',
  'pos',
  'customers',
  'sales',
  'products',
  'inventory',
  'stocktakes',
  'purchases',
  'reports',
  'shifts',
  'expenses',
  'promotions',
  'settings',
]

export function canAccessRoute(
  user: PermissionUser | null | undefined,
  route: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(ROUTE_PERMISSIONS, route)) return false
  const perm = ROUTE_PERMISSIONS[route]
  if (perm === null) return true
  return hasPermission(user, perm)
}

/** First route in `priority` the user may open; `display` when none match. */
export function firstAllowedRoute(
  user: PermissionUser | null | undefined,
  priority: RouteLike[] = DEFAULT_ROUTE_PRIORITY,
): RouteLike {
  for (const route of priority) {
    if (canAccessRoute(user, route)) return route
  }
  return 'display'
}

import { describe, expect, it } from 'vitest'
import {
  canAccessRoute,
  DEFAULT_ROUTE_PRIORITY,
  firstAllowedRoute,
  hasPermission,
  permissionsForRole,
  ROLE_PERMISSIONS,
  ROUTE_PERMISSIONS,
  type Role,
} from '../../src/lib/permissions'

describe('role permission matrix', () => {
  it('owner has the wildcard permission', () => {
    expect(ROLE_PERMISSIONS.owner).toEqual(['*'])
    expect(permissionsForRole('owner')).toEqual(['*'])
  })

  it('matches the contract matrix for manager, cashier and stockkeeper', () => {
    expect(permissionsForRole('manager')).toEqual([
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
    ])
    expect(permissionsForRole('cashier')).toEqual([
      'pos_sell',
      'sales_view',
      'shifts_view',
      'shifts_manage',
    ])
    expect(permissionsForRole('stockkeeper')).toEqual([
      'products_view',
      'products_manage',
      'inventory_view',
      'inventory_adjust',
      'stocktake_view',
      'stocktake_manage',
      'purchases_view',
      'purchases_manage',
    ])
  })

  it('permissionsForRole returns a copy', () => {
    const perms = permissionsForRole('cashier')
    perms.push('hacked')
    expect(permissionsForRole('cashier')).not.toContain('hacked')
  })
})

describe('hasPermission', () => {
  it('grants everything to owner and wildcard holders', () => {
    expect(hasPermission({ role: 'owner' }, 'anything')).toBe(true)
    expect(hasPermission({ role: 'owner', permissions: ['*'] }, 'users_manage')).toBe(true)
    expect(hasPermission({ role: 'cashier', permissions: ['*'] }, 'settings_manage')).toBe(true)
  })

  it('checks explicit permissions for non-owners', () => {
    const cashier = { role: 'cashier', permissions: permissionsForRole('cashier') }
    expect(hasPermission(cashier, 'pos_sell')).toBe(true)
    expect(hasPermission(cashier, 'shifts_manage')).toBe(true)
    expect(hasPermission(cashier, 'reports_view')).toBe(false)
    expect(hasPermission(cashier, 'refunds_manage')).toBe(false)
  })

  it('returns false for missing users', () => {
    expect(hasPermission(null, 'pos_sell')).toBe(false)
    expect(hasPermission(undefined, 'pos_sell')).toBe(false)
    expect(hasPermission({}, 'pos_sell')).toBe(false)
    expect(hasPermission({ role: 'cashier' }, 'reports_view')).toBe(false)
  })

  it('uses explicit permissions over the role matrix when provided', () => {
    expect(hasPermission({ role: 'cashier', permissions: ['reports_view'] }, 'reports_view')).toBe(
      true,
    )
    expect(hasPermission({ role: 'cashier', permissions: ['reports_view'] }, 'pos_sell')).toBe(
      false,
    )
  })
})

describe('route permissions', () => {
  it('maps every contract route', () => {
    expect(ROUTE_PERMISSIONS).toEqual({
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
    })
  })

  it('canAccessRoute allows owner everywhere and gates other roles', () => {
    const owner = { role: 'owner', permissions: ['*'] }
    for (const route of Object.keys(ROUTE_PERMISSIONS)) {
      expect(canAccessRoute(owner, route)).toBe(true)
    }
    const cashier = { role: 'cashier', permissions: permissionsForRole('cashier') }
    expect(canAccessRoute(cashier, 'pos')).toBe(true)
    expect(canAccessRoute(cashier, 'sales')).toBe(true)
    expect(canAccessRoute(cashier, 'shifts')).toBe(true)
    expect(canAccessRoute(cashier, 'settings')).toBe(true)
    expect(canAccessRoute(cashier, 'display')).toBe(true)
    expect(canAccessRoute(cashier, 'dashboard')).toBe(false)
    expect(canAccessRoute(cashier, 'products')).toBe(false)
    expect(canAccessRoute(cashier, 'promotions')).toBe(false)
    expect(canAccessRoute(cashier, 'accounting')).toBe(false)

    const stockkeeper = { role: 'stockkeeper', permissions: permissionsForRole('stockkeeper') }
    expect(canAccessRoute(stockkeeper, 'products')).toBe(true)
    expect(canAccessRoute(stockkeeper, 'inventory')).toBe(true)
    expect(canAccessRoute(stockkeeper, 'stocktakes')).toBe(true)
    expect(canAccessRoute(stockkeeper, 'purchases')).toBe(true)
    expect(canAccessRoute(stockkeeper, 'reports')).toBe(false)
    expect(canAccessRoute(stockkeeper, 'pos')).toBe(false)
    expect(canAccessRoute(stockkeeper, 'accounting')).toBe(false)

    const manager = { role: 'manager', permissions: permissionsForRole('manager') }
    expect(canAccessRoute(manager, 'promotions')).toBe(true)
    expect(canAccessRoute(manager, 'settings')).toBe(true)
    expect(canAccessRoute(manager, 'dashboard')).toBe(true)
    expect(canAccessRoute(manager, 'accounting')).toBe(true)
    expect(hasPermission(manager, 'accounting_view')).toBe(true)
    expect(hasPermission(manager, 'accounting_manage')).toBe(true)
  })

  it('rejects unknown routes', () => {
    expect(canAccessRoute({ role: 'owner' }, 'nope')).toBe(false)
    expect(canAccessRoute(null, 'nope')).toBe(false)
  })

  it('firstAllowedRoute picks the first permitted route in priority order', () => {
    const cashier = { role: 'cashier', permissions: permissionsForRole('cashier') }
    const stockkeeper = { role: 'stockkeeper', permissions: permissionsForRole('stockkeeper') }
    const owner = { role: 'owner', permissions: ['*'] }
    const manager = { role: 'manager', permissions: permissionsForRole('manager') }
    expect(firstAllowedRoute(owner)).toBe('dashboard')
    expect(firstAllowedRoute(manager)).toBe('dashboard')
    expect(firstAllowedRoute(cashier)).toBe('pos')
    expect(firstAllowedRoute(stockkeeper)).toBe('products')
    expect(firstAllowedRoute(cashier, ['reports', 'sales', 'pos'])).toBe('sales')
    expect(firstAllowedRoute(cashier, ['reports', 'dashboard'])).toBe('display')
    expect(DEFAULT_ROUTE_PRIORITY).toEqual([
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
    ])
  })
})

// Compile-time guard that Role stays the four contract values.
const roles: Role[] = ['owner', 'manager', 'cashier', 'stockkeeper']
void roles

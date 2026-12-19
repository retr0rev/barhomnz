import { describe, expect, it } from 'vitest'
import {
  canAccessRoute,
  hasPermission,
  permissionsForRole,
  ROLE_PERMISSIONS,
  ROUTE_PERMISSIONS,
} from '../../src/lib/permissions'
import { NAV_GROUPS } from '../../src/lib/nav'
import shell from '../../src/i18n/v2/shell'
import accounting from '../../src/i18n/v2/accounting'

describe('accounting permissions', () => {
  it('grants manager accounting view and manage permissions', () => {
    expect(ROLE_PERMISSIONS.manager).toContain('accounting_view')
    expect(ROLE_PERMISSIONS.manager).toContain('accounting_manage')
    const manager = { role: 'manager', permissions: permissionsForRole('manager') }
    expect(hasPermission(manager, 'accounting_view')).toBe(true)
    expect(hasPermission(manager, 'accounting_manage')).toBe(true)
    expect(canAccessRoute(manager, 'accounting')).toBe(true)
  })

  it('keeps accounting away from cashier and stockkeeper', () => {
    expect(ROLE_PERMISSIONS.cashier).not.toContain('accounting_view')
    expect(ROLE_PERMISSIONS.stockkeeper).not.toContain('accounting_view')
    const cashier = { role: 'cashier', permissions: permissionsForRole('cashier') }
    const stockkeeper = {
      role: 'stockkeeper',
      permissions: permissionsForRole('stockkeeper'),
    }
    expect(canAccessRoute(cashier, 'accounting')).toBe(false)
    expect(canAccessRoute(stockkeeper, 'accounting')).toBe(false)
    expect(hasPermission(cashier, 'accounting_manage')).toBe(false)
    expect(hasPermission(stockkeeper, 'accounting_manage')).toBe(false)
  })

  it('allows owner and maps the accounting route to accounting_view', () => {
    expect(canAccessRoute({ role: 'owner', permissions: ['*'] }, 'accounting')).toBe(true)
    expect(ROUTE_PERMISSIONS.accounting).toBe('accounting_view')
  })

  it('shows the accounting nav item in the management group with shell labels', () => {
    const management = NAV_GROUPS.find((group) => group.key === 'management')
    expect(management).toBeDefined()
    const item = management?.items.find((entry) => entry.route === 'accounting')
    expect(item).toBeDefined()
    expect(item?.labelKey).toBe('accounting')
    expect(item?.label).toBe(shell.ar.nav.items.accounting.label)
    expect(item?.labelEn).toBe(shell.en.nav.items.accounting.label)
    expect(shell.ar.nav.items.accounting.label).toBe('المحاسبة')
    expect(shell.en.nav.items.accounting.label).toBe('Accounting')
  })
})

type NestedTree = { [key: string]: string | NestedTree }

function flattenKeys(tree: NestedTree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return typeof value === 'string' ? [path] : flattenKeys(value, path)
  })
}

function valueAt(tree: NestedTree, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, part) => (node as NestedTree)[part], tree)
}

describe('accounting i18n catalog', () => {
  const arKeys = flattenKeys(accounting.ar as unknown as NestedTree)
  const enKeys = flattenKeys(accounting.en as unknown as NestedTree)

  it('has identical ar/en key sets', () => {
    expect(new Set(arKeys)).toEqual(new Set(enKeys))
    expect(arKeys.length).toBeGreaterThan(100)
  })

  it('has no empty strings in either language', () => {
    for (const tree of [
      accounting.ar as unknown as NestedTree,
      accounting.en as unknown as NestedTree,
    ]) {
      for (const key of flattenKeys(tree)) {
        const value = valueAt(tree, key)
        expect(typeof value).toBe('string')
        expect((value as string).trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('keeps the seven tab labels in both languages', () => {
    const tabs = ['overview', 'accounts', 'journal', 'reports', 'parties', 'cheques', 'assets'] as const
    for (const tab of tabs) {
      expect(accounting.ar.tabs[tab].trim().length).toBeGreaterThan(0)
      expect(accounting.en.tabs[tab].trim().length).toBeGreaterThan(0)
    }
  })
})

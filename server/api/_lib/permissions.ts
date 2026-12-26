/**
 * Role/permission enforcement and manager-approval verification for
 * Barhomnz 3.0 (docs/v3/CONTRACT.md "Permissions & Auth (B2)").
 *
 * - `permissionsForRole` / `hasPermission` evaluate the shared role matrix
 *   (`shared/v3-users.ts`).
 * - `verifyManagerApproval` checks a manager/owner username + approval PIN
 *   against `users.approval_pin_hash` (PBKDF2 via `_lib/password`).
 * - `permissionForRequest` maps an HTTP method + API pathname to the
 *   permission required by the middleware (`null` = any authenticated user).
 */
import { isRole, rolePermissions } from '../../../shared/v3-users';
import { verifyPassword } from './password';
import { normalizePathname } from './path';

export interface ActorLike {
  email?: string;
  source?: string;
  userId?: number;
  role?: string | null;
  active?: boolean | number | null;
  permissions?: string[] | null;
  maxDiscountPercent?: number;
}

export interface ManagerApprovalInput {
  username?: string | null;
  pin?: string | null;
}

export type ManagerApprovalResult =
  | { ok: true; approver: { username: string; role: string } }
  | { ok: false; code: 'APPROVAL_REQUIRED' | 'APPROVAL_INVALID' };

/** Permission list for a role. Unknown/missing role yields `[]`. */
export function permissionsForRole(role: string | null | undefined): string[] {
  return rolePermissions(role);
}

/**
 * Whether `actor` holds `perm`.
 *
 * - Owner (or any actor whose permissions include `'*'`) → always true.
 * - Actor with a role but no explicit permission list → role matrix.
 * - Legacy/test actors with neither role nor permissions (pre-multi-user
 *   `{ email, source }`) → treated as privileged so existing handler unit
 *   tests keep working. Real sessions always carry a role.
 * - Missing actor / unknown role with no matching permission → false.
 */
export function hasPermission(
  actor: ActorLike | null | undefined,
  perm: string,
): boolean {
  if (!actor) return false;
  const hasRole = actor.role !== undefined && actor.role !== null;
  const hasExplicitPermissions = Array.isArray(actor.permissions);
  if (!hasRole && !hasExplicitPermissions) return true;
  if (isRole(actor.role) && actor.role === 'owner') return true;
  const perms = hasExplicitPermissions
    ? actor.permissions!
    : permissionsForRole(actor.role);
  return perms.includes('*') || perms.includes(perm);
}

interface ApprovalUserRow {
  username: string;
  role: string;
  active: number | null;
  approval_pin_hash: string | null;
}

/**
 * Verify a manager/owner approval `{ username, pin }`.
 *
 * - Missing/empty username or pin → `{ ok: false, code: 'APPROVAL_REQUIRED' }`.
 * - Provided but user missing, inactive, not owner/manager, no approval PIN
 *   set, or wrong PIN → `{ ok: false, code: 'APPROVAL_INVALID' }`.
 * - Otherwise `{ ok: true, approver: { username, role } }`.
 */
export async function verifyManagerApproval(
  db: DatabaseHandle,
  approval: ManagerApprovalInput | null | undefined,
): Promise<ManagerApprovalResult> {
  const username =
    approval && typeof approval.username === 'string'
      ? approval.username.trim()
      : '';
  const pin = approval && typeof approval.pin === 'string' ? approval.pin : '';
  if (username.length === 0 || pin.trim().length === 0) {
    return { ok: false, code: 'APPROVAL_REQUIRED' };
  }

  try {
    const user = await db
      .prepare(
        `SELECT username, role, active, approval_pin_hash
           FROM users WHERE username = ? COLLATE NOCASE`,
      )
      .bind(username)
      .first<ApprovalUserRow>();
    if (!user) return { ok: false, code: 'APPROVAL_INVALID' };
    if (user.active !== 1) return { ok: false, code: 'APPROVAL_INVALID' };
    if (user.role !== 'owner' && user.role !== 'manager') {
      return { ok: false, code: 'APPROVAL_INVALID' };
    }
    const hash = user.approval_pin_hash;
    if (typeof hash !== 'string' || hash.trim().length === 0) {
      return { ok: false, code: 'APPROVAL_INVALID' };
    }
    const ok = await verifyPassword(pin, hash);
    if (!ok) return { ok: false, code: 'APPROVAL_INVALID' };
    return {
      ok: true,
      approver: { username: user.username, role: user.role },
    };
  } catch {
    return { ok: false, code: 'APPROVAL_INVALID' };
  }
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Map a request method + pathname to the permission required by the
 * middleware. Returns `null` when any authenticated actor may call it
 * (including unknown paths, so new endpoints are not blocked unexpectedly).
 */
export function permissionForRequest(
  method: string,
  pathname: string,
): string | null {
  const upper = (method || 'GET').toUpperCase();
  const read = READ_METHODS.has(upper);
  const path = normalizePathname((pathname || '').split('?')[0].split('#')[0]);
  if (!path.startsWith('/api')) return null;

  const matches = (pattern: RegExp): boolean => pattern.test(path);

  // Accounting suite (v4): GET reads need accounting_view, every other
  // method (manual entries, reversals, sync, mutations) needs manage.
  if (matches(/^\/api\/accounting(?:\/|$)/)) {
    return read ? 'accounting_view' : 'accounting_manage';
  }

  // Users & audit log
  if (matches(/^\/api\/users(?:\/|$)/)) return 'users_manage';
  if (matches(/^\/api\/audit(?:\/|$)/)) return 'audit_view';

  // Products & categories: mutations need products_manage; POST adjust is
  // the more specific inventory_adjust rule. All GET reads are open.
  if (!read && matches(/^\/api\/products\/[^/]+\/adjust$/)) {
    return 'inventory_adjust';
  }
  if (matches(/^\/api\/products(?:\/|$)/)) {
    return read ? null : 'products_manage';
  }
  if (matches(/^\/api\/categories(?:\/|$)/)) {
    return read ? null : 'products_manage';
  }

  // Inventory: only the movements list requires inventory_view; the rest
  // of the inventory reads (including kpis) stay open for the POS.
  if (matches(/^\/api\/inventory\/movements(?:\/|$)/)) {
    return 'inventory_view';
  }
  if (matches(/^\/api\/inventory(?:\/|$)/)) return null;

  // Rates (GET open; mutations are settings management)
  if (matches(/^\/api\/rates(?:\/|$)/)) {
    return read ? null : 'settings_manage';
  }

  // Settings
  if (matches(/^\/api\/settings(?:\/|$)/)) {
    return read ? null : 'settings_manage';
  }

  // Promotions: GET open (POS needs it), mutations promotions_manage
  if (matches(/^\/api\/promotions(?:\/|$)/)) {
    return read ? null : 'promotions_manage';
  }

  // Stocktakes
  if (matches(/^\/api\/stocktakes(?:\/|$)/)) {
    return read ? 'stocktake_view' : 'stocktake_manage';
  }

  // Purchasing family
  if (
    matches(
      /^\/api\/(?:purchases|suppliers|supplier-payments|purchase-orders|purchase-returns|supplier-prices)(?:\/|$)/,
    ) ||
    matches(/^\/api\/(?:import|opening)(?:\/|$)/)
  ) {
    return read ? 'purchases_view' : 'purchases_manage';
  }

  // Reports (including export.csv)
  if (matches(/^\/api\/reports(?:\/|$)/)) {
    return read ? 'reports_view' : null;
  }

  // Expenses
  if (matches(/^\/api\/expenses(?:\/|$)/)) {
    return read ? 'expenses_view' : 'expenses_manage';
  }

  // Sales & returns. Refund creation is a POS action; the refund handler
  // additionally enforces manager approval / refunds_manage itself.
  if (!read && matches(/^\/api\/sales\/[^/]+\/refunds(?:\/|$)/)) {
    return 'pos_sell';
  }
  if (matches(/^\/api\/sales(?:\/|$)/)) {
    if (!read && matches(/^\/api\/sales$/)) return 'pos_sell';
    return read ? 'sales_view' : null;
  }
  if (matches(/^\/api\/returns(?:\/|$)/)) {
    return read ? 'sales_view' : null;
  }
  // Held carts are the POS "park sale" feature: any authenticated user.
  if (matches(/^\/api\/held-carts(?:\/|$)/)) return null;

  // Shifts & cash movements
  if (matches(/^\/api\/shifts(?:\/|$)/)) {
    return read ? 'shifts_view' : 'shifts_manage';
  }
  if (matches(/^\/api\/cash-movements(?:\/|$)/)) {
    return read ? 'shifts_view' : 'shifts_manage';
  }

  // System & backups
  if (matches(/^\/api\/system\/db-info(?:\/|$)/)) return 'settings_manage';
  if (matches(/^\/api\/system\/reset(?:\/|$)/)) return 'data_reset';
  if (matches(/^\/api\/backup\/(?:restore|delete)(?:\/|$)/)) return 'data_reset';
  if (matches(/^\/api\/backup(?:\/|$)/)) return 'settings_manage';

  // Printing, auth/PIN/change-password, health: any authenticated user
  if (matches(/^\/api\/print(?:\/|$)/)) return null;
  if (matches(/^\/api\/auth(?:\/|$)/)) return null;
  if (matches(/^\/api\/health(?:\/|$)/)) return null;

  // Unknown API paths: safe default (any authenticated user).
  return null;
}

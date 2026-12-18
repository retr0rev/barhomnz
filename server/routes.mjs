/**
 * Explicit route table: every API endpoint the client
 * uses, mapped to the handler function that serves it.
 *
 * The desktop server resolves routes from this table (`server/api/sales/[id].ts`).
 * Here they are spelled out so a missing route is a startup error, not
 * a silent 404 in production. Handler modules are imported statically
 * so esbuild can bundle the whole server into one file.
 */
import * as health from './api/health.ts';
import * as products from './api/products.ts';
import * as categories from './api/categories.ts';
import * as inventory from './api/inventory.ts';
import * as kpis from './api/inventory/kpis.ts';
import * as purchases from './api/purchases.ts';
import * as supplierPayments from './api/supplierPayments.ts';
import * as sales from './api/sales.ts';
import * as refunds from './api/refunds.ts';
import * as rates from './api/rates.ts';
import * as shifts from './api/shifts.ts';
import * as settings from './api/settings.ts';
import * as reports from './api/reports.ts';
import * as suppliers from './api/suppliers.ts';
import * as openingImport from './api/import/opening.ts';
import * as expenses from './api/expenses.ts';
import * as auth from './api/auth.ts';
import * as pin from './api/pin.ts';
import * as backup from './api/backup.ts';
import * as customers from './api/customers.ts';
import * as heldCarts from './api/heldCarts.ts';
import * as purchaseOrders from './api/purchaseOrders.ts';
import * as system from './api/system.ts';

/**
 * `pattern` uses `:name` segments; `:rest` at the end matches any
 * remainder (the `:rest` catch-all). Order matters: the first
 * match wins, so literal routes precede parameterised ones.
 */
export const ROUTES = [
  // Health / auth (auth is NOT behind the session gate)
  { method: 'GET', pattern: '/api/health', handler: health.onRequestGet, public: true },
  { method: 'GET', pattern: '/api/auth/me', handler: auth.onRequestGetMe, public: true },
  { method: 'POST', pattern: '/api/auth/login', handler: auth.onRequestPostLogin, public: true },
  { method: 'POST', pattern: '/api/auth/logout', handler: auth.onRequestPostLogout, public: true },
  { method: 'POST', pattern: '/api/auth/change-password', handler: auth.onRequestPostChangePassword },

  // PIN lock (authenticated)
  { method: 'GET', pattern: '/api/auth/pin', handler: pin.onRequestGet },
  { method: 'POST', pattern: '/api/auth/pin/verify', handler: pin.onRequestPostVerify },
  { method: 'POST', pattern: '/api/auth/pin/set', handler: pin.onRequestPostSet },
  { method: 'POST', pattern: '/api/auth/pin/remove', handler: pin.onRequestPostRemove },

  // Products
  { method: 'POST', pattern: '/api/products/generate-barcode', handler: products.onRequestGenerateBarcode },
  { method: 'GET', pattern: '/api/products', handler: products.onRequestGet },
  { method: 'POST', pattern: '/api/products', handler: products.onRequestPost },
  { method: 'PATCH', pattern: '/api/products/:id', handler: products.onRequestPatch },
  { method: 'DELETE', pattern: '/api/products/:id', handler: products.onRequestDelete },
  { method: 'POST', pattern: '/api/products/:id/adjust', handler: products.onRequestAdjust },

  // Categories
  { method: 'GET', pattern: '/api/categories', handler: categories.onRequestGet },
  { method: 'POST', pattern: '/api/categories', handler: categories.onRequestPost },
  { method: 'PATCH', pattern: '/api/categories/:id', handler: categories.onRequestPatch },
  { method: 'DELETE', pattern: '/api/categories/:id', handler: categories.onRequestDelete },

  // Inventory
  { method: 'GET', pattern: '/api/inventory/kpis', handler: kpis.onRequestGet },
  { method: 'GET', pattern: '/api/inventory/movements', handler: inventory.onRequestMovements },
  { method: 'GET', pattern: '/api/inventory', handler: inventory.onRequestGet },

  // Suppliers
  { method: 'GET', pattern: '/api/suppliers', handler: suppliers.onRequestGet },
  { method: 'POST', pattern: '/api/suppliers', handler: suppliers.onRequestPost },
  { method: 'PATCH', pattern: '/api/suppliers/:id', handler: suppliers.onRequestPatch },
  { method: 'DELETE', pattern: '/api/suppliers/:id', handler: suppliers.onRequestDelete },

  // Customers + loyalty/debt
  { method: 'GET', pattern: '/api/customers', handler: customers.onRequestGet },
  { method: 'POST', pattern: '/api/customers', handler: customers.onRequestPost },
  { method: 'PATCH', pattern: '/api/customers/:id', handler: customers.onRequestPatch },
  { method: 'DELETE', pattern: '/api/customers/:id', handler: customers.onRequestDelete },
  { method: 'POST', pattern: '/api/customers/:id/collect-debt', handler: customers.onRequestCollectDebt },

  // Held carts
  { method: 'GET', pattern: '/api/held-carts', handler: heldCarts.onRequestGet },
  { method: 'POST', pattern: '/api/held-carts', handler: heldCarts.onRequestPost },
  { method: 'DELETE', pattern: '/api/held-carts/:id', handler: heldCarts.onRequestDelete },

  // Purchase orders
  { method: 'GET', pattern: '/api/purchase-orders', handler: purchaseOrders.onRequestGet },
  { method: 'POST', pattern: '/api/purchase-orders', handler: purchaseOrders.onRequestPost },
  { method: 'GET', pattern: '/api/purchase-orders/:id', handler: purchaseOrders.onRequestGet },
  { method: 'POST', pattern: '/api/purchase-orders/:id/receive', handler: purchaseOrders.onRequestReceive },
  { method: 'POST', pattern: '/api/purchase-orders/:id/cancel', handler: purchaseOrders.onRequestCancel },

  // Purchases + supplier payments
  { method: 'GET', pattern: '/api/purchases', handler: purchases.onRequestGet },
  { method: 'POST', pattern: '/api/purchases', handler: purchases.onRequestPost },
  { method: 'PATCH', pattern: '/api/purchases/:id', handler: purchases.onRequestPatch },
  { method: 'DELETE', pattern: '/api/purchases/:id', handler: purchases.onRequestDelete },
  { method: 'GET', pattern: '/api/supplier-payments', handler: supplierPayments.onRequestGet },
  { method: 'POST', pattern: '/api/supplier-payments', handler: supplierPayments.onRequestPost },
  { method: 'DELETE', pattern: '/api/supplier-payments/:id', handler: supplierPayments.onRequestDelete },

  // Bulk opening stock (paste from a spreadsheet)
  { method: 'POST', pattern: '/api/import/opening', handler: openingImport.onRequestPost },

  // Drawer expenses
  { method: 'GET', pattern: '/api/expenses', handler: expenses.onRequestGet },
  { method: 'POST', pattern: '/api/expenses', handler: expenses.onRequestPost },
  { method: 'DELETE', pattern: '/api/expenses/:id', handler: expenses.onRequestDelete },

  // Local database backups (desktop app only)
  { method: 'GET', pattern: '/api/backup', handler: backup.onRequestGet },
  { method: 'POST', pattern: '/api/backup', handler: backup.onRequestPostCreate },
  { method: 'GET', pattern: '/api/backup/download', handler: backup.onRequestGetDownload },
  { method: 'POST', pattern: '/api/backup/restore', handler: backup.onRequestPostRestore },
  { method: 'POST', pattern: '/api/backup/delete', handler: backup.onRequestPostDelete },

  // Sales + refunds
  { method: 'GET', pattern: '/api/sales', handler: sales.onRequestGet },
  { method: 'POST', pattern: '/api/sales', handler: sales.onRequestPost },
  { method: 'GET', pattern: '/api/sales/:id', handler: sales.onRequestGet },
  { method: 'POST', pattern: '/api/sales/:id/refunds', handler: refunds.onRequestPost },
  { method: 'GET', pattern: '/api/returns', handler: refunds.onRequestGetList },

  // Rates
  { method: 'GET', pattern: '/api/rates', handler: rates.onRequestGet },
  { method: 'POST', pattern: '/api/rates', handler: rates.onRequestPost },

  // Shifts (catch-all: /current, /open, /:id/close)
  { method: 'GET', pattern: '/api/shifts/:rest', handler: shifts.onRequest },
  { method: 'POST', pattern: '/api/shifts/:rest', handler: shifts.onRequest },
  { method: 'GET', pattern: '/api/shifts', handler: shifts.onRequest },
  { method: 'POST', pattern: '/api/shifts', handler: shifts.onRequest },

  // Settings
  { method: 'GET', pattern: '/api/settings', handler: settings.onRequestGet },
  { method: 'PUT', pattern: '/api/settings', handler: settings.onRequestPut },

  // System (db info, guarded reset)
  { method: 'GET', pattern: '/api/system/db-info', handler: system.onRequestDbInfo },
  { method: 'POST', pattern: '/api/system/reset', handler: system.onRequestReset },

  // Reports (single catch-all handler; it parses the sub-path itself)
  { method: 'GET', pattern: '/api/reports/:rest', handler: reports.onRequest },
  { method: 'GET', pattern: '/api/reports', handler: reports.onRequest },
];

/**
 * Match `pathname` against a pattern. Returns the extracted params, or
 * `null` when it does not match.
 */
export function matchPattern(pattern, pathname) {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = pathname.split('/').filter(Boolean);

  const params = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const part = patternParts[i];
    if (part === ':rest') {
      // Catch-all: consume the remainder (may be empty).
      params.rest = pathParts.slice(i).join('/');
      return params;
    }
    if (i >= pathParts.length) return null;
    if (part.startsWith(':')) {
      params[part.slice(1)] = decodeURIComponent(pathParts[i]);
      continue;
    }
    if (part !== pathParts[i]) return null;
  }
  // Pattern exhausted: only an exact-length path matches (no :rest).
  if (pathParts.length !== patternParts.length) return null;
  return params;
}

/** Find the first route matching method + pathname. */
export function resolveRoute(method, pathname) {
  const upper = method.toUpperCase();
  for (const route of ROUTES) {
    if (route.method !== upper) continue;
    const params = matchPattern(route.pattern, pathname);
    if (params) return { route, params };
  }
  return null;
}

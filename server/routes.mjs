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
import * as productImages from './api/productImages.ts';
import * as promotions from './api/promotions.ts';
import * as accountingAccounts from './api/accountingAccounts.ts';
import * as accountingJournal from './api/accountingJournal.ts';
import * as accountingVouchers from './api/accountingVouchers.ts';
import * as accountingOpening from './api/accountingOpening.ts';
import * as accountingClosing from './api/accountingClosing.ts';
import * as accountingPeriodLock from './api/accountingPeriodLock.ts';
import * as accountingAging from './api/accountingAging.ts';
import * as accountingCashForecast from './api/accountingCashForecast.ts';
import * as accountingTax from './api/accountingTax.ts';
import * as bankReconciliation from './api/bankReconciliation.ts';
import * as costCenters from './api/costCenters.ts';
import * as budgets from './api/budgets.ts';
import * as accountingPayroll from './api/accountingPayroll.ts';
import * as accountingReports from './api/accountingReports.ts';
import * as accountingCheques from './api/accountingCheques.ts';
import * as inventoryStatement from './api/inventoryStatement.ts';
import * as inventoryValuation from './api/inventoryValuation.ts';
import * as warehouses from './api/warehouses.ts';
import * as accountingAssets from './api/accountingAssets.ts';
import * as categories from './api/categories.ts';
import * as inventory from './api/inventory.ts';
import * as kpis from './api/inventory/kpis.ts';
import * as purchases from './api/purchases.ts';
import * as purchaseReturns from './api/purchaseReturns.ts';
import * as supplierPrices from './api/supplierPrices.ts';
import * as supplierPayments from './api/supplierPayments.ts';
import * as stocktakes from './api/stocktakes.ts';
import * as cashMovements from './api/cashMovements.ts';
import * as print from './api/print.ts';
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
import * as users from './api/users.ts';
import * as audit from './api/audit.ts';
import * as pin from './api/pin.ts';
import * as backup from './api/backup.ts';
import * as customers from './api/customers.ts';
import * as heldCarts from './api/heldCarts.ts';
import * as purchaseOrders from './api/purchaseOrders.ts';
import * as system from './api/system.ts';
import { normalizePathname } from './api/_lib/path.ts';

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

  // Users + audit log
  { method: 'GET', pattern: '/api/users', handler: users.onRequestGet },
  { method: 'POST', pattern: '/api/users', handler: users.onRequestPost },
  { method: 'PATCH', pattern: '/api/users/:id', handler: users.onRequestPatch },
  { method: 'GET', pattern: '/api/audit/export.csv', handler: audit.onRequestExportCsv },
  { method: 'GET', pattern: '/api/audit', handler: audit.onRequestGet },

  // PIN lock (authenticated)
  { method: 'GET', pattern: '/api/auth/pin', handler: pin.onRequestGet },
  { method: 'POST', pattern: '/api/auth/pin/verify', handler: pin.onRequestPostVerify },
  { method: 'POST', pattern: '/api/auth/pin/set', handler: pin.onRequestPostSet },
  { method: 'POST', pattern: '/api/auth/pin/remove', handler: pin.onRequestPostRemove },

  // Products
  { method: 'POST', pattern: '/api/products/generate-barcode', handler: products.onRequestGenerateBarcode },
  { method: 'GET', pattern: '/api/products', handler: products.onRequestGet },
  { method: 'POST', pattern: '/api/products', handler: products.onRequestPost },
  { method: 'GET', pattern: '/api/products/:id/image', handler: productImages.onRequestGetImage },
  { method: 'PUT', pattern: '/api/products/:id/image', handler: productImages.onRequestPutImage },
  { method: 'DELETE', pattern: '/api/products/:id/image', handler: productImages.onRequestDeleteImage },
  { method: 'PATCH', pattern: '/api/products/:id', handler: products.onRequestPatch },
  { method: 'DELETE', pattern: '/api/products/:id', handler: products.onRequestDelete },
  { method: 'POST', pattern: '/api/products/:id/adjust', handler: products.onRequestAdjust },

  // Promotions
  { method: 'GET', pattern: '/api/promotions', handler: promotions.onRequestGet },
  { method: 'POST', pattern: '/api/promotions', handler: promotions.onRequestPost },
  { method: 'PATCH', pattern: '/api/promotions/:id', handler: promotions.onRequestPatch },
  { method: 'DELETE', pattern: '/api/promotions/:id', handler: promotions.onRequestDelete },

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
  { method: 'GET', pattern: '/api/customers/:id/supplier-purchases', handler: customers.onRequestSupplierPurchases },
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

  // Purchase returns + supplier price comparison
  { method: 'GET', pattern: '/api/purchase-returns', handler: purchaseReturns.onRequestGet },
  { method: 'POST', pattern: '/api/purchase-returns', handler: purchaseReturns.onRequestPost },
  { method: 'GET', pattern: '/api/supplier-prices', handler: supplierPrices.onRequestGet },

  // Stocktake sessions
  { method: 'GET', pattern: '/api/stocktakes', handler: stocktakes.onRequestGet },
  { method: 'POST', pattern: '/api/stocktakes', handler: stocktakes.onRequestPost },
  { method: 'GET', pattern: '/api/stocktakes/:id', handler: stocktakes.onRequestGet },
  { method: 'POST', pattern: '/api/stocktakes/:id/scan', handler: stocktakes.onRequestScan },
  { method: 'PATCH', pattern: '/api/stocktakes/:id/items/:itemId', handler: stocktakes.onRequestPatch },
  { method: 'POST', pattern: '/api/stocktakes/:id/complete', handler: stocktakes.onRequestComplete },
  { method: 'POST', pattern: '/api/stocktakes/:id/cancel', handler: stocktakes.onRequestCancel },

  // Printer / cash movements
  { method: 'POST', pattern: '/api/print/test', handler: print.onRequestTest },
  { method: 'POST', pattern: '/api/print/receipt', handler: print.onRequestReceipt },
  { method: 'POST', pattern: '/api/print/open-drawer', handler: print.onRequestOpenDrawer },
  { method: 'POST', pattern: '/api/print/shift-report', handler: print.onRequestShiftReport },
  { method: 'GET', pattern: '/api/print/printers', handler: print.onRequestPrinters },
  { method: 'GET', pattern: '/api/cash-movements', handler: cashMovements.onRequestGet },
  { method: 'POST', pattern: '/api/cash-movements', handler: cashMovements.onRequestPost },

  // Bulk opening stock (paste from a spreadsheet)
  { method: 'POST', pattern: '/api/import/opening', handler: openingImport.onRequestPost },

  // Drawer expenses
  { method: 'GET', pattern: '/api/expenses', handler: expenses.onRequestGet },
  { method: 'POST', pattern: '/api/expenses', handler: expenses.onRequestPost },
  { method: 'DELETE', pattern: '/api/expenses/:id', handler: expenses.onRequestDelete },

  // Local database backups (desktop app only)
  { method: 'GET', pattern: '/api/backup', handler: backup.onRequestGet },
  { method: 'POST', pattern: '/api/backup', handler: backup.onRequestPostCreate },
  { method: 'GET', pattern: '/api/backup/preview', handler: backup.onRequestGetPreview },
  { method: 'GET', pattern: '/api/backup/download', handler: backup.onRequestGetDownload },
  { method: 'POST', pattern: '/api/backup/restore', handler: backup.onRequestPostRestore },
  { method: 'POST', pattern: '/api/backup/delete', handler: backup.onRequestPostDelete },

  // Sales + refunds
  { method: 'GET', pattern: '/api/sales', handler: sales.onRequestGet },
  { method: 'POST', pattern: '/api/sales', handler: sales.onRequestPost },
  { method: 'GET', pattern: '/api/sales/:id', handler: sales.onRequestGet },
  { method: 'POST', pattern: '/api/sales/:id/refunds', handler: refunds.onRequestPost },
  { method: 'GET', pattern: '/api/returns', handler: refunds.onRequestGetList },

  // Rates (explicit auto-sync subpaths precede the base route)
  { method: 'GET', pattern: '/api/rates/auto-status', handler: rates.onRequestGetAutoStatus },
  { method: 'PUT', pattern: '/api/rates/auto-key', handler: rates.onRequestPutAutoKey },
  { method: 'DELETE', pattern: '/api/rates/auto-key', handler: rates.onRequestDeleteAutoKey },
  { method: 'POST', pattern: '/api/rates/sync', handler: rates.onRequestPostSync },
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

  // Warehouses + inventory valuation (5.0)
  { method: 'GET', pattern: '/api/warehouses/stock', handler: warehouses.onRequestStock },
  { method: 'GET', pattern: '/api/warehouses/transfers', handler: warehouses.onRequestTransfers },
  { method: 'POST', pattern: '/api/warehouses/transfers', handler: warehouses.onRequestCreateTransfer },
  { method: 'GET', pattern: '/api/warehouses/transfers/:id', handler: warehouses.onRequestGetTransfer },
  { method: 'GET', pattern: '/api/warehouses', handler: warehouses.onRequestList },
  { method: 'POST', pattern: '/api/warehouses', handler: warehouses.onRequestCreate },
  { method: 'PATCH', pattern: '/api/warehouses/:id', handler: warehouses.onRequestUpdate },
  { method: 'DELETE', pattern: '/api/warehouses/:id', handler: warehouses.onRequestDelete },

  // Reports — detailed inventory statement + valuation explicit routes precede the catch-all
  { method: 'GET', pattern: '/api/reports/inventory-valuation', handler: inventoryValuation.onRequestGet },
  { method: 'GET', pattern: '/api/reports/inventory-statement/movements', handler: inventoryStatement.onRequestMovements },
  { method: 'GET', pattern: '/api/reports/inventory-statement', handler: inventoryStatement.onRequestSummary },

  // Reports (single catch-all handler; it parses the sub-path itself)
  { method: 'GET', pattern: '/api/reports/:rest', handler: reports.onRequest },
  { method: 'GET', pattern: '/api/reports', handler: reports.onRequest },

  // Accounting suite (v4)
  { method: 'GET', pattern: '/api/accounting/summary', handler: accountingReports.onRequestSummary },
  { method: 'POST', pattern: '/api/accounting/sync', handler: accountingReports.onRequestSync },
  { method: 'GET', pattern: '/api/accounting/period-lock', handler: accountingPeriodLock.onRequestGet },
  { method: 'GET', pattern: '/api/accounting/aging', handler: accountingAging.onRequestGet },
  { method: 'GET', pattern: '/api/accounting/cash-forecast', handler: accountingCashForecast.onRequestGet },
  { method: 'GET', pattern: '/api/accounting/tax-report', handler: accountingTax.onRequestGet },
  { method: 'GET', pattern: '/api/accounting/bank-reconciliations', handler: bankReconciliation.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/bank-reconciliations', handler: bankReconciliation.onRequestPost },
  { method: 'GET', pattern: '/api/accounting/bank-reconciliations/:id', handler: bankReconciliation.onRequestGet },
  { method: 'DELETE', pattern: '/api/accounting/bank-reconciliations/:id', handler: bankReconciliation.onRequestDelete },
  { method: 'GET', pattern: '/api/accounting/cost-centers/report', handler: costCenters.onRequestReport },
  { method: 'GET', pattern: '/api/accounting/cost-centers', handler: costCenters.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/cost-centers', handler: costCenters.onRequestPost },
  { method: 'PATCH', pattern: '/api/accounting/cost-centers/:id', handler: costCenters.onRequestPatch },
  { method: 'DELETE', pattern: '/api/accounting/cost-centers/:id', handler: costCenters.onRequestDelete },
  { method: 'GET', pattern: '/api/accounting/budgets', handler: budgets.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/budgets', handler: budgets.onRequestPost },
  { method: 'GET', pattern: '/api/accounting/budgets/:id', handler: budgets.onRequestGet },
  { method: 'PATCH', pattern: '/api/accounting/budgets/:id', handler: budgets.onRequestPatch },
  { method: 'DELETE', pattern: '/api/accounting/budgets/:id', handler: budgets.onRequestDelete },
  { method: 'GET', pattern: '/api/accounting/employees', handler: accountingPayroll.onRequestEmployeesGet },
  { method: 'POST', pattern: '/api/accounting/employees', handler: accountingPayroll.onRequestEmployeesCreate },
  { method: 'PATCH', pattern: '/api/accounting/employees/:id', handler: accountingPayroll.onRequestEmployeesPatch },
  { method: 'DELETE', pattern: '/api/accounting/employees/:id', handler: accountingPayroll.onRequestEmployeesDelete },
  { method: 'GET', pattern: '/api/accounting/payroll', handler: accountingPayroll.onRequestPayrollList },
  { method: 'POST', pattern: '/api/accounting/payroll', handler: accountingPayroll.onRequestPayrollCreate },
  { method: 'GET', pattern: '/api/accounting/payroll/:id', handler: accountingPayroll.onRequestPayrollGet },
  { method: 'DELETE', pattern: '/api/accounting/payroll/:id', handler: accountingPayroll.onRequestPayrollDelete },
  { method: 'POST', pattern: '/api/accounting/payroll/:id/post', handler: accountingPayroll.onRequestPayrollPost },
  { method: 'POST', pattern: '/api/accounting/payroll/:id/reverse', handler: accountingPayroll.onRequestPayrollReverse },
  { method: 'GET', pattern: '/api/accounting/reports/:rest', handler: accountingReports.onRequestGet },
  { method: 'GET', pattern: '/api/accounting/accounts', handler: accountingAccounts.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/accounts', handler: accountingAccounts.onRequestPost },
  { method: 'PATCH', pattern: '/api/accounting/accounts/:id', handler: accountingAccounts.onRequestPatch },
  { method: 'DELETE', pattern: '/api/accounting/accounts/:id', handler: accountingAccounts.onRequestDelete },
  { method: 'GET', pattern: '/api/accounting/journal', handler: accountingJournal.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/journal', handler: accountingJournal.onRequestPost },
  { method: 'GET', pattern: '/api/accounting/journal/:id', handler: accountingJournal.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/journal/:id/reverse', handler: accountingJournal.onRequestReverse },
  { method: 'GET', pattern: '/api/accounting/vouchers', handler: accountingVouchers.onRequestList },
  { method: 'POST', pattern: '/api/accounting/vouchers', handler: accountingVouchers.onRequestCreate },
  { method: 'GET', pattern: '/api/accounting/vouchers/:id', handler: accountingVouchers.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/vouchers/:id/reverse', handler: accountingVouchers.onRequestReverse },
  { method: 'GET', pattern: '/api/accounting/opening-entry', handler: accountingOpening.onRequestList },
  { method: 'POST', pattern: '/api/accounting/opening-entry', handler: accountingOpening.onRequestCreate },
  { method: 'POST', pattern: '/api/accounting/opening-entry/:id/reverse', handler: accountingOpening.onRequestReverse },
  { method: 'GET', pattern: '/api/accounting/closing', handler: accountingClosing.onRequestPreview },
  { method: 'POST', pattern: '/api/accounting/closing', handler: accountingClosing.onRequestCreate },
  { method: 'POST', pattern: '/api/accounting/closing/:id/reverse', handler: accountingClosing.onRequestReverse },
  { method: 'GET', pattern: '/api/accounting/cheques', handler: accountingCheques.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/cheques', handler: accountingCheques.onRequestPost },
  { method: 'POST', pattern: '/api/accounting/cheques/:id/status', handler: accountingCheques.onRequestStatus },
  { method: 'PATCH', pattern: '/api/accounting/cheques/:id', handler: accountingCheques.onRequestPatch },
  { method: 'DELETE', pattern: '/api/accounting/cheques/:id', handler: accountingCheques.onRequestDelete },
  { method: 'GET', pattern: '/api/accounting/fixed-assets', handler: accountingAssets.onRequestGet },
  { method: 'POST', pattern: '/api/accounting/fixed-assets', handler: accountingAssets.onRequestPost },
  { method: 'POST', pattern: '/api/accounting/fixed-assets/depreciate', handler: accountingAssets.onRequestDepreciate },
  { method: 'PATCH', pattern: '/api/accounting/fixed-assets/:id', handler: accountingAssets.onRequestPatch },
  { method: 'DELETE', pattern: '/api/accounting/fixed-assets/:id', handler: accountingAssets.onRequestDelete },
];

/**
 * Match `pathname` against a pattern. Returns the extracted params, or
 * `null` when it does not match.
 */
export function matchPattern(pattern, pathname) {
  const canonicalPath = normalizePathname(pathname);
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = canonicalPath.split('/').filter(Boolean);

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
  const canonicalPath = normalizePathname(pathname);
  for (const route of ROUTES) {
    if (route.method !== upper) continue;
    const params = matchPattern(route.pattern, canonicalPath);
    if (params) return { route, params };
  }
  return null;
}

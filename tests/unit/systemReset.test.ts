// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { onRequestReset } from '../../server/api/system';
import { hashPassword } from '../../server/api/_lib/auth';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

async function seedOwner(db: DatabaseHandle): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (username, password_hash, role, active)
       VALUES ('owner', ?, 'owner', 1)`,
    )
    .bind(await hashPassword('ownerpass123'))
    .run();
}

async function callReset(db: DatabaseHandle, mode: 'clear' | 'demo'): Promise<Response> {
  return onRequestReset({
    request: jsonRequest('http://localhost/api/system/reset', 'POST', {
      mode,
      password: 'ownerpass123',
    }),
    env: { DB: db },
    data: { actor: { email: 'owner', username: 'owner', role: 'owner' } } as never,
  });
}

async function seedEveryBusinessTable(db: DatabaseHandle): Promise<void> {
  const run = async (sql: string, ...binds: unknown[]): Promise<number> => {
    const res = await db.prepare(sql).bind(...binds).run();
    return Number(res.meta.last_row_id);
  };

  await run(
    `INSERT INTO settings (key, value) VALUES ('shop_name_ar', 'متجر الاختبار')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  await run(
    `INSERT INTO exchange_rates (currency, effective_date, units_per_usd)
     VALUES ('SYP', '2026-12-20', '15000')`,
  );

  const categoryId = await run(
    `INSERT INTO categories (name_en, name_ar, active) VALUES ('Food', 'طعام', 1)`,
  );
  const productId = await run(
    `INSERT INTO products (sku, name_en, cost_usd_cents, on_hand, category_id)
     VALUES ('T-1', 'Test product', 100, 5, ?)`,
    categoryId,
  );
  await run(
    `INSERT INTO product_units (product_id, unit, factor) VALUES (?, 'dozen', 12)`,
    productId,
  );
  await run(
    `INSERT INTO product_images (product_id, mime, data) VALUES (?, 'image/png', X'89504E47')`,
    productId,
  );

  const supplierId = await run(
    `INSERT INTO suppliers (name, active) VALUES ('مورد اختبار', 1)`,
  );
  const purchaseId = await run(
    `INSERT INTO purchases (supplier_id, received_at, total_cost_usd_cents, client_request_id)
     VALUES (?, '2026-12-20', 1000, 'purchase-test-1')`,
    supplierId,
  );
  const purchaseItemId = await run(
    `INSERT INTO purchase_items
       (purchase_id, product_id, qty, unit_cost_usd_cents, line_total_usd_cents)
     VALUES (?, ?, 10, 100, 1000)`,
    purchaseId,
    productId,
  );
  const purchaseReturnId = await run(
    `INSERT INTO purchase_returns
       (return_no, purchase_id, supplier_id, business_date, total_usd_cents, client_request_id)
     VALUES ('PR-TEST-1', ?, ?, '2026-12-20', 100, 'pr-test-1')`,
    purchaseId,
    supplierId,
  );
  await run(
    `INSERT INTO purchase_return_items
       (return_id, purchase_item_id, product_id, sku, qty, base_qty,
        unit_cost_usd_cents, line_total_usd_cents)
     VALUES (?, ?, ?, 'T-1', 1, 1, 100, 100)`,
    purchaseReturnId,
    purchaseItemId,
    productId,
  );
  const purchaseOrderId = await run(
    `INSERT INTO purchase_orders (po_no, supplier_id, status, created_at)
     VALUES ('PO-TEST-1', ?, 'ordered', '2026-12-20T08:00:00Z')`,
    supplierId,
  );
  await run(
    `INSERT INTO purchase_order_items
       (purchase_order_id, product_id, sku, qty, unit_cost_usd_cents, total_usd_cents)
     VALUES (?, ?, 'T-1', 1, 100, 100)`,
    purchaseOrderId,
    productId,
  );

  const shiftId = await run(
    `INSERT INTO shifts (business_date, status, opened_at)
     VALUES ('2026-12-20', 'open', '2026-12-20T08:00:00Z')`,
  );
  await run(
    `INSERT INTO shift_currency_totals (shift_id, currency, opening_float_minor)
     VALUES (?, 'USD', 1000)`,
    shiftId,
  );
  await run(
    `INSERT INTO cash_movements
       (shift_id, business_date, kind, currency, amount_minor, reason)
     VALUES (?, '2026-12-20', 'pay_in', 'USD', 100, 'test movement')`,
    shiftId,
  );
  await run(
    `INSERT INTO expenses
       (shift_id, business_date, category, amount_minor, currency, amount_usd_cents,
        payment_method, client_request_id, created_at)
     VALUES (?, '2026-12-20', 'other', 50, 'USD', 50, 'cash', 'exp-test-1', '2026-12-20T09:00:00Z')`,
    shiftId,
  );
  await run(
    `INSERT INTO supplier_payments
       (supplier_id, purchase_id, amount_usd_cents, method, paid_at, client_request_id, shift_id)
     VALUES (?, ?, 100, 'cash', '2026-12-20', 'sp-test-1', ?)`,
    supplierId,
    purchaseId,
    shiftId,
  );

  const sessionId = await run(
    `INSERT INTO stocktake_sessions (name, status) VALUES ('جلسة جرد', 'counting')`,
  );
  await run(
    `INSERT INTO stocktake_items (session_id, product_id) VALUES (?, ?)`,
    sessionId,
    productId,
  );
  await run(
    `INSERT INTO promotions (name, type) VALUES ('عرض اختبار', 'percent_off')`,
  );

  await run(
    `INSERT INTO audit_log (username, role, action, summary)
     VALUES ('owner', 'owner', 'test.action', 'test audit row')`,
  );

  const customAccountId = await run(
    `INSERT INTO accounts (code, name_ar, name_en, type, is_system, active)
     VALUES ('6999', 'حساب مخصص', 'Custom account', 'expense', 0, 1)`,
  );
  const entryId = await run(
    `INSERT INTO journal_entries (entry_no, entry_date, description)
     VALUES ('JE-TEST-1', '2026-12-20', 'قيد اختبار')`,
  );
  await run(
    `INSERT INTO journal_lines (entry_id, account_id, debit_usd_cents, credit_usd_cents)
     VALUES (?, ?, 100, 0)`,
    entryId,
    customAccountId,
  );
  await run(
    `INSERT INTO journal_lines (entry_id, account_id, debit_usd_cents, credit_usd_cents)
     VALUES (?, (SELECT id FROM accounts WHERE system_key = 'opening_equity'), 0, 100)`,
    entryId,
  );
  await run(
    `INSERT INTO vouchers
       (voucher_no, kind, voucher_date, contra_account_id, method, currency,
        amount_minor, amount_usd_cents, description)
     VALUES ('RV-TEST-1', 'receipt', '2026-12-20', ?, 'card', 'USD', 100, 100, 'سند اختبار')`,
    customAccountId,
  );
  await run(
    `INSERT INTO fiscal_closings
       (fiscal_year, from_date, to_date, entry_id, net_income_usd_cents,
        revenue_total_usd_cents, expense_total_usd_cents)
     VALUES (2025, '2025-01-01', '2025-12-31', ?, 0, 0, 0)`,
    entryId,
  );
  await run(
    `INSERT INTO cheques
       (cheque_no, direction, party_name, amount_minor, amount_usd_cents, due_date)
     VALUES ('CHQ-TEST-1', 'incoming', 'طرف اختبار', 100, 100, '2026-12-25')`,
  );
  const assetId = await run(
    `INSERT INTO fixed_assets
       (name_ar, name_en, purchase_date, cost_usd_cents, useful_life_months, funding_account_id)
     VALUES ('أصل اختبار', 'Test asset', '2026-12-20', 1200, 12,
             (SELECT id FROM accounts WHERE system_key = 'cash'))`,
  );
  await run(
    `INSERT INTO fixed_asset_depreciations (asset_id, period, amount_usd_cents)
     VALUES (?, '2026-12', 100)`,
    assetId,
  );
}

describe('POST /api/system/reset', () => {
  it('clear deletes every business table and restores the default chart of accounts', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;

    await seedOwner(db);
    const beforeAccounts = await db
      .prepare(
        `SELECT code, name_ar, name_en, type, is_group, system_key, is_system, active,
                (SELECT p.code FROM accounts p WHERE p.id = accounts.parent_id) AS parent_code
           FROM accounts ORDER BY code`,
      )
      .all();
    await seedEveryBusinessTable(db);

    const response = await callReset(db, 'clear');
    expect(response.status).toBe(200);

    const businessTables = [
      'refund_items',
      'refunds',
      'sale_payments',
      'sale_items',
      'sales',
      'debt_payments',
      'held_carts',
      'fiscal_closings',
      'vouchers',
      'fixed_asset_depreciations',
      'fixed_assets',
      'cheques',
      'journal_lines',
      'journal_entries',
      'purchase_return_items',
      'purchase_returns',
      'purchase_edits',
      'supplier_payments',
      'purchase_items',
      'purchases',
      'purchase_order_items',
      'purchase_orders',
      'expenses',
      'cash_movements',
      'stocktake_items',
      'stocktake_sessions',
      'promotions',
      'inventory_movements',
      'product_images',
      'product_units',
      'products',
      'customers',
      'suppliers',
      'categories',
      'shift_currency_totals',
      'shifts',
      'audit_log',
    ];
    for (const table of businessTables) {
      const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
      expect(Number(row?.n ?? 0), `${table} must be empty after clear`).toBe(0);
    }

    const users = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>();
    expect(Number(users?.n ?? 0)).toBe(1);
    const setting = await db
      .prepare("SELECT value FROM settings WHERE key = 'shop_name_ar'")
      .first<{ value: string }>();
    expect(setting?.value).toBe('متجر الاختبار');
    const rates = await db.prepare('SELECT COUNT(*) AS n FROM exchange_rates').first<{ n: number }>();
    expect(Number(rates?.n ?? 0)).toBe(1);

    const afterAccounts = await db
      .prepare(
        `SELECT code, name_ar, name_en, type, is_group, system_key, is_system, active,
                (SELECT p.code FROM accounts p WHERE p.id = accounts.parent_id) AS parent_code
           FROM accounts ORDER BY code`,
      )
      .all();
    expect(afterAccounts.results).toEqual(beforeAccounts.results);
    expect(afterAccounts.results.length).toBeGreaterThanOrEqual(44);

    const fk = await db.prepare('PRAGMA foreign_key_check').all();
    expect(fk.results).toEqual([]);
  });

  it('demo clears all tables, restores accounts, and seeds demo catalog', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;
    await seedOwner(db);
    const beforeAccounts = await db
      .prepare('SELECT COUNT(*) AS n FROM accounts')
      .first<{ n: number }>();
    await seedEveryBusinessTable(db);

    const response = await callReset(db, 'demo');
    expect(response.status).toBe(200);
    const products = await db
      .prepare('SELECT COUNT(*) AS n FROM products')
      .first<{ n: number }>();
    expect(Number(products?.n ?? 0)).toBe(10);
    const audits = await db.prepare('SELECT COUNT(*) AS n FROM audit_log').first<{ n: number }>();
    expect(Number(audits?.n ?? 0)).toBe(0);
    const accounts = await db
      .prepare('SELECT COUNT(*) AS n FROM accounts')
      .first<{ n: number }>();
    expect(Number(accounts?.n ?? 0)).toBe(Number(beforeAccounts?.n ?? 0));
    const vouchers = await db.prepare('SELECT COUNT(*) AS n FROM vouchers').first<{ n: number }>();
    expect(Number(vouchers?.n ?? 0)).toBe(0);
  });
});

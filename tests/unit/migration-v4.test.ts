// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

const LEGACY_MIGRATIONS = [
  '0001_init.sql',
  '0002_adjustments_idempotency.sql',
  '0003_auth.sql',
  '0004_shop_address.sql',
  '0005_drop_product_price.sql',
  '0006_units_and_weight.sql',
  '0007_carton_unit.sql',
  '0008_ledger_purchasing_returns.sql',
  '0009_multi_unit_conversions.sql',
  '0010_expenses.sql',
  '0011_customers_loyalty_tax.sql',
  '0012_sale_payments_refunds.sql',
  '0013_catalog_orders_system.sql',
  '0014_users_permissions_audit.sql',
  '0015_cash_movements_stocktakes.sql',
  '0016_promotions_pricing_payments.sql',
  '0017_purchasing_returns_landed_cost_images.sql',
];

const V4_MIGRATIONS = ['0018_accounting.sql', '0019_cheques_fixed_assets.sql'];

const ALL_MIGRATIONS = [...LEGACY_MIGRATIONS, ...V4_MIGRATIONS];

const V4_TABLES = [
  'accounts',
  'journal_entries',
  'journal_lines',
  'cheques',
  'fixed_assets',
  'fixed_asset_depreciations',
];

const V4_INDEXES = [
  'idx_accounts_code_nocase',
  'idx_accounts_system_key',
  'idx_accounts_parent',
  'idx_accounts_type',
  'idx_journal_entries_date',
  'idx_journal_entries_source',
  'idx_journal_entries_active_source',
  'idx_journal_lines_entry',
  'idx_journal_lines_account',
  'idx_journal_lines_party',
  'idx_cheques_due',
  'idx_cheques_status',
  'idx_fixed_assets_status',
  'idx_fixed_asset_dep_asset',
];

interface SeedAccount {
  code: string;
  nameAr: string;
  nameEn: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  systemKey: string;
}

const SYSTEM_ACCOUNTS: SeedAccount[] = [
  { code: '1000', nameAr: 'النقدية بالدرج', nameEn: 'Cash on hand', type: 'asset', systemKey: 'cash' },
  { code: '1010', nameAr: 'شام كاش', nameEn: 'ShamCash wallet', type: 'asset', systemKey: 'shamcash' },
  { code: '1020', nameAr: 'البنك والبطاقات', nameEn: 'Bank & cards', type: 'asset', systemKey: 'bank' },
  { code: '1030', nameAr: 'المحافظ الإلكترونية', nameEn: 'E-wallets', type: 'asset', systemKey: 'wallet' },
  { code: '1040', nameAr: 'الخزنة', nameEn: 'Safe', type: 'asset', systemKey: 'safe' },
  { code: '1100', nameAr: 'الذمم المدينة (العملاء)', nameEn: 'Accounts receivable', type: 'asset', systemKey: 'ar' },
  { code: '1200', nameAr: 'المخزون', nameEn: 'Inventory', type: 'asset', systemKey: 'inventory' },
  { code: '1300', nameAr: 'الأصول الثابتة', nameEn: 'Fixed assets', type: 'asset', systemKey: 'fixed_assets' },
  { code: '1390', nameAr: 'مجمع إهلاك الأصول الثابتة', nameEn: 'Accumulated depreciation', type: 'asset', systemKey: 'accum_depreciation' },
  { code: '2100', nameAr: 'الذمم الدائنة (الموردون)', nameEn: 'Accounts payable', type: 'liability', systemKey: 'ap' },
  { code: '2200', nameAr: 'ضريبة المبيعات المستحقة', nameEn: 'Sales tax payable', type: 'liability', systemKey: 'tax_payable' },
  { code: '2300', nameAr: 'تكاليف ومستحقات أخرى', nameEn: 'Accrued liabilities', type: 'liability', systemKey: 'accrued_liabilities' },
  { code: '2400', nameAr: 'أرصدة العملاء', nameEn: 'Store credit', type: 'liability', systemKey: 'store_credit' },
  { code: '3100', nameAr: 'رأس المال', nameEn: 'Capital', type: 'equity', systemKey: 'capital' },
  { code: '3200', nameAr: 'الأرباح المحتجزة', nameEn: 'Retained earnings', type: 'equity', systemKey: 'retained_earnings' },
  { code: '3300', nameAr: 'جاري المالك', nameEn: 'Owner current account', type: 'equity', systemKey: 'owner_current' },
  { code: '3900', nameAr: 'الأرصدة الافتتاحية', nameEn: 'Opening balance equity', type: 'equity', systemKey: 'opening_equity' },
  { code: '4000', nameAr: 'إيرادات المبيعات', nameEn: 'Sales revenue', type: 'revenue', systemKey: 'sales_revenue' },
  { code: '4010', nameAr: 'مرتجعات المبيعات', nameEn: 'Sales returns', type: 'revenue', systemKey: 'sales_returns' },
  { code: '4020', nameAr: 'خصومات المبيعات', nameEn: 'Sales discounts', type: 'revenue', systemKey: 'sales_discounts' },
  { code: '4900', nameAr: 'إيرادات أخرى', nameEn: 'Other income', type: 'revenue', systemKey: 'other_income' },
  { code: '5000', nameAr: 'تكلفة المبيعات', nameEn: 'Cost of goods sold', type: 'expense', systemKey: 'cogs' },
  { code: '5100', nameAr: 'إيجار', nameEn: 'Rent expense', type: 'expense', systemKey: 'exp_rent' },
  { code: '5110', nameAr: 'رواتب وأجور', nameEn: 'Salaries & wages', type: 'expense', systemKey: 'exp_salaries' },
  { code: '5120', nameAr: 'كهرباء وماء', nameEn: 'Utilities', type: 'expense', systemKey: 'exp_utilities' },
  { code: '5130', nameAr: 'نقل وشحن', nameEn: 'Transport & delivery', type: 'expense', systemKey: 'exp_transport' },
  { code: '5140', nameAr: 'صيانة وإصلاحات', nameEn: 'Maintenance & repairs', type: 'expense', systemKey: 'exp_maintenance' },
  { code: '5150', nameAr: 'مستلزمات ونظافة', nameEn: 'Supplies & cleaning', type: 'expense', systemKey: 'exp_supplies' },
  { code: '5160', nameAr: 'تسويق وإعلان', nameEn: 'Marketing & advertising', type: 'expense', systemKey: 'exp_marketing' },
  { code: '5170', nameAr: 'مصروفات متنوعة', nameEn: 'Other expenses', type: 'expense', systemKey: 'exp_other' },
  { code: '5180', nameAr: 'فروقات وتسويات المخزون', nameEn: 'Inventory adjustments', type: 'expense', systemKey: 'inventory_adjustments' },
  { code: '5190', nameAr: 'إهلاك الأصول الثابتة', nameEn: 'Depreciation expense', type: 'expense', systemKey: 'depreciation_expense' },
  { code: '5200', nameAr: 'عجز وزيادة الصندوق', nameEn: 'Cash over & short', type: 'expense', systemKey: 'cash_over_short' },
];

const migration = (name: string) => readFileSync(join(process.cwd(), 'migrations', name), 'utf8');

type SqlValue = string | number | null;
type Row = Record<string, SqlValue | Uint8Array>;

interface TableSnapshot {
  columns: string[];
  rows: SqlValue[][];
}

const tempDirs: string[] = [];
const openHandles: Array<{ close(): void }> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const handle of openHandles.splice(0).reverse()) {
    try {
      handle.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function insert(db: DatabaseSyncType, table: string, row: Row): void {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`).run(
    ...columns.map((column) => row[column]),
  );
}

function columnNames(db: DatabaseSyncType, table: string): string[] {
  return (
    db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  ).map((column) => column.name);
}

function cell(value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  return value as string | number;
}

function snapshotTables(db: DatabaseSyncType): Record<string, TableSnapshot> {
  const tables = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  const snapshot: Record<string, TableSnapshot> = {};
  for (const table of tables) {
    const columns = columnNames(db, table);
    const select = columns.map((column) => `"${column}"`).join(', ');
    const rows = db.prepare(`SELECT ${select} FROM "${table}" ORDER BY rowid`).all() as Array<
      Record<string, unknown>
    >;
    snapshot[table] = {
      columns,
      rows: rows.map((row) => columns.map((column) => cell(row[column]))),
    };
  }
  return snapshot;
}

function seedLegacyRows(db: DatabaseSyncType): void {
  db.prepare("UPDATE settings SET value = ? WHERE key = 'shop_phone'").run('+963111222333');
  insert(db, 'settings', { key: 'legacy_custom_key', value: 'keep-me' });

  insert(db, 'users', {
    id: 1,
    username: 'Ahmad',
    password_hash: 'pbkdf2-sha256$100000$c2FsdA==$aGFzaA==',
    password_version: 1,
    created_at: '2026-12-01T07:00:00Z',
    updated_at: '2026-12-01T07:00:00Z',
  });

  insert(db, 'categories', {
    id: 1,
    name_en: 'Beverages',
    name_ar: 'مشروبات',
    active: 1,
    color: '#4F46E5',
    icon: 'cup',
    sort_order: 1,
  });
  insert(db, 'products', {
    id: 1,
    sku: 'SKU-TEA',
    name_en: 'Tea',
    name_ar: 'شاي',
    category_id: 1,
    cost_usd_cents: 250,
    on_hand: 24,
    active: 1,
    base_unit: 'piece',
    sale_price_usd_cents: 400,
  });
  insert(db, 'product_units', { product_id: 1, unit: 'pack', factor: 6 });

  insert(db, 'suppliers', {
    id: 1,
    name: 'Legacy Supplier',
    active: 1,
    phone: '+963999888777',
  });
  insert(db, 'exchange_rates', {
    id: 1,
    currency: 'TL',
    effective_date: '2026-12-01',
    units_per_usd: '38.50',
    actor: 'Ahmad',
  });

  insert(db, 'shifts', {
    id: 1,
    business_date: '2026-12-01',
    status: 'closed',
    opened_at: '2026-12-01T08:00:00Z',
    closed_at: '2026-12-01T18:00:00Z',
    opened_by: 'Ahmad',
    closed_by: 'Ahmad',
  });
  insert(db, 'shifts', {
    id: 2,
    business_date: '2026-12-02',
    status: 'open',
    opened_at: '2026-12-02T08:00:00Z',
    opened_by: 'Ahmad',
  });
  insert(db, 'shift_currency_totals', {
    shift_id: 1,
    currency: 'USD',
    opening_float_minor: 10000,
    expected_cash_minor: 15000,
    counted_cash_minor: 15000,
    variance_cash_minor: 0,
  });
  insert(db, 'shift_currency_totals', { shift_id: 1, currency: 'TL', opening_float_minor: 0 });
  insert(db, 'shift_currency_totals', { shift_id: 1, currency: 'SYP', opening_float_minor: 0 });
  for (const currency of ['USD', 'TL', 'SYP']) {
    insert(db, 'shift_currency_totals', {
      shift_id: 2,
      currency,
      opening_float_minor: currency === 'USD' ? 5000 : currency === 'TL' ? 1000 : 0,
    });
  }

  insert(db, 'customers', {
    id: 1,
    name: 'Ali Customer',
    loyalty_points: 15,
    credit_balance_usd_cents: 200,
    total_spent_usd_cents: 1500,
    visits: 2,
  });
  insert(db, 'debt_payments', {
    id: 1,
    customer_id: 1,
    amount_usd_cents: 100,
    method: 'cash',
    actor: 'Ahmad',
    client_request_id: 'debt-legacy-1',
    created_at: '2026-12-01T10:30:00Z',
  });

  insert(db, 'purchases', {
    id: 1,
    supplier_id: 1,
    invoice_ref: 'INV-1',
    received_at: '2026-12-01T09:00:00Z',
    total_cost_usd_cents: 1000,
    note: 'first stock',
    actor: 'Ahmad',
    client_request_id: 'purchase-legacy-1',
    created_at: '2026-12-01T09:00:00Z',
  });
  insert(db, 'purchase_items', {
    id: 1,
    purchase_id: 1,
    product_id: 1,
    qty: 4,
    unit_cost_usd_cents: 250,
    line_total_usd_cents: 1000,
    unit: 'piece',
    unit_factor: 1,
    base_qty: 4,
  });
  insert(db, 'supplier_payments', {
    id: 1,
    supplier_id: 1,
    purchase_id: 1,
    amount_usd_cents: 1000,
    method: 'cash',
    reference: 'RCP-1',
    note: 'paid in full',
    paid_at: '2026-12-01T09:30:00Z',
    actor: 'Ahmad',
    client_request_id: 'sp-legacy-1',
  });
  insert(db, 'purchase_returns', {
    id: 1,
    return_no: 'PR-20261201-1',
    purchase_id: 1,
    supplier_id: 1,
    business_date: '2026-12-01',
    total_usd_cents: 200,
    actor: 'Ahmad',
    client_request_id: 'return-legacy-1',
  });
  insert(db, 'purchase_return_items', {
    id: 1,
    return_id: 1,
    purchase_item_id: 1,
    product_id: 1,
    sku: 'SKU-TEA',
    qty: 2,
    base_qty: 2,
    unit_cost_usd_cents: 100,
    line_total_usd_cents: 200,
  });

  insert(db, 'sales', {
    id: 1,
    receipt_no: 'BH-20261201-1',
    shift_id: 1,
    business_date: '2026-12-01',
    status: 'completed',
    subtotal_usd_cents: 500,
    discount_usd_cents: 0,
    net_usd_cents: 500,
    payment_method: 'cash',
    payment_currency: 'USD',
    rate_id: null,
    rate_units_per_usd: null,
    converted_subtotal_minor: 500,
    discount_payment_minor: 0,
    discount_currency: 'USD',
    total_due_minor: 500,
    tendered_minor: 1000,
    change_minor: 500,
    receipt_snapshot: '{"kind":"sale"}',
    client_request_id: 'sale-legacy-1',
    actor: 'Ahmad',
    created_at: '2026-12-01T10:00:00Z',
    customer_id: 1,
    customer_name: 'Ali Customer',
  });
  insert(db, 'sale_items', {
    id: 1,
    sale_id: 1,
    product_id: 1,
    sku: 'SKU-TEA',
    name_en: 'Tea',
    name_ar: 'شاي',
    unit: 'piece',
    unit_factor: 1,
    qty: 2,
    base_qty: 2,
    unit_price_usd_cents: 250,
    unit_price_minor: 250,
    line_total_minor: 500,
    net_line_total_minor: 500,
    unit_cost_usd_cents: 250,
    gross_line_total_usd_cents: 500,
    allocated_discount_usd_cents: 0,
    net_line_total_usd_cents: 500,
    profit_usd_cents: 0,
    net_ex_tax_usd_cents: 500,
  });
  insert(db, 'sale_payments', {
    id: 1,
    sale_id: 1,
    method: 'cash',
    amount_payment_minor: 500,
    tendered_payment_minor: 1000,
    change_payment_minor: 500,
    usd_cents: 500,
    points: 0,
  });

  insert(db, 'refunds', {
    id: 1,
    sale_id: 1,
    shift_id: 1,
    business_date: '2026-12-01',
    subtotal_usd_cents: 250,
    discount_usd_cents: 0,
    net_usd_cents: 250,
    payment_method: 'cash',
    payment_currency: 'USD',
    rate_id: null,
    rate_units_per_usd: null,
    converted_subtotal_minor: 250,
    discount_payment_minor: 0,
    total_due_minor: 250,
    receipt_snapshot: '{"kind":"refund"}',
    client_request_id: 'refund-legacy-1',
    actor: 'Ahmad',
    created_at: '2026-12-01T12:00:00Z',
    refund_method: 'cash',
    reason_text: 'defective item',
  });
  insert(db, 'refund_items', {
    id: 1,
    refund_id: 1,
    sale_item_id: 1,
    product_id: 1,
    sku: 'SKU-TEA',
    name_en: 'Tea',
    name_ar: 'شاي',
    qty: 1,
    unit_price_usd_cents: 250,
    unit_cost_usd_cents: 250,
    refund_usd_cents: 250,
    refund_payment_minor: 250,
    cost_usd_cents: 250,
    restock: 0,
  });

  insert(db, 'inventory_movements', {
    id: 1,
    product_id: 1,
    qty_delta: 4,
    type: 'purchase',
    reference_type: 'purchase',
    reference_id: 1,
    actor: 'Ahmad',
    created_at: '2026-12-01T09:00:00Z',
  });
  insert(db, 'inventory_movements', {
    id: 2,
    product_id: 1,
    qty_delta: 1,
    type: 'adjustment',
    reason: 'count_correction',
    note: 'opening count',
    actor: 'Ahmad',
    created_at: '2026-12-01T08:30:00Z',
    client_request_id: 'adj-legacy-1',
  });
  insert(db, 'expenses', {
    id: 1,
    shift_id: 1,
    business_date: '2026-12-01',
    category: 'rent',
    note: 'shop rent',
    amount_minor: 5000,
    currency: 'USD',
    rate_id: null,
    rate_units_per_usd: null,
    amount_usd_cents: 5000,
    payment_method: 'cash',
    actor: 'Ahmad',
    client_request_id: 'expense-legacy-1',
    created_at: '2026-12-01T13:00:00Z',
  });
  insert(db, 'cash_movements', {
    id: 1,
    shift_id: 1,
    business_date: '2026-12-01',
    kind: 'pay_in',
    currency: 'USD',
    amount_minor: 500,
    reason: 'float top-up',
    actor: 'Ahmad',
    client_request_id: 'cm-legacy-1',
  });
  insert(db, 'stocktake_sessions', {
    id: 1,
    name: 'Legacy count',
    status: 'completed',
    blind_count: 1,
    created_by: 'Ahmad',
    completed_by: 'Ahmad',
    client_request_id: 'st-legacy-1',
    completed_at: '2026-12-01T17:00:00Z',
  });
  insert(db, 'stocktake_items', {
    id: 1,
    session_id: 1,
    product_id: 1,
    counted_qty: 24,
    expected_qty: 24,
  });
  insert(db, 'promotions', {
    id: 1,
    name: '10% off',
    type: 'percent_off',
    percent_bp: 1000,
    active: 1,
  });
  insert(db, 'audit_log', {
    id: 1,
    user_id: 1,
    username: 'Ahmad',
    role: 'owner',
    action: 'sale.create',
    entity_type: 'sale',
    entity_id: '1',
    summary: 'legacy sale',
  });
}

function buildLegacy17Db(): DatabaseSyncType {
  const dir = tempDir('barhomnz-migration-v4-');
  const db = new DatabaseSync(join(dir, 'legacy.db'));
  openHandles.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of LEGACY_MIGRATIONS) db.exec(migration(file));
  seedLegacyRows(db);
  return db;
}

function buildFreshDb(): DatabaseSyncType {
  const dir = tempDir('barhomnz-migration-v4-fresh-');
  const db = new DatabaseSync(join(dir, 'fresh.db'));
  openHandles.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of ALL_MIGRATIONS) db.exec(migration(file));
  return db;
}

function tableSet(db: DatabaseSyncType): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
}

function indexSet(db: DatabaseSyncType): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
}

function assertHealthy(db: DatabaseSyncType): void {
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const integrity = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
  expect(Object.values(integrity)[0]).toBe('ok');
}

function systemAccountId(db: DatabaseSyncType, key: string): number {
  const row = db.prepare('SELECT id FROM accounts WHERE system_key = ?').get(key) as { id: number };
  return row.id;
}

describe('migrations 0018..0019 on a legacy 0017 database', () => {
  it('preserves every pre-existing row value (purely additive)', () => {
    const db = buildLegacy17Db();
    const before = snapshotTables(db);
    for (const file of V4_MIGRATIONS) db.exec(migration(file));

    const after = snapshotTables(db);
    for (const [table, snapshot] of Object.entries(before)) {
      expect(after[table], `table ${table} still exists`).toBeDefined();
      expect(after[table].columns, `columns of ${table}`).toEqual(snapshot.columns);
      expect(after[table].rows, `rows of ${table}`).toEqual(snapshot.rows);
    }
    for (const table of V4_TABLES) {
      expect(before[table], `${table} did not exist before`).toBeUndefined();
      expect(after[table], `${table} created`).toBeDefined();
    }
    db.close();
  });

  it('creates all v4 tables/indexes and seeds the 33 system accounts exactly', () => {
    const db = buildLegacy17Db();
    for (const file of V4_MIGRATIONS) db.exec(migration(file));

    const tables = tableSet(db);
    for (const table of V4_TABLES) expect(tables.has(table), `table ${table}`).toBe(true);

    const indexes = indexSet(db);
    for (const index of V4_INDEXES) expect(indexes.has(index), `index ${index}`).toBe(true);

    const rows = db
      .prepare(
        `SELECT code, name_ar, name_en, type, system_key, is_system, active
           FROM accounts ORDER BY code ASC`,
      )
      .all() as Array<{
      code: string;
      name_ar: string;
      name_en: string;
      type: string;
      system_key: string | null;
      is_system: number;
      active: number;
    }>;
    expect(rows).toHaveLength(SYSTEM_ACCOUNTS.length);
    expect(rows).toHaveLength(33);
    const expectedSorted = [...SYSTEM_ACCOUNTS].sort((a, b) => a.code.localeCompare(b.code));
    expect(
      rows.map((row) => ({
        code: row.code,
        nameAr: row.name_ar,
        nameEn: row.name_en,
        type: row.type,
        systemKey: row.system_key,
      })),
    ).toEqual(
      expectedSorted.map((account) => ({
        code: account.code,
        nameAr: account.nameAr,
        nameEn: account.nameEn,
        type: account.type,
        systemKey: account.systemKey,
      })),
    );
    for (const row of rows) {
      expect(row.is_system).toBe(1);
      expect(row.active).toBe(1);
    }

    // New v4 tables start empty.
    for (const table of ['journal_entries', 'journal_lines', 'cheques', 'fixed_assets', 'fixed_asset_depreciations']) {
      const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      expect(count.n, table).toBe(0);
    }

    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  it('migration SQL is additive only (no DROP/DELETE/RENAME/ALTER statements)', () => {
    for (const file of V4_MIGRATIONS) {
      const sql = migration(file);
      expect(sql, file).toContain('BEGIN IMMEDIATE;');
      expect(sql, file).toContain('COMMIT;');
      expect(sql, file).toContain('PRAGMA foreign_keys = OFF;');
      expect(sql, file).toContain('PRAGMA foreign_keys = ON;');
      const code = sql
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .replace(/'(?:[^']|'')*'/g, "''");
      expect(code, file).not.toMatch(/\bDROP\b/i);
      expect(code, file).not.toMatch(/\bDELETE\s+FROM\b/i);
      expect(code, file).not.toMatch(/\bRENAME\b/i);
      expect(code, file).not.toMatch(/\bALTER\s+TABLE\b/i);
    }
  });
});

describe('migrations 0018..0019 on a fresh database', () => {
  it('apply cleanly, seed accounts and stay healthy', () => {
    const db = buildFreshDb();
    const tables = tableSet(db);
    for (const table of V4_TABLES) expect(tables.has(table), `table ${table}`).toBe(true);
    const indexes = indexSet(db);
    for (const index of V4_INDEXES) expect(indexes.has(index), `index ${index}`).toBe(true);
    const count = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE is_system = 1').get() as {
      n: number;
    };
    expect(count.n).toBe(33);
    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  it('enforces the documented constraints and partial unique source index', () => {
    const db = buildFreshDb();
    const cashId = systemAccountId(db, 'cash');
    const salesId = systemAccountId(db, 'sales_revenue');

    // accounts constraints + case-insensitive code + unique system_key.
    expect(() =>
      insert(db, 'accounts', { code: '9000', name_ar: 'x', name_en: 'x', type: 'bogus' }),
    ).toThrow();
    expect(() =>
      insert(db, 'accounts', { code: '   ', name_ar: 'x', name_en: 'x', type: 'asset' }),
    ).toThrow();
    expect(() =>
      insert(db, 'accounts', { code: '9000', name_ar: 'x', name_en: 'x', type: 'asset', is_system: 2 }),
    ).toThrow();
    expect(() =>
      insert(db, 'accounts', { code: '1000', name_ar: 'x', name_en: 'x', type: 'asset' }),
    ).toThrow();
    expect(() =>
      insert(db, 'accounts', { code: '9001', name_ar: 'x', name_en: 'x', type: 'asset', system_key: 'cash' }),
    ).toThrow();
    insert(db, 'accounts', {
      code: '9000',
      name_ar: 'حساب تجريبي',
      name_en: 'Test account',
      type: 'asset',
      parent_id: cashId,
    });
    const customId = Number(
      (db.prepare("SELECT id FROM accounts WHERE code = '9000'").get() as { id: number }).id,
    );
    expect(customId).toBeGreaterThan(0);
    expect(() =>
      insert(db, 'accounts', { code: '9000', name_ar: 'dup', name_en: 'dup', type: 'asset' }),
    ).toThrow();

    // journal entries + lines constraints (single-sided lines, FKs, cascade).
    const entryInsert = (entryNo: string, extra: Row = {}) =>
      insert(db, 'journal_entries', {
        entry_no: entryNo,
        entry_date: '2026-12-01',
        description: 'test entry',
        ...extra,
      });
    expect(() =>
      insert(db, 'journal_entries', { entry_no: 'BAD', entry_date: '2026-12-1', description: 'x' }),
    ).toThrow();
    entryInsert('T-1', { source_type: 'sale', source_id: 1 });
    const entryId = Number(
      (db.prepare("SELECT id FROM journal_entries WHERE entry_no = 'T-1'").get() as { id: number }).id,
    );
    expect(() => entryInsert('T-2', { source_type: 'sale', source_id: 1 })).toThrow();
    entryInsert('T-2', {
      source_type: 'sale',
      source_id: 1,
      reverses_entry_id: entryId,
    });
    const reversalId = Number(
      (db.prepare("SELECT id FROM journal_entries WHERE entry_no = 'T-2'").get() as { id: number }).id,
    );
    // A reversal row is excluded from the partial unique index.
    expect(reversalId).toBeGreaterThan(entryId);
    const updateVoid = db.prepare(
      'UPDATE journal_entries SET voided_by_entry_id = ? WHERE id = ?',
    );
    updateVoid.run(reversalId, entryId);
    entryInsert('T-3', { source_type: 'sale', source_id: 1 });
    const activeId = Number(
      (db.prepare("SELECT id FROM journal_entries WHERE entry_no = 'T-3'").get() as { id: number }).id,
    );

    expect(() =>
      insert(db, 'journal_lines', { entry_id: activeId, account_id: cashId, debit_usd_cents: 0, credit_usd_cents: 0 }),
    ).toThrow();
    expect(() =>
      insert(db, 'journal_lines', {
        entry_id: activeId,
        account_id: cashId,
        debit_usd_cents: 10,
        credit_usd_cents: 10,
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'journal_lines', { entry_id: activeId, account_id: cashId, debit_usd_cents: -1 }),
    ).toThrow();
    expect(() =>
      insert(db, 'journal_lines', { entry_id: activeId, account_id: 999999, debit_usd_cents: 10 }),
    ).toThrow();
    expect(() =>
      insert(db, 'journal_lines', {
        entry_id: activeId,
        account_id: cashId,
        debit_usd_cents: 10,
        party_type: 'bogus',
      }),
    ).toThrow();
    insert(db, 'journal_lines', { entry_id: activeId, account_id: cashId, debit_usd_cents: 100 });
    insert(db, 'journal_lines', {
      entry_id: activeId,
      account_id: salesId,
      credit_usd_cents: 100,
      party_type: 'customer',
      party_name: 'Ali',
      currency: 'USD',
      amount_minor: 100,
    });
    db.prepare('DELETE FROM journal_entries WHERE id = ?').run(activeId);
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM journal_lines WHERE entry_id = ?').get(activeId) as {
        n: number;
      }).n,
    ).toBe(0);

    // cheques constraints.
    expect(() =>
      insert(db, 'cheques', {
        cheque_no: 'C-1',
        direction: 'incoming',
        party_name: 'Ali',
        amount_minor: 0,
        amount_usd_cents: 100,
        due_date: '2026-12-10',
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'cheques', {
        cheque_no: 'C-1',
        direction: 'sideways',
        party_name: 'Ali',
        amount_minor: 100,
        amount_usd_cents: 100,
        due_date: '2026-12-10',
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'cheques', {
        cheque_no: 'C-1',
        direction: 'incoming',
        party_name: 'Ali',
        amount_minor: 100,
        amount_usd_cents: 100,
        due_date: '2026-12-1',
      }),
    ).toThrow();
    insert(db, 'cheques', {
      cheque_no: 'C-1',
      direction: 'incoming',
      party_type: 'customer',
      party_name: 'Ali',
      amount_minor: 100,
      amount_usd_cents: 100,
      due_date: '2026-12-10',
    });
    expect(
      db.prepare("SELECT status FROM cheques WHERE cheque_no = 'C-1'").get(),
    ).toEqual({ status: 'pending' });

    // fixed assets + depreciation constraints.
    expect(() =>
      insert(db, 'fixed_assets', {
        name_ar: 'أصل',
        name_en: 'Asset',
        purchase_date: '2026-12-01',
        cost_usd_cents: 0,
        useful_life_months: 12,
        funding_account_id: cashId,
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'fixed_assets', {
        name_ar: 'أصل',
        name_en: 'Asset',
        purchase_date: '2026-12-01',
        cost_usd_cents: 1000,
        salvage_usd_cents: 2000,
        useful_life_months: 12,
        funding_account_id: cashId,
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'fixed_assets', {
        name_ar: 'أصل',
        name_en: 'Asset',
        purchase_date: '2026-12-01',
        cost_usd_cents: 1000,
        useful_life_months: 1201,
        funding_account_id: cashId,
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'fixed_assets', {
        name_ar: 'أصل',
        name_en: 'Asset',
        purchase_date: '2026-12-01',
        cost_usd_cents: 1000,
        useful_life_months: 12,
        funding_account_id: 999999,
      }),
    ).toThrow();
    insert(db, 'fixed_assets', {
      id: 1,
      name_ar: 'أصل',
      name_en: 'Asset',
      purchase_date: '2026-12-01',
      cost_usd_cents: 1200,
      salvage_usd_cents: 0,
      useful_life_months: 12,
      funding_account_id: cashId,
    });
    insert(db, 'fixed_asset_depreciations', {
      id: 1,
      asset_id: 1,
      period: '2026-12',
      amount_usd_cents: 100,
    });
    expect(() =>
      insert(db, 'fixed_asset_depreciations', {
        asset_id: 1,
        period: '2026-12',
        amount_usd_cents: 100,
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'fixed_asset_depreciations', {
        asset_id: 1,
        period: '2027-01',
        amount_usd_cents: 0,
      }),
    ).toThrow();
    insert(db, 'fixed_asset_depreciations', {
      asset_id: 1,
      period: '2027-01',
      amount_usd_cents: 100,
      journal_entry_id: entryId,
    });

    assertHealthy(db);
    db.close();
  });
});

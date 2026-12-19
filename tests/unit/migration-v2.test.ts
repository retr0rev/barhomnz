// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore -- server/main.mjs has no declaration file (imported for tests only)
import { applyMigrations } from '../../server/main.mjs';
// @ts-ignore -- server/sqlite.d.ts is not resolved for the .mjs specifier under bundler resolution
import { openDatabase } from '../../server/sqlite.mjs';

// Vitest's bundler cannot resolve `node:sqlite` as a static import; the
// built-in module is still reachable through Node itself.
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
];

const V2_MIGRATIONS = [
  '0011_customers_loyalty_tax.sql',
  '0012_sale_payments_refunds.sql',
  '0013_catalog_orders_system.sql',
];

const migration = (name: string) =>
  readFileSync(join(process.cwd(), 'migrations', name), 'utf8');

// applyMigrations applies every `.sql` file in migrations/, including any
// later additive versions (0014+). Count them dynamically so this test keeps
// proving "all migrations applied".
const ALL_MIGRATION_COUNT = readdirSync(join(process.cwd(), 'migrations')).filter((name) =>
  name.endsWith('.sql'),
).length;

type SqlValue = string | number | null;
type Row = Record<string, SqlValue>;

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
      // Already closed by the test.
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

function assertLegacyRowsUnchanged(
  db: DatabaseSyncType,
  before: Record<string, TableSnapshot>,
): void {
  for (const [table, snapshot] of Object.entries(before)) {
    const select = snapshot.columns.map((column) => `"${column}"`).join(', ');
    if (table === 'settings') {
      // 0013 adds new settings keys; every pre-existing key/value stays put.
      const keyIndex = snapshot.columns.indexOf('key');
      const keys = snapshot.rows.map((row) => row[keyIndex] as string);
      const placeholders = keys.map(() => '?').join(', ');
      const rows = db
        .prepare(`SELECT ${select} FROM "settings" WHERE key IN (${placeholders}) ORDER BY rowid`)
        .all(...keys) as Array<Record<string, unknown>>;
      expect(
        rows.map((row) => snapshot.columns.map((column) => cell(row[column]))),
        `legacy rows in ${table}`,
      ).toEqual(snapshot.rows);
      continue;
    }
    const rows = db.prepare(`SELECT ${select} FROM "${table}" ORDER BY rowid`).all() as Array<
      Record<string, unknown>
    >;
    expect(
      rows.map((row) => snapshot.columns.map((column) => cell(row[column]))),
      `legacy rows in ${table}`,
    ).toEqual(snapshot.rows);
  }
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
  insert(db, 'sessions', {
    id: 'sess-1',
    user_id: 1,
    token_hash: 'token-hash-1',
    password_version: 1,
    created_at: '2026-12-01T07:00:00Z',
    expires_at: '2027-01-01T00:00:00Z',
    last_seen_at: '2026-12-01T07:30:00Z',
  });

  insert(db, 'categories', {
    id: 1,
    name_en: 'Beverages',
    name_ar: 'مشروبات',
    active: 1,
    created_at: '2026-11-01T08:00:00Z',
    updated_at: '2026-11-01T08:00:00Z',
  });
  insert(db, 'categories', {
    id: 2,
    name_en: null,
    name_ar: 'متنوعة',
    active: 0,
    created_at: '2026-11-02T08:00:00Z',
    updated_at: '2026-11-02T08:00:00Z',
  });

  insert(db, 'products', {
    id: 1,
    sku: 'SKU-TEA',
    name_en: 'Tea',
    name_ar: 'شاي',
    category_id: 1,
    cost_usd_cents: 250,
    on_hand: 24,
    bin_label: 'A-1',
    reorder_point: 5,
    unit: 'piece',
    weight_grams: null,
    active: 1,
    created_at: '2026-11-01T08:00:00Z',
    updated_at: '2026-11-01T08:00:00Z',
    base_unit: 'piece',
  });
  insert(db, 'products', {
    id: 2,
    sku: 'SKU-RICE',
    name_en: null,
    name_ar: 'أرز',
    category_id: 1,
    cost_usd_cents: 400,
    on_hand: 10,
    bin_label: null,
    reorder_point: 0,
    unit: 'kg',
    weight_grams: 1250,
    active: 1,
    created_at: '2026-11-02T08:00:00Z',
    updated_at: '2026-11-02T08:00:00Z',
    base_unit: 'kg',
  });
  insert(db, 'product_units', { product_id: 1, unit: 'dozen', factor: 12 });
  insert(db, 'product_units', { product_id: 1, unit: 'set', factor: 1 });
  insert(db, 'product_units', { product_id: 1, unit: 'pack', factor: 1 });
  insert(db, 'product_units', { product_id: 1, unit: 'carton', factor: 1 });

  insert(db, 'suppliers', {
    id: 1,
    name: 'Legacy Supplier',
    phone: '+963999888777',
    notes: 'main supplier',
    active: 1,
    created_at: '2026-11-01T08:00:00Z',
    updated_at: '2026-11-01T08:00:00Z',
  });

  insert(db, 'exchange_rates', {
    id: 1,
    currency: 'TL',
    effective_date: '2026-12-01',
    units_per_usd: '38.50',
    actor: 'Ahmad',
    created_at: '2026-12-01T07:00:00Z',
  });
  insert(db, 'exchange_rates', {
    id: 2,
    currency: 'SYP',
    effective_date: '2026-12-01',
    units_per_usd: '14500',
    actor: 'Ahmad',
    created_at: '2026-12-01T07:00:00Z',
  });

  insert(db, 'shifts', {
    id: 1,
    business_date: '2026-12-01',
    status: 'closed',
    opened_at: '2026-12-01T08:00:00Z',
    closed_at: '2026-12-01T18:00:00Z',
    opened_by: 'Ahmad',
    closed_by: 'Ahmad',
    notes: 'day shift',
  });
  insert(db, 'shifts', {
    id: 2,
    business_date: '2026-12-02',
    status: 'open',
    opened_at: '2026-12-02T08:00:00Z',
    closed_at: null,
    opened_by: 'Ahmad',
    closed_by: null,
    notes: null,
  });
  insert(db, 'shift_currency_totals', {
    shift_id: 1,
    currency: 'USD',
    opening_float_minor: 10000,
    expected_cash_minor: 15000,
    counted_cash_minor: 15000,
    variance_cash_minor: 0,
    expected_shamcash_minor: 0,
    counted_shamcash_minor: 0,
    variance_shamcash_minor: 0,
  });
  insert(db, 'shift_currency_totals', {
    shift_id: 1,
    currency: 'TL',
    opening_float_minor: 0,
    expected_cash_minor: 0,
    counted_cash_minor: 0,
    variance_cash_minor: 0,
    expected_shamcash_minor: 1000,
    counted_shamcash_minor: 1000,
    variance_shamcash_minor: 0,
  });
  insert(db, 'shift_currency_totals', {
    shift_id: 1,
    currency: 'SYP',
    opening_float_minor: 0,
    expected_cash_minor: 0,
    counted_cash_minor: 0,
    variance_cash_minor: 0,
    expected_shamcash_minor: 0,
    counted_shamcash_minor: 0,
    variance_shamcash_minor: 0,
  });
  for (const currency of ['USD', 'TL', 'SYP']) {
    insert(db, 'shift_currency_totals', {
      shift_id: 2,
      currency,
      opening_float_minor: currency === 'USD' ? 5000 : currency === 'TL' ? 1000 : 0,
      expected_cash_minor: null,
      counted_cash_minor: null,
      variance_cash_minor: null,
      expected_shamcash_minor: null,
      counted_shamcash_minor: null,
      variance_shamcash_minor: null,
    });
  }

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
    updated_at: null,
    updated_by: null,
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
    voided_at: null,
    voided_by: null,
    created_at: '2026-12-01T09:30:00Z',
  });
  insert(db, 'purchase_edits', {
    id: 1,
    purchase_id: 1,
    supplier_id: 1,
    kind: 'edit',
    before_json: '{"total":900}',
    after_json: '{"total":1000}',
    actor: 'Ahmad',
    client_request_id: 'pe-legacy-1',
    created_at: '2026-12-01T09:10:00Z',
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
    shamcash_receipt_no: null,
    duplicate_acknowledged: 0,
    receipt_snapshot: '{"kind":"sale"}',
    client_request_id: 'sale-legacy-1',
    actor: 'Ahmad',
    created_at: '2026-12-01T10:00:00Z',
  });
  insert(db, 'sales', {
    id: 2,
    receipt_no: 'BH-20261201-2',
    shift_id: 1,
    business_date: '2026-12-01',
    status: 'completed',
    subtotal_usd_cents: 1000,
    discount_usd_cents: 0,
    net_usd_cents: 1000,
    payment_method: 'shamcash',
    payment_currency: 'TL',
    rate_id: 1,
    rate_units_per_usd: '38.50',
    converted_subtotal_minor: 38500,
    discount_payment_minor: 0,
    discount_currency: 'TL',
    total_due_minor: 38500,
    tendered_minor: null,
    change_minor: null,
    shamcash_receipt_no: 'SC-0001',
    duplicate_acknowledged: 1,
    receipt_snapshot: '{"kind":"sale","currency":"TL"}',
    client_request_id: 'sale-legacy-2',
    actor: 'Ahmad',
    created_at: '2026-12-01T11:00:00Z',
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
  });
  insert(db, 'sale_items', {
    id: 2,
    sale_id: 2,
    product_id: 2,
    sku: 'SKU-RICE',
    name_en: null,
    name_ar: 'أرز',
    unit: 'kg',
    unit_factor: 1,
    qty: 2,
    base_qty: 2,
    unit_price_usd_cents: 500,
    unit_price_minor: 19250,
    line_total_minor: 38500,
    net_line_total_minor: 38500,
    unit_cost_usd_cents: 400,
    gross_line_total_usd_cents: 1000,
    allocated_discount_usd_cents: 0,
    net_line_total_usd_cents: 1000,
    profit_usd_cents: 200,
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
    external_ref: null,
    shamcash_sent_confirmed: 0,
    reason: 'defective',
    note: 'legacy note',
    receipt_snapshot: '{"kind":"refund"}',
    client_request_id: 'refund-legacy-1',
    actor: 'Ahmad',
    created_at: '2026-12-01T12:00:00Z',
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
    reason: 'defective',
  });

  insert(db, 'inventory_movements', {
    id: 1,
    product_id: 1,
    qty_delta: 4,
    type: 'purchase',
    reason: null,
    note: 'first stock',
    reference_type: 'purchase',
    reference_id: 1,
    actor: 'Ahmad',
    created_at: '2026-12-01T09:00:00Z',
    client_request_id: null,
  });
  insert(db, 'inventory_movements', {
    id: 2,
    product_id: 1,
    qty_delta: -2,
    type: 'sale',
    reason: null,
    note: null,
    reference_type: 'sale',
    reference_id: 1,
    actor: 'Ahmad',
    created_at: '2026-12-01T10:00:00Z',
    client_request_id: null,
  });
  insert(db, 'inventory_movements', {
    id: 3,
    product_id: 1,
    qty_delta: 1,
    type: 'adjustment',
    reason: 'count_correction',
    note: 'opening count',
    reference_type: null,
    reference_id: null,
    actor: 'Ahmad',
    created_at: '2026-12-01T08:30:00Z',
    client_request_id: 'adj-legacy-1',
  });
  insert(db, 'inventory_movements', {
    id: 4,
    product_id: 2,
    qty_delta: 10,
    type: 'adjustment',
    reason: 'count_correction',
    note: 'opening',
    reference_type: null,
    reference_id: null,
    actor: 'Ahmad',
    created_at: '2026-12-01T08:30:00Z',
    client_request_id: 'adj-legacy-2',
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
    voided_at: null,
    voided_by: null,
    void_reason: null,
    void_client_request_id: null,
    created_at: '2026-12-01T13:00:00Z',
  });
  insert(db, 'expenses', {
    id: 2,
    shift_id: 1,
    business_date: '2026-12-01',
    category: 'other',
    note: 'mistake',
    amount_minor: 3850,
    currency: 'TL',
    rate_id: 1,
    rate_units_per_usd: '38.50',
    amount_usd_cents: 100,
    payment_method: 'shamcash',
    actor: 'Ahmad',
    client_request_id: 'expense-legacy-2',
    voided_at: '2026-12-01T14:00:00Z',
    voided_by: 'Ahmad',
    void_reason: 'typo',
    void_client_request_id: 'expense-void-legacy-2',
    created_at: '2026-12-01T13:30:00Z',
  });
}

function buildLegacyDb(): DatabaseSyncType {
  const dir = tempDir('barhomnz-migration-v2-');
  const db = new DatabaseSync(join(dir, 'legacy.db'));
  openHandles.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of LEGACY_MIGRATIONS) db.exec(migration(file));
  seedLegacyRows(db);
  return db;
}

function buildFreshDb(): DatabaseSyncType {
  const dir = tempDir('barhomnz-migration-v2-fresh-');
  const db = new DatabaseSync(join(dir, 'fresh.db'));
  openHandles.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of [...LEGACY_MIGRATIONS, ...V2_MIGRATIONS]) db.exec(migration(file));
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

function readSettings(db: DatabaseSyncType): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

function assertHealthy(db: DatabaseSyncType): void {
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const integrity = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
  expect(Object.values(integrity)[0]).toBe('ok');
}

describe('migrations 0011..0013 on a legacy 0010 database', () => {
  it('preserves every pre-existing row value', () => {
    const db = buildLegacyDb();
    const before = snapshotTables(db);
    for (const file of V2_MIGRATIONS) db.exec(migration(file));
    assertLegacyRowsUnchanged(db, before);
    db.close();
  });

  it('applies new defaults and backfills net_ex_tax_usd_cents', () => {
    const db = buildLegacyDb();
    for (const file of V2_MIGRATIONS) db.exec(migration(file));

    expect(
      db.prepare(
        `SELECT customer_id, customer_name, note, tax_usd_cents, tax_payment_minor,
                tax_inclusive, points_earned, points_redeemed, points_paid_usd_cents
           FROM sales WHERE id = 1`,
      ).get(),
    ).toEqual({
      customer_id: null,
      customer_name: null,
      note: null,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      tax_inclusive: 0,
      points_earned: 0,
      points_redeemed: 0,
      points_paid_usd_cents: 0,
    });

    expect(
      db.prepare(
        `SELECT tax_rate_bp, tax_usd_cents, tax_payment_minor, net_ex_tax_usd_cents
           FROM sale_items WHERE id = 1`,
      ).get(),
    ).toEqual({
      tax_rate_bp: 0,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      net_ex_tax_usd_cents: 500,
    });
    expect(
      db.prepare(
        `SELECT tax_rate_bp, tax_usd_cents, tax_payment_minor, net_ex_tax_usd_cents
           FROM sale_items WHERE id = 2`,
      ).get(),
    ).toEqual({
      tax_rate_bp: 0,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      net_ex_tax_usd_cents: 1000,
    });

    expect(
      db.prepare(
        `SELECT refund_method, reason_text, tax_usd_cents, tax_payment_minor,
                points_reversed, credit_usd_cents
           FROM refunds WHERE id = 1`,
      ).get(),
    ).toEqual({
      refund_method: null,
      reason_text: null,
      tax_usd_cents: 0,
      tax_payment_minor: 0,
      points_reversed: 0,
      credit_usd_cents: 0,
    });
    expect(
      db.prepare(
        'SELECT tax_usd_cents, tax_payment_minor FROM refund_items WHERE id = 1',
      ).get(),
    ).toEqual({ tax_usd_cents: 0, tax_payment_minor: 0 });

    for (const productId of [1, 2]) {
      expect(
        db
          .prepare(
            `SELECT barcode, sale_price_usd_cents, description, tax_rate_bp,
                    is_favorite, low_stock_threshold
               FROM products WHERE id = ?`,
          )
          .get(productId),
      ).toEqual({
        barcode: null,
        sale_price_usd_cents: 0,
        description: null,
        tax_rate_bp: null,
        is_favorite: 0,
        low_stock_threshold: null,
      });
    }
    for (const categoryId of [1, 2]) {
      expect(
        db
          .prepare('SELECT color, icon, sort_order FROM categories WHERE id = ?')
          .get(categoryId),
      ).toEqual({ color: '#4F46E5', icon: 'package', sort_order: 0 });
    }
    expect(db.prepare('SELECT email, address FROM suppliers WHERE id = 1').get()).toEqual({
      email: null,
      address: null,
    });
    expect(db.prepare('SELECT purchase_order_id FROM purchases WHERE id = 1').get()).toEqual({
      purchase_order_id: null,
    });

    // Legacy rows get no sale_payments and new tables start empty.
    for (const table of [
      'customers',
      'debt_payments',
      'sale_payments',
      'held_carts',
      'purchase_orders',
      'purchase_order_items',
      'app_security',
    ]) {
      const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      expect(count.n, table).toBe(0);
    }

    db.close();
  });

  it('creates new tables, indexes, settings defaults and stays healthy', () => {
    const db = buildLegacyDb();
    for (const file of V2_MIGRATIONS) db.exec(migration(file));

    const tables = tableSet(db);
    for (const table of [
      'customers',
      'debt_payments',
      'sale_payments',
      'held_carts',
      'purchase_orders',
      'purchase_order_items',
      'app_security',
    ]) {
      expect(tables.has(table), `table ${table}`).toBe(true);
    }

    const indexes = indexSet(db);
    for (const index of [
      'idx_customers_name',
      'idx_debt_payments_customer',
      'idx_sales_customer',
      'idx_sale_payments_sale',
      'idx_products_barcode',
      'idx_purchase_orders_supplier',
      'idx_purchase_order_items_po',
    ]) {
      expect(indexes.has(index), `index ${index}`).toBe(true);
    }

    const settings = readSettings(db);
    expect(settings.timezone).toBe('Asia/Damascus');
    expect(settings.shop_phone).toBe('+963111222333');
    expect(settings.legacy_custom_key).toBe('keep-me');
    expect(settings.tax_rate_bp).toBe('0');
    expect(settings.tax_inclusive).toBe('0');
    expect(settings.low_stock_threshold).toBe('0');
    expect(settings.receipt_footer).toBe('شكرًا لتسوقكم معنا — نراكم قريبًا');
    expect(settings.loyalty_earn_rate).toBe('1');
    expect(settings.loyalty_point_value_usd_cents).toBe('1');
    expect(settings.cashier_name).toBe('مدير المتجر');
    expect(settings.default_currency).toBe('USD');
    expect(settings.tax_number).toBe('');

    assertHealthy(db);
    db.close();
  });

  it('keeps settings defaults insertion idempotent for pre-existing keys', () => {
    const db = buildLegacyDb();
    db.prepare("INSERT INTO settings (key, value) VALUES ('tax_rate_bp', '1500')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('cashier_name', 'أحمد')").run();
    for (const file of V2_MIGRATIONS) db.exec(migration(file));
    const settings = readSettings(db);
    expect(settings.tax_rate_bp).toBe('1500');
    expect(settings.cashier_name).toBe('أحمد');
    db.close();
  });
});

describe('migrations 0011..0013 on a fresh database', () => {
  it('apply cleanly and enforce the documented constraints', () => {
    const db = buildFreshDb();
    const tables = tableSet(db);
    for (const table of [
      'customers',
      'debt_payments',
      'sale_payments',
      'held_carts',
      'purchase_orders',
      'purchase_order_items',
      'app_security',
    ]) {
      expect(tables.has(table), `table ${table}`).toBe(true);
    }
    assertHealthy(db);

    // customers: non-blank name, non-negative loyalty points.
    expect(() =>
      db.prepare("INSERT INTO customers (name) VALUES ('   ')").run(),
    ).toThrow();
    expect(() =>
      db.prepare("INSERT INTO customers (name, loyalty_points) VALUES ('Ali', -1)").run(),
    ).toThrow();
    insert(db, 'customers', { id: 1, name: 'Ali' });
    expect(db.prepare('SELECT loyalty_points, credit_balance_usd_cents, visits FROM customers WHERE id = 1').get()).toEqual({
      loyalty_points: 0,
      credit_balance_usd_cents: 0,
      visits: 0,
    });

    // debt_payments: positive amount, method enum.
    expect(() =>
      db
        .prepare(
          "INSERT INTO debt_payments (customer_id, amount_usd_cents, method) VALUES (1, 0, 'cash')",
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          "INSERT INTO debt_payments (customer_id, amount_usd_cents, method) VALUES (1, 100, 'points')",
        )
        .run(),
    ).toThrow();
    insert(db, 'debt_payments', {
      customer_id: 1,
      amount_usd_cents: 100,
      method: 'shamcash',
      client_request_id: 'debt-1',
    });

    // products: tax_rate_bp range and partial case-insensitive unique barcode.
    insert(db, 'products', {
      id: 1,
      sku: 'P-1',
      name_en: 'First',
      cost_usd_cents: 100,
      barcode: '2000000000015',
    });
    insert(db, 'products', {
      id: 2,
      sku: 'P-2',
      name_en: 'Second',
      cost_usd_cents: 100,
      barcode: '',
    });
    insert(db, 'products', {
      id: 3,
      sku: 'P-3',
      name_en: 'Third',
      cost_usd_cents: 100,
      barcode: '',
    });
    expect(() =>
      db
        .prepare(
          "INSERT INTO products (sku, name_en, cost_usd_cents, barcode) VALUES ('P-4', 'Dup', 100, '2000000000015')",
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          "INSERT INTO products (sku, name_en, cost_usd_cents, barcode) VALUES ('P-5', 'Bad Tax', 100, NULL)",
        )
        .run(),
    ).not.toThrow();
    expect(() =>
      db.prepare('UPDATE products SET tax_rate_bp = 10001 WHERE id = 1').run(),
    ).toThrow();
    db.prepare('UPDATE products SET tax_rate_bp = 10000, is_favorite = 1 WHERE id = 1').run();

    // purchase_order_items: total must equal qty × unit cost, received bounded.
    insert(db, 'suppliers', { id: 1, name: 'Supplier' });
    insert(db, 'purchase_orders', {
      id: 1,
      po_no: 'PO-20261218-1',
      supplier_id: 1,
      created_at: '2026-12-18T08:00:00Z',
    });
    expect(() =>
      db
        .prepare(
          `INSERT INTO purchase_order_items
             (purchase_order_id, product_id, sku, qty, qty_received, unit_cost_usd_cents, total_usd_cents)
           VALUES (1, 1, 'P-1', 3, 3, 100, 400)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO purchase_order_items
             (purchase_order_id, product_id, sku, qty, qty_received, unit_cost_usd_cents, total_usd_cents)
           VALUES (1, 1, 'P-1', 3, 4, 100, 300)`,
        )
        .run(),
    ).toThrow();
    insert(db, 'purchase_order_items', {
      purchase_order_id: 1,
      product_id: 1,
      sku: 'P-1',
      qty: 3,
      unit_cost_usd_cents: 100,
      total_usd_cents: 300,
    });

    assertHealthy(db);
    db.close();
  });
});

/** Create `<dataDir>/barhomnz.db` migrated manually to 0010 with a `_migrations` table. */
async function prepareLegacyDataDir(): Promise<{
  dataDir: string;
  db: ReturnType<typeof openDatabase>;
}> {
  const dataDir = tempDir('barhomnz-migration-backup-');
  const db = openDatabase(join(dataDir, 'barhomnz.db'));
  openHandles.push(db);
  for (const file of LEGACY_MIGRATIONS) {
    await db.exec(migration(file));
  }
  await db.exec(
    'CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
  for (const file of LEGACY_MIGRATIONS) {
    await db
      .prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)')
      .bind(file, '2026-01-01T00:00:00Z')
      .run();
  }
  await db
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    .bind('legacy_before_backup', 'preserved')
    .run();
  return { dataDir, db };
}

describe('applyMigrations pre-migration safety backup', () => {
  it('writes backups/pre-migration-<stamp>.db before pending migrations and keeps going', async () => {
    const { dataDir, db } = await prepareLegacyDataDir();
    const logs: string[] = [];

    await applyMigrations(db, (message: string) => logs.push(message), dataDir);

    const backupLine = logs.find((line) =>
      line.startsWith('[db] pre-migration backup: '),
    );
    expect(backupLine).toBeDefined();

    const backupsDir = join(dataDir, 'backups');
    const files = readdirSync(backupsDir).filter((name) => name.endsWith('.db'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^pre-migration-\d{8}-\d{6}(?:-\d+)?\.db$/);
    expect(backupLine).toBe(`[db] pre-migration backup: ${join(backupsDir, files[0])}`);

    // The snapshot is the pre-migration (0010) state, including its data.
    const backupPath = join(backupsDir, files[0]);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    openHandles.push(backup);
    expect(backup.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    const backupTables = tableSet(backup);
    expect(backupTables.has('customers')).toBe(false);
    expect(backupTables.has('sale_payments')).toBe(false);
    const backupMigrations = backup
      .prepare('SELECT COUNT(*) AS n FROM _migrations')
      .get() as { n: number };
    expect(backupMigrations.n).toBe(LEGACY_MIGRATIONS.length);
    expect(
      backup.prepare("SELECT value FROM settings WHERE key = 'legacy_before_backup'").get(),
    ).toEqual({ value: 'preserved' });
    backup.close();

    // The live database has all v2 migrations applied.
    const migratedTables = tableSet(db.raw as DatabaseSyncType);
    expect(migratedTables.has('customers')).toBe(true);
    expect(migratedTables.has('sale_payments')).toBe(true);
    expect(migratedTables.has('purchase_orders')).toBe(true);
    const rows = await db.prepare('SELECT COUNT(*) AS n FROM _migrations').first<{ n: number }>();
    expect(rows?.n).toBe(ALL_MIGRATION_COUNT);
    const taxSetting = await db
      .prepare("SELECT value FROM settings WHERE key = 'tax_rate_bp'")
      .first<{ value: string }>();
    expect(taxSetting?.value).toBe('0');

    // A second run with nothing pending never creates another backup.
    const secondLogs: string[] = [];
    await applyMigrations(db, (message: string) => secondLogs.push(message), dataDir);
    expect(secondLogs.some((line) => line.includes('pre-migration backup'))).toBe(false);
    expect(readdirSync(backupsDir).filter((name) => name.endsWith('.db'))).toHaveLength(1);
  });

  it('does not back up a fresh database with no applied migrations', async () => {
    const dataDir = tempDir('barhomnz-migration-fresh-');
    const db = openDatabase(join(dataDir, 'barhomnz.db'));
    openHandles.push(db);
    const logs: string[] = [];

    await applyMigrations(db, (message: string) => logs.push(message), dataDir);

    expect(logs.some((line) => line.includes('pre-migration backup'))).toBe(false);
    expect(existsSync(join(dataDir, 'backups'))).toBe(false);
    const rows = await db.prepare('SELECT COUNT(*) AS n FROM _migrations').first<{ n: number }>();
    expect(rows?.n).toBe(ALL_MIGRATION_COUNT);
    const tables = tableSet(db.raw as DatabaseSyncType);
    expect(tables.has('customers')).toBe(true);
    expect(tables.has('purchase_orders')).toBe(true);
  });

  it('logs a backup failure and still applies the migrations', async () => {
    const { dataDir, db } = await prepareLegacyDataDir();
    // Block the backups directory with a regular file so mkdir/VACUUM fail.
    writeFileSync(join(dataDir, 'backups'), 'not a directory');
    const logs: string[] = [];

    await applyMigrations(db, (message: string) => logs.push(message), dataDir);

    expect(logs.some((line) => line.startsWith('[db] pre-migration backup failed'))).toBe(true);
    const rows = await db.prepare('SELECT COUNT(*) AS n FROM _migrations').first<{ n: number }>();
    expect(rows?.n).toBe(ALL_MIGRATION_COUNT);
    const tables = tableSet(db.raw as DatabaseSyncType);
    expect(tables.has('customers')).toBe(true);
    expect(tables.has('sale_payments')).toBe(true);
    expect(tables.has('purchase_orders')).toBe(true);
  });
});

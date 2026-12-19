// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  '0011_customers_loyalty_tax.sql',
  '0012_sale_payments_refunds.sql',
  '0013_catalog_orders_system.sql',
];

const V3_MIGRATIONS = [
  '0014_users_permissions_audit.sql',
  '0015_cash_movements_stocktakes.sql',
  '0016_promotions_pricing_payments.sql',
  '0017_purchasing_returns_landed_cost_images.sql',
];

const ALL_MIGRATIONS = [...LEGACY_MIGRATIONS, ...V3_MIGRATIONS];

const V3_TABLES = [
  'audit_log',
  'cash_movements',
  'stocktake_sessions',
  'stocktake_items',
  'promotions',
  'purchase_returns',
  'purchase_return_items',
  'product_images',
];

const V3_INDEXES = [
  'idx_audit_log_created',
  'idx_audit_log_entity',
  'idx_audit_log_action',
  'idx_cash_movements_shift',
  'idx_stocktake_items_session',
  'idx_promotions_active',
  'idx_purchase_returns_purchase',
  'idx_purchase_return_items_return',
  'idx_purchase_return_items_item',
];

const V3_SETTING_DEFAULTS: Record<string, string> = {
  printer_enabled: '0',
  printer_connection: 'network',
  printer_host: '',
  printer_port: '9100',
  printer_name: '',
  printer_encoding: 'cp1256',
  printer_codepage: '22',
  printer_cols: '42',
  auto_print_receipt: '0',
  auto_open_drawer: '0',
  print_copies: '1',
  receipt_show_qr: '1',
  label_width_mm: '40',
  label_height_mm: '30',
  blind_shift_close: '0',
  cash_denom_usd: '10000,5000,2000,1000,500,100,50,25,10,5,1',
  cash_denom_tl: '20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1',
  cash_denom_syp: '500000,100000,50000,20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1',
  reorder_lead_days: '7',
  reorder_cover_days: '14',
  dead_stock_days: '60',
  rounding_step_tl: '0',
  rounding_step_syp: '0',
  label_show_cost: '0',
};

const migration = (name: string) =>
  readFileSync(join(process.cwd(), 'migrations', name), 'utf8');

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
      // 0014 inserts new settings keys; every pre-existing key/value stays put.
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

  // Users (owner + a pre-role second account), sessions.
  insert(db, 'users', {
    id: 1,
    username: 'Ahmad',
    password_hash: 'pbkdf2-sha256$100000$c2FsdA==$aGFzaA==',
    password_version: 1,
    created_at: '2026-12-01T07:00:00Z',
    updated_at: '2026-12-01T07:00:00Z',
  });
  insert(db, 'users', {
    id: 2,
    username: 'LegacyStaff',
    password_hash: 'pbkdf2-sha256$100000$c2FsdA==$aGFzaB==',
    password_version: 2,
    created_at: '2026-12-01T07:05:00Z',
    updated_at: '2026-12-01T07:10:00Z',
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
  insert(db, 'sessions', {
    id: 'sess-2',
    user_id: 2,
    token_hash: 'token-hash-2',
    password_version: 2,
    created_at: '2026-12-01T07:05:00Z',
    expires_at: '2027-01-01T00:00:00Z',
    last_seen_at: '2026-12-01T07:35:00Z',
  });

  // Catalog.
  insert(db, 'categories', {
    id: 1,
    name_en: 'Beverages',
    name_ar: 'مشروبات',
    active: 1,
    created_at: '2026-11-01T08:00:00Z',
    updated_at: '2026-11-01T08:00:00Z',
    color: '#4F46E5',
    icon: 'cup',
    sort_order: 1,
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
    barcode: '2000000000015',
    sale_price_usd_cents: 400,
    description: 'Black tea',
    tax_rate_bp: 500,
    is_favorite: 1,
    low_stock_threshold: 3,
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
    barcode: null,
    sale_price_usd_cents: 600,
    description: null,
    tax_rate_bp: null,
    is_favorite: 0,
    low_stock_threshold: null,
  });
  insert(db, 'product_units', { product_id: 1, unit: 'dozen', factor: 12 });
  insert(db, 'product_units', { product_id: 1, unit: 'set', factor: 1 });
  insert(db, 'product_units', { product_id: 1, unit: 'pack', factor: 6 });
  insert(db, 'product_units', { product_id: 1, unit: 'carton', factor: 24 });

  insert(db, 'suppliers', {
    id: 1,
    name: 'Legacy Supplier',
    phone: '+963999888777',
    notes: 'main supplier',
    active: 1,
    created_at: '2026-11-01T08:00:00Z',
    updated_at: '2026-11-01T08:00:00Z',
    email: 'supplier@example.com',
    address: 'Damascus',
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

  // Shifts and drawer snapshots.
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

  // Customers and debt collection.
  insert(db, 'customers', {
    id: 1,
    name: 'Ali Customer',
    phone: '+963944000111',
    email: 'ali@example.com',
    address: 'Damascus',
    notes: 'regular',
    loyalty_points: 15,
    credit_balance_usd_cents: 200,
    total_spent_usd_cents: 1500,
    visits: 2,
    created_at: '2026-11-10T08:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
  });
  insert(db, 'customers', {
    id: 2,
    name: 'Sara Customer',
    phone: null,
    email: null,
    address: null,
    notes: null,
    loyalty_points: 0,
    credit_balance_usd_cents: 0,
    total_spent_usd_cents: 0,
    visits: 0,
    created_at: '2026-11-11T08:00:00Z',
    updated_at: '2026-11-11T08:00:00Z',
  });
  insert(db, 'debt_payments', {
    id: 1,
    customer_id: 1,
    amount_usd_cents: 100,
    method: 'cash',
    note: 'partial debt',
    actor: 'Ahmad',
    client_request_id: 'debt-legacy-1',
    created_at: '2026-12-01T10:30:00Z',
  });

  // Purchase orders, purchases, supplier payments and edits.
  insert(db, 'purchase_orders', {
    id: 1,
    po_no: 'PO-20261201-1',
    supplier_id: 1,
    supplier_name: 'Legacy Supplier',
    status: 'partial',
    expected_at: '2026-12-01',
    notes: 'first order',
    subtotal_usd_cents: 750,
    total_usd_cents: 750,
    created_at: '2026-12-01T08:00:00Z',
    received_at: null,
    created_by: 'Ahmad',
    client_request_id: 'po-legacy-1',
  });
  insert(db, 'purchase_order_items', {
    id: 1,
    purchase_order_id: 1,
    product_id: 1,
    sku: 'SKU-TEA',
    name_en: 'Tea',
    name_ar: 'شاي',
    unit: 'piece',
    unit_factor: 1,
    qty: 3,
    qty_received: 1,
    unit_cost_usd_cents: 250,
    total_usd_cents: 750,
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
    updated_at: null,
    updated_by: null,
    purchase_order_id: 1,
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

  // Sales, split payments, refunds.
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
    customer_id: 1,
    customer_name: 'Ali Customer',
    note: 'legacy sale',
    tax_usd_cents: 0,
    tax_payment_minor: 0,
    tax_inclusive: 0,
    points_earned: 5,
    points_redeemed: 0,
    points_paid_usd_cents: 0,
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
    tax_rate_bp: 500,
    tax_usd_cents: 0,
    tax_payment_minor: 0,
    net_ex_tax_usd_cents: 500,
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
    tax_rate_bp: 0,
    tax_usd_cents: 0,
    tax_payment_minor: 0,
    net_ex_tax_usd_cents: 1000,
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
    reference: null,
    shamcash_receipt_no: null,
    created_at: '2026-12-01T10:00:00Z',
  });
  insert(db, 'sale_payments', {
    id: 2,
    sale_id: 2,
    method: 'shamcash',
    amount_payment_minor: 38500,
    tendered_payment_minor: null,
    change_payment_minor: null,
    usd_cents: 1000,
    points: 0,
    reference: 'SC-0001',
    shamcash_receipt_no: 'SC-0001',
    created_at: '2026-12-01T11:00:00Z',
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
    refund_method: 'cash',
    reason_text: 'defective item',
    tax_usd_cents: 0,
    tax_payment_minor: 0,
    points_reversed: 0,
    credit_usd_cents: 0,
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
    tax_usd_cents: 0,
    tax_payment_minor: 0,
  });

  // Inventory ledger, expenses, held carts, app security.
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
  insert(db, 'held_carts', {
    id: 1,
    label: 'Table 4',
    customer_id: 1,
    customer_name: 'Ali Customer',
    payload: '{"lines":[]}',
    total_minor: 500,
    currency: 'USD',
    item_count: 2,
    actor: 'Ahmad',
    created_at: '2026-12-01T15:00:00Z',
  });
  insert(db, 'app_security', { key: 'legacy_security_key', value: 'legacy-secret' });
}

function buildLegacyDb(): DatabaseSyncType {
  const dir = tempDir('barhomnz-migration-v3-');
  const db = new DatabaseSync(join(dir, 'legacy.db'));
  openHandles.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of LEGACY_MIGRATIONS) db.exec(migration(file));
  seedLegacyRows(db);
  return db;
}

function buildFreshDb(): DatabaseSyncType {
  const dir = tempDir('barhomnz-migration-v3-fresh-');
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

describe('migrations 0014..0017 on a legacy 0013 database', () => {
  it('preserves every pre-existing row value', () => {
    const db = buildLegacyDb();
    const before = snapshotTables(db);
    for (const file of V3_MIGRATIONS) db.exec(migration(file));
    assertLegacyRowsUnchanged(db, before);
    db.close();
  });

  it('applies documented defaults to legacy rows and leaves new tables empty', () => {
    const db = buildLegacyDb();
    for (const file of V3_MIGRATIONS) db.exec(migration(file));

    // 0014: every legacy user becomes an active owner with no limits.
    for (const userId of [1, 2]) {
      expect(
        db
          .prepare(
            `SELECT role, active, max_discount_percent, approval_pin_hash
               FROM users WHERE id = ?`,
          )
          .get(userId),
      ).toEqual({
        role: 'owner',
        active: 1,
        max_discount_percent: 0,
        approval_pin_hash: null,
      });
    }

    // 0016: product pricing fields and promotion snapshots default off/null.
    for (const productId of [1, 2]) {
      expect(
        db
          .prepare(
            `SELECT wholesale_price_usd_cents, sale_price_tl_minor, sale_price_syp_minor
               FROM products WHERE id = ?`,
          )
          .get(productId),
      ).toEqual({
        wholesale_price_usd_cents: null,
        sale_price_tl_minor: null,
        sale_price_syp_minor: null,
      });
    }
    for (const saleId of [1, 2]) {
      expect(
        db
          .prepare(
            `SELECT promo_discount_usd_cents, promo_discount_payment_minor, promotions_snapshot
               FROM sales WHERE id = ?`,
          )
          .get(saleId),
      ).toEqual({
        promo_discount_usd_cents: 0,
        promo_discount_payment_minor: 0,
        promotions_snapshot: null,
      });
    }
    for (const itemId of [1, 2]) {
      expect(
        db
          .prepare(
            `SELECT promo_discount_payment_minor, promo_discount_usd_cents
               FROM sale_items WHERE id = ?`,
          )
          .get(itemId),
      ).toEqual({ promo_discount_payment_minor: 0, promo_discount_usd_cents: 0 });
    }
    for (const paymentId of [1, 2]) {
      expect(
        db
          .prepare(
            `SELECT currency, rate_id, rate_units_per_usd, applied_invoice_minor,
                    tendered_invoice_minor, change_invoice_minor
               FROM sale_payments WHERE id = ?`,
          )
          .get(paymentId),
      ).toEqual({
        currency: null,
        rate_id: null,
        rate_units_per_usd: null,
        applied_invoice_minor: null,
        tendered_invoice_minor: null,
        change_invoice_minor: null,
      });
    }

    // 0017: landed cost defaults.
    expect(
      db
        .prepare(
          `SELECT landed_cost_usd_cents, landed_cost_method, landed_cost_note
             FROM purchases WHERE id = 1`,
        )
        .get(),
    ).toEqual({
      landed_cost_usd_cents: 0,
      landed_cost_method: 'value',
      landed_cost_note: null,
    });
    expect(
      db.prepare('SELECT landed_cost_usd_cents FROM purchase_items WHERE id = 1').get(),
    ).toEqual({ landed_cost_usd_cents: 0 });

    // New tables start empty.
    for (const table of V3_TABLES) {
      const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      expect(count.n, table).toBe(0);
    }

    db.close();
  });

  it('inserts all v3 settings defaults without overwriting legacy rows', () => {
    const db = buildLegacyDb();
    for (const file of V3_MIGRATIONS) db.exec(migration(file));

    const settings = readSettings(db);
    for (const [key, value] of Object.entries(V3_SETTING_DEFAULTS)) {
      expect(settings[key], `default for ${key}`).toBe(value);
    }
    expect(settings.shop_phone).toBe('+963111222333');
    expect(settings.legacy_custom_key).toBe('keep-me');
    expect(settings.timezone).toBe('Asia/Damascus');
    expect(settings.tax_rate_bp).toBe('0');
    expect(settings.default_currency).toBe('USD');
    db.close();
  });

  it('keeps pre-existing v3 setting values (INSERT OR IGNORE is idempotent)', () => {
    const db = buildLegacyDb();
    db.prepare("INSERT INTO settings (key, value) VALUES ('printer_port', '9101')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('cash_denom_usd', '500,100')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('label_show_cost', '1')").run();
    for (const file of V3_MIGRATIONS) db.exec(migration(file));

    const settings = readSettings(db);
    expect(settings.printer_port).toBe('9101');
    expect(settings.cash_denom_usd).toBe('500,100');
    expect(settings.label_show_cost).toBe('1');
    expect(settings.printer_connection).toBe('network');
    expect(settings.dead_stock_days).toBe('60');
    db.close();
  });

  it('creates new tables, indexes, stocktake expected_qty and passes health checks', () => {
    const db = buildLegacyDb();
    for (const file of V3_MIGRATIONS) db.exec(migration(file));

    const tables = tableSet(db);
    for (const table of V3_TABLES) {
      expect(tables.has(table), `table ${table}`).toBe(true);
    }

    const indexes = indexSet(db);
    for (const index of V3_INDEXES) {
      expect(indexes.has(index), `index ${index}`).toBe(true);
    }

    expect(columnNames(db, 'stocktake_items')).toEqual(
      expect.arrayContaining([
        'id',
        'session_id',
        'product_id',
        'counted_qty',
        'expected_qty',
        'note',
        'updated_at',
      ]),
    );
    expect(columnNames(db, 'audit_log')).toEqual(
      expect.arrayContaining([
        'action',
        'entity_type',
        'entity_id',
        'summary',
        'before_json',
        'after_json',
        'metadata_json',
        'created_at',
      ]),
    );

    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  it('migration SQL is additive only (no DROP/DELETE/RENAME statements)', () => {
    for (const file of V3_MIGRATIONS) {
      const sql = migration(file);
      expect(sql, file).toContain('BEGIN IMMEDIATE;');
      expect(sql, file).toContain('COMMIT;');
      // Ignore comments and string literals (e.g. the 'drop' cash-movement
      // kind); only executable SQL statements matter.
      const code = sql
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .replace(/'(?:[^']|'')*'/g, "''");
      expect(code, file).not.toMatch(/\bDROP\b/i);
      expect(code, file).not.toMatch(/\bDELETE\s+FROM\b/i);
      expect(code, file).not.toMatch(/\bRENAME\b/i);
    }
  });
});

describe('migrations 0014..0017 on a fresh database', () => {
  it('apply cleanly, seed every v3 setting and stay healthy', () => {
    const db = buildFreshDb();
    const tables = tableSet(db);
    for (const table of V3_TABLES) {
      expect(tables.has(table), `table ${table}`).toBe(true);
    }
    const indexes = indexSet(db);
    for (const index of V3_INDEXES) {
      expect(indexes.has(index), `index ${index}`).toBe(true);
    }

    const settings = readSettings(db);
    for (const [key, value] of Object.entries(V3_SETTING_DEFAULTS)) {
      expect(settings[key], `default for ${key}`).toBe(value);
    }

    expect(columnNames(db, 'stocktake_items')).toContain('expected_qty');
    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  it('enforces the documented constraints on the new columns and tables', () => {
    const db = buildFreshDb();

    // users additions.
    insert(db, 'users', {
      id: 1,
      username: 'Owner',
      password_hash: 'hash',
    });
    expect(() => db.prepare("UPDATE users SET role = 'admin' WHERE id = 1").run()).toThrow();
    expect(() => db.prepare('UPDATE users SET active = 2 WHERE id = 1').run()).toThrow();
    expect(() =>
      db.prepare('UPDATE users SET max_discount_percent = -1 WHERE id = 1').run(),
    ).toThrow();
    expect(() =>
      db.prepare('UPDATE users SET max_discount_percent = 101 WHERE id = 1').run(),
    ).toThrow();
    db.prepare(
      "UPDATE users SET role = 'manager', max_discount_percent = 100, approval_pin_hash = 'pin' WHERE id = 1",
    ).run();

    // audit_log.
    expect(() => db.prepare('INSERT INTO audit_log (action) VALUES (NULL)').run()).toThrow();
    insert(db, 'audit_log', {
      user_id: 1,
      username: 'Owner',
      role: 'owner',
      action: 'settings.update',
      entity_type: 'settings',
      entity_id: 'printer_enabled',
      summary: 'test',
      before_json: '{"printer_enabled":"0"}',
      after_json: '{"printer_enabled":"1"}',
      metadata_json: '{}',
    });
    expect(
      db.prepare("SELECT created_at FROM audit_log WHERE action = 'settings.update'").get(),
    ).toMatchObject({ created_at: expect.any(String) });

    // shifts + cash_movements.
    insert(db, 'shifts', {
      id: 1,
      business_date: '2026-12-01',
      status: 'open',
      opened_at: '2026-12-01T08:00:00Z',
    });
    insert(db, 'cash_movements', {
      shift_id: 1,
      business_date: '2026-12-01',
      kind: 'no_sale',
      currency: 'USD',
      amount_minor: 0,
      reason: 'drawer check',
    });
    insert(db, 'cash_movements', {
      shift_id: 1,
      business_date: '2026-12-01',
      kind: 'pay_in',
      currency: 'TL',
      amount_minor: 500,
      reason: 'float top-up',
      client_request_id: 'cm-1',
    });
    expect(() =>
      db
        .prepare(
          `INSERT INTO cash_movements (shift_id, business_date, kind, currency, amount_minor, reason)
           VALUES (1, '2026-12-01', 'no_sale', 'USD', 5, 'bad')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO cash_movements (shift_id, business_date, kind, currency, amount_minor, reason)
           VALUES (1, '2026-12-01', 'pay_out', 'USD', 0, 'bad')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO cash_movements (shift_id, business_date, kind, currency, amount_minor, reason)
           VALUES (1, '2026-12-01', 'pay_out', 'USD', 100, '   ')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO cash_movements (shift_id, business_date, kind, currency, amount_minor, reason)
           VALUES (999, '2026-12-01', 'drop', 'USD', 100, 'orphan')`,
        )
        .run(),
    ).toThrow();

    // categories + products additions + product_images.
    insert(db, 'categories', { id: 1, name_en: 'Drinks' });
    insert(db, 'products', {
      id: 1,
      sku: 'P-1',
      name_en: 'Product',
      cost_usd_cents: 100,
    });
    expect(() =>
      db.prepare('UPDATE products SET wholesale_price_usd_cents = -1 WHERE id = 1').run(),
    ).toThrow();
    expect(() =>
      db.prepare('UPDATE products SET sale_price_tl_minor = -1 WHERE id = 1').run(),
    ).toThrow();
    expect(() =>
      db.prepare('UPDATE products SET sale_price_syp_minor = -1 WHERE id = 1').run(),
    ).toThrow();
    db.prepare(
      `UPDATE products
          SET wholesale_price_usd_cents = 80,
              sale_price_tl_minor = 5000,
              sale_price_syp_minor = 150000
        WHERE id = 1`,
    ).run();
    insert(db, 'product_images', {
      product_id: 1,
      mime: 'image/png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(() =>
      insert(db, 'product_images', {
        product_id: 1,
        mime: 'image/png',
        data: Buffer.from([1]),
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'product_images', {
        product_id: 999,
        mime: 'image/jpeg',
        data: Buffer.from([1]),
      }),
    ).toThrow();

    // stocktake sessions/items incl. expected_qty snapshot column.
    insert(db, 'stocktake_sessions', { id: 1, name: 'Count 1' });
    expect(() => insert(db, 'stocktake_sessions', { name: '   ' })).toThrow();
    expect(() => insert(db, 'stocktake_sessions', { name: 'Bad', status: 'open' })).toThrow();
    expect(() => insert(db, 'stocktake_sessions', { name: 'Bad', blind_count: 2 })).toThrow();
    insert(db, 'stocktake_sessions', { id: 2, name: 'Count 2' });
    insert(db, 'stocktake_items', {
      session_id: 1,
      product_id: 1,
      counted_qty: 10,
      expected_qty: 12,
    });
    expect(() => injectStocktakeItem(db, 2, 1, { expected_qty: -1 })).toThrow();
    expect(() => injectStocktakeItem(db, 2, 1, { counted_qty: -1 })).toThrow();
    insert(db, 'stocktake_items', { session_id: 2, product_id: 1, expected_qty: 0 });
    expect(() => insert(db, 'stocktake_items', { session_id: 2, product_id: 1 })).toThrow();
    expect(() =>
      db
        .prepare(
          "INSERT INTO stocktake_items (session_id, product_id) VALUES (999, 1)",
        )
        .run(),
    ).toThrow();

    // promotions.
    insert(db, 'promotions', {
      id: 1,
      name: '10% off',
      type: 'percent_off',
      percent_bp: 1000,
    });
    insert(db, 'promotions', {
      id: 2,
      name: 'Tea deal',
      type: 'buy_x_get_y',
      target_type: 'product',
      product_id: 1,
      buy_qty: 2,
      get_qty: 1,
      starts_at: 100,
      ends_at: 200,
    });
    insert(db, 'promotions', {
      id: 3,
      name: 'Category deal',
      type: 'amount_off',
      target_type: 'category',
      category_id: 1,
      amount_usd_cents: 100,
    });
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'bogus' }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'percent_off', percent_bp: 10001 }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'amount_off', amount_usd_cents: -1 }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'buy_x_get_y', min_qty: 0 }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'buy_x_get_y', buy_qty: 0 }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'buy_x_get_y', get_qty: 0 }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'percent_off', active: 2 }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'percent_off', target_type: 'product' }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', { name: 'Bad', type: 'percent_off', target_type: 'category' }),
    ).toThrow();
    expect(() =>
      insert(db, 'promotions', {
        name: 'Bad window',
        type: 'percent_off',
        starts_at: 200,
        ends_at: 100,
      }),
    ).toThrow();

    // purchases + purchase returns.
    insert(db, 'suppliers', { id: 1, name: 'Supplier' });
    insert(db, 'purchases', {
      id: 1,
      supplier_id: 1,
      received_at: '2026-12-01T09:00:00Z',
      total_cost_usd_cents: 500,
      client_request_id: 'purchase-1',
    });
    expect(
      db.prepare('SELECT landed_cost_usd_cents, landed_cost_method, landed_cost_note FROM purchases WHERE id = 1').get(),
    ).toEqual({ landed_cost_usd_cents: 0, landed_cost_method: 'value', landed_cost_note: null });
    expect(() =>
      db.prepare("UPDATE purchases SET landed_cost_method = 'weight' WHERE id = 1").run(),
    ).toThrow();
    db.prepare(
      "UPDATE purchases SET landed_cost_usd_cents = 50, landed_cost_method = 'qty', landed_cost_note = 'freight' WHERE id = 1",
    ).run();
    insert(db, 'purchase_items', {
      id: 1,
      purchase_id: 1,
      product_id: 1,
      qty: 5,
      unit_cost_usd_cents: 100,
      line_total_usd_cents: 500,
      unit: 'piece',
      unit_factor: 1,
      base_qty: 5,
    });
    expect(
      db.prepare('SELECT landed_cost_usd_cents FROM purchase_items WHERE id = 1').get(),
    ).toEqual({ landed_cost_usd_cents: 0 });
    db.prepare('UPDATE purchase_items SET landed_cost_usd_cents = 50 WHERE id = 1').run();

    insert(db, 'purchase_returns', {
      id: 1,
      return_no: 'PR-1',
      purchase_id: 1,
      supplier_id: 1,
      business_date: '2026-12-01',
      total_usd_cents: 200,
      client_request_id: 'return-1',
    });
    expect(() =>
      insert(db, 'purchase_returns', {
        return_no: 'PR-2',
        purchase_id: 1,
        supplier_id: 1,
        business_date: '2026-12-1',
        total_usd_cents: 100,
        client_request_id: 'return-2',
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'purchase_returns', {
        return_no: 'PR-3',
        purchase_id: 1,
        supplier_id: 1,
        business_date: '2026-12-01',
        total_usd_cents: -1,
        client_request_id: 'return-3',
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'purchase_returns', {
        return_no: 'PR-1',
        purchase_id: 1,
        supplier_id: 1,
        business_date: '2026-12-01',
        total_usd_cents: 100,
        client_request_id: 'return-4',
      }),
    ).toThrow();
    insert(db, 'purchase_return_items', {
      id: 1,
      return_id: 1,
      purchase_item_id: 1,
      product_id: 1,
      sku: 'P-1',
      qty: 2,
      base_qty: 2,
      unit_cost_usd_cents: 100,
      line_total_usd_cents: 200,
    });
    expect(() =>
      insert(db, 'purchase_return_items', {
        return_id: 1,
        purchase_item_id: 1,
        product_id: 1,
        sku: 'P-1',
        qty: 0,
        base_qty: 2,
        unit_cost_usd_cents: 100,
        line_total_usd_cents: 0,
      }),
    ).toThrow();
    expect(() =>
      insert(db, 'purchase_return_items', {
        return_id: 1,
        purchase_item_id: 1,
        product_id: 1,
        sku: 'P-1',
        qty: 1,
        base_qty: 1,
        unit_cost_usd_cents: 100,
        line_total_usd_cents: 100,
        unit_factor: 0,
      }),
    ).toThrow();

    assertHealthy(db);
    db.close();
  });
});

function injectStocktakeItem(
  db: DatabaseSyncType,
  sessionId: number,
  productId: number,
  overrides: Row = {},
): void {
  const row: Row = {
    session_id: sessionId,
    product_id: productId,
    ...overrides,
  };
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  db.prepare(
    `INSERT INTO stocktake_items (${columns.join(', ')}) VALUES (${placeholders})`,
  ).run(...columns.map((column) => row[column]));
}

# Barhomnz 2.0 — Database Schema Changes (data-preserving)

**Hard rule:** existing client databases (`barhomnz.db`, migrated through `0010_expenses.sql`) must never lose or corrupt data. All new migrations are **additive only** (CREATE TABLE / ALTER TABLE ADD COLUMN / CREATE INDEX / INSERT OR IGNORE settings). Never drop or rebuild existing tables. Every migration must be atomic and covered by a test against a migrated 0010 database containing sample rows.

Existing conventions: UTC ISO text timestamps `YYYY-MM-DDTHH:MM:SSZ`, business dates `YYYY-MM-DD` in store timezone, integer minor units, FX rates canonical decimal TEXT, `client_request_id` idempotency keys, currency codes `USD | TL | SYP`.

## Automatic pre-migration safety backup

In `server/main.mjs` `applyMigrations(db, log, dataDir)`:
- Before applying pending migration files, if `_migrations` already has at least one applied row **and** there is at least one pending file, create a full snapshot at `<dataDir>/backups/pre-migration-<YYYYMMDD-HHMMSS>.db` using `VACUUM INTO` (escape SQL string; `mkdirSync(backups, {recursive:true})`). Log `[db] pre-migration backup: <path>`. If the backup fails, log the error and continue (migrations are additive and tested).
- Pass `dataDir` from `startServer` and from the restore path where `applyMigrations` is called again.

## Migration `0011_customers_loyalty_tax.sql`

```sql
CREATE TABLE customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  phone TEXT,
  email TEXT,
  address TEXT,
  notes TEXT,
  loyalty_points INTEGER NOT NULL DEFAULT 0 CHECK (loyalty_points >= 0),
  credit_balance_usd_cents INTEGER NOT NULL DEFAULT 0,
  total_spent_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_spent_usd_cents >= 0),
  visits INTEGER NOT NULL DEFAULT 0 CHECK (visits >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_customers_name ON customers(name);

CREATE TABLE debt_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents > 0),
  method TEXT NOT NULL CHECK (method IN ('cash', 'shamcash', 'card', 'wallet')),
  note TEXT,
  actor TEXT,
  client_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_debt_payments_customer ON debt_payments(customer_id, created_at);

ALTER TABLE sales ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE sales ADD COLUMN customer_name TEXT;
ALTER TABLE sales ADD COLUMN note TEXT;
ALTER TABLE sales ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN tax_inclusive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN points_earned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN points_redeemed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN points_paid_usd_cents INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_sales_customer ON sales(customer_id);

ALTER TABLE sale_items ADD COLUMN tax_rate_bp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN net_ex_tax_usd_cents INTEGER;
UPDATE sale_items SET net_ex_tax_usd_cents = net_line_total_usd_cents WHERE net_ex_tax_usd_cents IS NULL;
```
(Inline CHECK constraints on added columns are allowed and recommended: non-negative for tax/points, `tax_rate_bp BETWEEN 0 AND 10000`, `tax_inclusive IN (0,1)`.)

## Migration `0012_sale_payments_refunds.sql`

```sql
CREATE TABLE sale_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('cash','shamcash','card','wallet','credit','points')),
  amount_payment_minor INTEGER NOT NULL CHECK (amount_payment_minor >= 0), -- applied share in payment currency
  tendered_payment_minor INTEGER CHECK (tendered_payment_minor IS NULL OR tendered_payment_minor >= 0),
  change_payment_minor INTEGER CHECK (change_payment_minor IS NULL OR change_payment_minor >= 0),
  usd_cents INTEGER NOT NULL CHECK (usd_cents >= 0), -- applied USD value
  points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  reference TEXT,
  shamcash_receipt_no TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_sale_payments_sale ON sale_payments(sale_id);

ALTER TABLE refunds ADD COLUMN refund_method TEXT
  CHECK (refund_method IS NULL OR refund_method IN ('cash','shamcash','card','wallet','credit'));
ALTER TABLE refunds ADD COLUMN reason_text TEXT;
ALTER TABLE refunds ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE refunds ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE refunds ADD COLUMN points_reversed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE refunds ADD COLUMN credit_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE refund_items ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE refund_items ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0;
```
Legacy refund rows keep `refund_method = NULL`; effective method = `COALESCE(refund_method, payment_method)`. Legacy sales have no `sale_payments` rows; effective payments = single legacy payment (`payment_method`, `total_due_minor`, `net_usd_cents`, `tendered_minor`, `change_minor`, `shamcash_receipt_no`).

## Migration `0013_catalog_orders_system.sql`

```sql
ALTER TABLE products ADD COLUMN barcode TEXT;
ALTER TABLE products ADD COLUMN sale_price_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN description TEXT;
ALTER TABLE products ADD COLUMN tax_rate_bp INTEGER;
ALTER TABLE products ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN low_stock_threshold INTEGER;
CREATE UNIQUE INDEX idx_products_barcode ON products (barcode COLLATE NOCASE)
  WHERE barcode IS NOT NULL AND barcode <> '';

ALTER TABLE categories ADD COLUMN color TEXT NOT NULL DEFAULT '#4F46E5';
ALTER TABLE categories ADD COLUMN icon TEXT NOT NULL DEFAULT 'package';
ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE suppliers ADD COLUMN email TEXT;
ALTER TABLE suppliers ADD COLUMN address TEXT;

CREATE TABLE held_carts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT,
  payload TEXT NOT NULL,
  total_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD','TL','SYP')),
  item_count INTEGER NOT NULL DEFAULT 0,
  actor TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_no TEXT NOT NULL UNIQUE,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  supplier_name TEXT,
  status TEXT NOT NULL DEFAULT 'ordered'
    CHECK (status IN ('ordered','partial','received','cancelled')),
  expected_at TEXT,
  notes TEXT,
  subtotal_usd_cents INTEGER NOT NULL DEFAULT 0,
  total_usd_cents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  received_at TEXT,
  created_by TEXT,
  client_request_id TEXT UNIQUE
);
CREATE INDEX idx_purchase_orders_supplier ON purchase_orders(supplier_id);

CREATE TABLE purchase_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  sku TEXT NOT NULL,
  name_en TEXT,
  name_ar TEXT,
  unit TEXT NOT NULL DEFAULT 'piece'
    CHECK (unit IN ('piece','dozen','set','pack','kg','carton')),
  unit_factor INTEGER NOT NULL DEFAULT 1 CHECK (unit_factor > 0),
  qty INTEGER NOT NULL CHECK (qty > 0),
  qty_received INTEGER NOT NULL DEFAULT 0 CHECK (qty_received >= 0 AND qty_received <= qty),
  unit_cost_usd_cents INTEGER NOT NULL CHECK (unit_cost_usd_cents >= 0),
  total_usd_cents INTEGER NOT NULL CHECK (total_usd_cents = qty * unit_cost_usd_cents)
);
CREATE INDEX idx_purchase_order_items_po ON purchase_order_items(purchase_order_id);

ALTER TABLE purchases ADD COLUMN purchase_order_id INTEGER REFERENCES purchase_orders(id);

CREATE TABLE app_security (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('tax_rate_bp', '0'),
  ('tax_inclusive', '0'),
  ('low_stock_threshold', '0'),
  ('receipt_footer', 'شكرًا لتسوقكم معنا — نراكم قريبًا'),
  ('loyalty_earn_rate', '1'),
  ('loyalty_point_value_usd_cents', '1'),
  ('cashier_name', 'مدير المتجر'),
  ('default_currency', 'USD'),
  ('tax_number', '');
```

## Settings keys after v2

Existing: `timezone, shop_name_en, shop_name_ar, shop_phone, shop_address, shop_address_ar, shop_address_en, return_window_days, unit_factor_dozen/set/pack/carton`.
New v2 keys (defaults above): `tax_rate_bp` (basis points 0..10000), `tax_inclusive` ('0'|'1'), `low_stock_threshold` (non-negative int, base units), `receipt_footer` (string), `loyalty_earn_rate` (non-negative int points per USD), `loyalty_point_value_usd_cents` (non-negative int cents per point, e.g. 1 = $0.01), `cashier_name`, `default_currency` ('USD'|'TL'|'SYP'), `tax_number`.
PIN secrets live in `app_security` (`pin_hash`, `pin_salt`) — never returned by `/api/settings`.

## Effective low-stock threshold (used everywhere)

`effective_threshold = COALESCE(products.low_stock_threshold, CASE WHEN products.reorder_point > 0 THEN products.reorder_point ELSE CAST(settings.low_stock_threshold AS INTEGER) END)`
Low = `on_hand > 0 AND on_hand <= effective_threshold`; out = `on_hand <= 0`.
With default global 0 and reorder_point 0 this reproduces legacy behavior exactly.

## Tests required

Extend `tests/unit/migration.test.ts` (or add `tests/unit/migration-v2.test.ts`): build a fresh DB, apply `0001..0010`, insert realistic rows into every legacy table (a sale with items/payment, refunds, purchase/payments, shift, expenses, users, settings, products, categories, suppliers), then apply 0011..0013 and assert:
- every pre-existing row value is unchanged (row counts + selected column values/checksums);
- new columns have expected defaults, `net_ex_tax_usd_cents` backfilled;
- new tables/indexes exist, `PRAGMA foreign_key_check` is clean, `PRAGMA integrity_check` is `ok`;
- auto-backup created by `applyMigrations` when pending migrations exist on a non-empty `_migrations` table.

-- 2.0.0: catalog fields, held carts, purchase orders, app security and v2
-- settings defaults. Purely additive; existing rows keep their values and
-- new columns take their documented defaults.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

ALTER TABLE products ADD COLUMN barcode TEXT;
ALTER TABLE products ADD COLUMN sale_price_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (sale_price_usd_cents >= 0);
ALTER TABLE products ADD COLUMN description TEXT;
ALTER TABLE products ADD COLUMN tax_rate_bp INTEGER
  CHECK (tax_rate_bp IS NULL OR (tax_rate_bp BETWEEN 0 AND 10000));
ALTER TABLE products ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1));
ALTER TABLE products ADD COLUMN low_stock_threshold INTEGER
  CHECK (low_stock_threshold IS NULL OR low_stock_threshold >= 0);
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

COMMIT;

PRAGMA foreign_keys = ON;

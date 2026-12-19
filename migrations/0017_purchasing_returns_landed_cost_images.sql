-- 3.0.0: purchase returns (debit notes), landed cost allocation on purchase
-- invoices and product images (SQLite BLOB).
--
-- Purely additive: new tables and columns only; existing purchase rows
-- default to zero landed cost and legacy method 'value'.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE purchase_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_no TEXT NOT NULL UNIQUE,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id),
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  business_date TEXT NOT NULL CHECK (length(business_date) = 10),
  reason TEXT, note TEXT,
  total_usd_cents INTEGER NOT NULL CHECK (total_usd_cents >= 0),
  actor TEXT,
  client_request_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_purchase_returns_purchase ON purchase_returns(purchase_id, id);

CREATE TABLE purchase_return_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
  purchase_item_id INTEGER NOT NULL REFERENCES purchase_items(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  sku TEXT NOT NULL, name_en TEXT, name_ar TEXT,
  unit TEXT NOT NULL DEFAULT 'piece',
  unit_factor INTEGER NOT NULL DEFAULT 1 CHECK (unit_factor > 0),
  qty INTEGER NOT NULL CHECK (qty > 0),
  base_qty INTEGER NOT NULL CHECK (base_qty > 0),
  unit_cost_usd_cents INTEGER NOT NULL CHECK (unit_cost_usd_cents >= 0),
  line_total_usd_cents INTEGER NOT NULL CHECK (line_total_usd_cents >= 0),
  reason TEXT
);
CREATE INDEX idx_purchase_return_items_return ON purchase_return_items(return_id);
CREATE INDEX idx_purchase_return_items_item ON purchase_return_items(purchase_item_id);

ALTER TABLE purchases ADD COLUMN landed_cost_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN landed_cost_method TEXT NOT NULL DEFAULT 'value' CHECK (landed_cost_method IN ('value','qty'));
ALTER TABLE purchases ADD COLUMN landed_cost_note TEXT;
ALTER TABLE purchase_items ADD COLUMN landed_cost_usd_cents INTEGER NOT NULL DEFAULT 0;

CREATE TABLE product_images (
  product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  data BLOB NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

COMMIT;

PRAGMA foreign_keys = ON;

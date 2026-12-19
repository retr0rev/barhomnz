-- 3.0.0: promotions, per-currency product prices, sale promo columns and
-- cross-currency sale payment columns.
--
-- Purely additive: legacy product/sale/sale_item/sale_payment rows keep
-- their values; new columns default to zero or NULL.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE promotions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  type TEXT NOT NULL CHECK (type IN ('percent_off','amount_off','buy_x_get_y')),
  target_type TEXT NOT NULL DEFAULT 'all' CHECK (target_type IN ('all','product','category')),
  product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
  category_id INTEGER REFERENCES categories(id) ON DELETE CASCADE,
  percent_bp INTEGER NOT NULL DEFAULT 0 CHECK (percent_bp >= 0 AND percent_bp <= 10000),
  amount_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_usd_cents >= 0),
  min_qty INTEGER NOT NULL DEFAULT 1 CHECK (min_qty >= 1),
  buy_qty INTEGER NOT NULL DEFAULT 1 CHECK (buy_qty >= 1),
  get_qty INTEGER NOT NULL DEFAULT 1 CHECK (get_qty >= 1),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  starts_at INTEGER, ends_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (target_type <> 'product' OR product_id IS NOT NULL),
  CHECK (target_type <> 'category' OR category_id IS NOT NULL),
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at >= starts_at)
);
CREATE INDEX idx_promotions_active ON promotions(active, starts_at, ends_at);

ALTER TABLE products ADD COLUMN wholesale_price_usd_cents INTEGER CHECK (wholesale_price_usd_cents IS NULL OR wholesale_price_usd_cents >= 0);
ALTER TABLE products ADD COLUMN sale_price_tl_minor INTEGER CHECK (sale_price_tl_minor IS NULL OR sale_price_tl_minor >= 0);
ALTER TABLE products ADD COLUMN sale_price_syp_minor INTEGER CHECK (sale_price_syp_minor IS NULL OR sale_price_syp_minor >= 0);

ALTER TABLE sales ADD COLUMN promo_discount_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN promo_discount_payment_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN promotions_snapshot TEXT;

ALTER TABLE sale_items ADD COLUMN promo_discount_payment_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN promo_discount_usd_cents INTEGER NOT NULL DEFAULT 0;

ALTER TABLE sale_payments ADD COLUMN currency TEXT CHECK (currency IS NULL OR currency IN ('USD','TL','SYP'));
ALTER TABLE sale_payments ADD COLUMN rate_id INTEGER REFERENCES exchange_rates(id);
ALTER TABLE sale_payments ADD COLUMN rate_units_per_usd TEXT;
ALTER TABLE sale_payments ADD COLUMN applied_invoice_minor INTEGER CHECK (applied_invoice_minor IS NULL OR applied_invoice_minor >= 0);
ALTER TABLE sale_payments ADD COLUMN tendered_invoice_minor INTEGER CHECK (tendered_invoice_minor IS NULL OR tendered_invoice_minor >= 0);
ALTER TABLE sale_payments ADD COLUMN change_invoice_minor INTEGER CHECK (change_invoice_minor IS NULL OR change_invoice_minor >= 0);

COMMIT;

PRAGMA foreign_keys = ON;

-- Barhomnz initial schema (Task 2), per spec §6.
--
-- Conventions:
-- * Timestamps are UTC ISO TEXT (`YYYY-MM-DDTHH:MM:SSZ`); business dates
--   (`YYYY-MM-DD`) are in the store timezone setting. App code supplies
--   timestamps; defaults below are a convenience net only.
-- * Money is integer minor units: USD cents, TL minor (2 digits), SYP
--   whole pounds (0 digits). FX rates (`units_per_usd`) are canonical
--   decimal TEXT snapshots, never floats.
-- * Sales/purchases/refunds/shifts-closed/stock-movements are immutable;
--   referenced products are archived (`active = 0`), never deleted.
-- * Every financial/stock POST carries a unique `client_request_id`
--   idempotency key; retries return the original result.

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name_en    TEXT,
  name_ar    TEXT,
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  -- At least one name (EN or AR) must be present (spec §6).
  CHECK (
    length(trim(coalesce(name_en, ''))) > 0
    OR length(trim(coalesce(name_ar, ''))) > 0
  )
);

CREATE TABLE products (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  sku               TEXT NOT NULL,
  name_en           TEXT,
  name_ar           TEXT,
  category_id       INTEGER REFERENCES categories(id),
  cost_usd_cents    INTEGER NOT NULL CHECK (cost_usd_cents >= 0),
  price_usd_cents   INTEGER NOT NULL CHECK (price_usd_cents >= 0),
  on_hand           INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  bin_label         TEXT,
  reorder_point     INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  unit              TEXT NOT NULL DEFAULT 'piece'
                    CHECK (unit IN ('piece', 'box', 'set')),
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (
    length(trim(coalesce(name_en, ''))) > 0
    OR length(trim(coalesce(name_ar, ''))) > 0
  )
);

-- Unique case-insensitive SKU (plan Task 2 interface).
CREATE UNIQUE INDEX idx_products_sku_nocase
  ON products (sku COLLATE NOCASE);
CREATE INDEX idx_products_category ON products (category_id);
CREATE INDEX idx_products_bin ON products (bin_label);

-- Immutable stock ledger; `products.on_hand` is the cached balance.
CREATE TABLE inventory_movements (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id     INTEGER NOT NULL REFERENCES products(id),
  qty_delta      INTEGER NOT NULL CHECK (qty_delta <> 0),
  type           TEXT NOT NULL
                 CHECK (type IN ('sale', 'refund', 'purchase', 'adjustment')),
  reason         TEXT,
  note           TEXT,
  reference_type TEXT,
  reference_id   INTEGER,
  actor          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  -- Manual adjustments always carry a reason (C16).
  CHECK (
    type <> 'adjustment'
    OR (reason IS NOT NULL AND length(trim(reason)) > 0)
  )
);

CREATE INDEX idx_inventory_movements_product
  ON inventory_movements (product_id, created_at);
CREATE INDEX idx_inventory_movements_reference
  ON inventory_movements (reference_type, reference_id);

CREATE TABLE suppliers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  phone      TEXT,
  notes      TEXT,
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE purchases (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id          INTEGER NOT NULL REFERENCES suppliers(id),
  invoice_ref          TEXT,
  received_at          TEXT NOT NULL,
  total_cost_usd_cents INTEGER NOT NULL CHECK (total_cost_usd_cents >= 0),
  note                 TEXT,
  actor                TEXT,
  client_request_id    TEXT NOT NULL UNIQUE,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX idx_purchases_supplier ON purchases (supplier_id, received_at);

CREATE TABLE purchase_items (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id           INTEGER NOT NULL REFERENCES purchases(id),
  product_id            INTEGER NOT NULL REFERENCES products(id),
  qty                   INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_usd_cents   INTEGER NOT NULL CHECK (unit_cost_usd_cents >= 0),
  line_total_usd_cents  INTEGER NOT NULL
                        CHECK (line_total_usd_cents = qty * unit_cost_usd_cents)
);

CREATE INDEX idx_purchase_items_purchase ON purchase_items (purchase_id);
CREATE INDEX idx_purchase_items_product ON purchase_items (product_id);

-- Append-only daily rate revisions: superseding a rate inserts a new row.
CREATE TABLE exchange_rates (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  currency       TEXT NOT NULL CHECK (currency IN ('TL', 'SYP')),
  effective_date TEXT NOT NULL CHECK (length(effective_date) = 10),
  units_per_usd  TEXT NOT NULL
                 CHECK (length(trim(units_per_usd)) > 0
                        AND CAST(units_per_usd AS REAL) > 0),
  actor          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX idx_exchange_rates_lookup
  ON exchange_rates (currency, effective_date, id DESC);

CREATE TABLE shifts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL CHECK (length(business_date) = 10),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at     TEXT NOT NULL,
  closed_at     TEXT,
  opened_by     TEXT,
  closed_by     TEXT,
  notes         TEXT
);

-- DB invariant: at most one open shift at a time (partial unique index).
CREATE UNIQUE INDEX idx_shifts_one_open
  ON shifts (status) WHERE status = 'open';
CREATE INDEX idx_shifts_business_date ON shifts (business_date);

-- One row per (shift, currency); created for all three currencies at open.
-- Closing counts/variances stay NULL until the shift is closed (§8.2).
CREATE TABLE shift_currency_totals (
  shift_id               INTEGER NOT NULL REFERENCES shifts(id),
  currency               TEXT NOT NULL CHECK (currency IN ('USD', 'TL', 'SYP')),
  opening_float_minor    INTEGER NOT NULL DEFAULT 0
                         CHECK (opening_float_minor >= 0),
  expected_cash_minor    INTEGER,
  counted_cash_minor     INTEGER
                         CHECK (counted_cash_minor IS NULL OR counted_cash_minor >= 0),
  variance_cash_minor    INTEGER,
  expected_shamcash_minor INTEGER,
  counted_shamcash_minor  INTEGER
                         CHECK (counted_shamcash_minor IS NULL
                                OR counted_shamcash_minor >= 0),
  variance_shamcash_minor INTEGER,
  PRIMARY KEY (shift_id, currency)
);

CREATE TABLE sales (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_no             TEXT NOT NULL UNIQUE,
  shift_id               INTEGER NOT NULL REFERENCES shifts(id),
  business_date          TEXT NOT NULL CHECK (length(business_date) = 10),
  status                 TEXT NOT NULL DEFAULT 'completed'
                         CHECK (status IN ('completed', 'refunded')),
  subtotal_usd_cents     INTEGER NOT NULL CHECK (subtotal_usd_cents >= 0),
  discount_usd_cents     INTEGER NOT NULL CHECK (discount_usd_cents >= 0),
  -- Canonical USD net (spec §7): subtotal − derived discount.
  net_usd_cents          INTEGER NOT NULL CHECK (net_usd_cents >= 0),
  payment_method         TEXT NOT NULL CHECK (payment_method IN ('cash', 'shamcash')),
  payment_currency       TEXT NOT NULL
                         CHECK (payment_currency IN ('USD', 'TL', 'SYP')),
  rate_id                INTEGER REFERENCES exchange_rates(id),
  rate_units_per_usd     TEXT,
  converted_subtotal_minor INTEGER NOT NULL CHECK (converted_subtotal_minor >= 0),
  discount_payment_minor INTEGER NOT NULL DEFAULT 0
                         CHECK (discount_payment_minor >= 0
                                AND discount_payment_minor <= converted_subtotal_minor),
  discount_currency      TEXT NOT NULL
                         CHECK (discount_currency IN ('USD', 'TL', 'SYP')),
  total_due_minor        INTEGER NOT NULL
                         CHECK (total_due_minor >= 0
                                AND total_due_minor
                                    = converted_subtotal_minor - discount_payment_minor),
  tendered_minor         INTEGER
                         CHECK (tendered_minor IS NULL OR tendered_minor >= 0),
  change_minor           INTEGER
                         CHECK (change_minor IS NULL OR change_minor >= 0),
  shamcash_receipt_no    TEXT,
  duplicate_acknowledged INTEGER NOT NULL DEFAULT 0
                         CHECK (duplicate_acknowledged IN (0, 1)),
  receipt_snapshot       TEXT NOT NULL CHECK (length(receipt_snapshot) > 0),
  client_request_id      TEXT NOT NULL UNIQUE,
  actor                  TEXT,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  -- Rate snapshot exists for every non-USD sale and never for USD (§7).
  CHECK (
    (payment_currency = 'USD'
     AND rate_id IS NULL AND rate_units_per_usd IS NULL)
    OR (payment_currency <> 'USD'
        AND rate_id IS NOT NULL AND rate_units_per_usd IS NOT NULL
        AND length(trim(rate_units_per_usd)) > 0)
  ),
  CHECK (discount_currency = payment_currency),
  CHECK (net_usd_cents = subtotal_usd_cents - discount_usd_cents),
  -- ShamCash: exact amount due, receipt number required, no tender/change.
  CHECK (
    payment_method = 'cash'
    OR (tendered_minor IS NULL AND change_minor IS NULL
        AND shamcash_receipt_no IS NOT NULL
        AND length(trim(shamcash_receipt_no)) > 0)
  ),
  -- Cash change always reconciles with what was tendered.
  CHECK (
    change_minor IS NULL OR tendered_minor IS NULL
    OR change_minor = tendered_minor - total_due_minor
  )
);

CREATE INDEX idx_sales_business_date ON sales (business_date);
CREATE INDEX idx_sales_shift ON sales (shift_id);
-- Duplicate-ShamCash warning lookup (§8.1); deliberately NOT unique (C7).
CREATE INDEX idx_sales_shamcash_receipt_no ON sales (shamcash_receipt_no);

CREATE TABLE sale_items (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id                     INTEGER NOT NULL REFERENCES sales(id),
  product_id                  INTEGER NOT NULL REFERENCES products(id),
  sku                         TEXT NOT NULL,
  name_en                     TEXT,
  name_ar                     TEXT,
  qty                         INTEGER NOT NULL CHECK (qty > 0),
  unit_price_usd_cents        INTEGER NOT NULL CHECK (unit_price_usd_cents >= 0),
  unit_cost_usd_cents         INTEGER NOT NULL CHECK (unit_cost_usd_cents >= 0),
  gross_line_total_usd_cents  INTEGER NOT NULL
                              CHECK (gross_line_total_usd_cents = qty * unit_price_usd_cents),
  allocated_discount_usd_cents INTEGER NOT NULL DEFAULT 0
                              CHECK (allocated_discount_usd_cents >= 0
                                     AND allocated_discount_usd_cents
                                         <= gross_line_total_usd_cents),
  net_line_total_usd_cents    INTEGER NOT NULL
                              CHECK (net_line_total_usd_cents
                                     = gross_line_total_usd_cents
                                       - allocated_discount_usd_cents),
  profit_usd_cents            INTEGER NOT NULL
                              CHECK (profit_usd_cents
                                     = net_line_total_usd_cents
                                       - qty * unit_cost_usd_cents)
);

CREATE INDEX idx_sale_items_sale ON sale_items (sale_id);
CREATE INDEX idx_sale_items_product ON sale_items (product_id);

-- Full-sale reversal only: UNIQUE sale_id = one refund per sale (§8.4).
-- Amounts mirror the ORIGINAL sale's method/currency/rate, but the row
-- counts against the CURRENT shift (`shift_id`).
CREATE TABLE refunds (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id                INTEGER NOT NULL UNIQUE REFERENCES sales(id),
  shift_id               INTEGER NOT NULL REFERENCES shifts(id),
  subtotal_usd_cents     INTEGER NOT NULL CHECK (subtotal_usd_cents >= 0),
  discount_usd_cents     INTEGER NOT NULL CHECK (discount_usd_cents >= 0),
  net_usd_cents          INTEGER NOT NULL CHECK (net_usd_cents >= 0),
  payment_method         TEXT NOT NULL CHECK (payment_method IN ('cash', 'shamcash')),
  payment_currency       TEXT NOT NULL
                         CHECK (payment_currency IN ('USD', 'TL', 'SYP')),
  rate_id                INTEGER REFERENCES exchange_rates(id),
  rate_units_per_usd     TEXT,
  converted_subtotal_minor INTEGER NOT NULL CHECK (converted_subtotal_minor >= 0),
  discount_payment_minor INTEGER NOT NULL DEFAULT 0
                         CHECK (discount_payment_minor >= 0
                                AND discount_payment_minor <= converted_subtotal_minor),
  total_due_minor        INTEGER NOT NULL
                         CHECK (total_due_minor >= 0
                                AND total_due_minor
                                    = converted_subtotal_minor - discount_payment_minor),
  external_ref           TEXT,
  shamcash_sent_confirmed INTEGER NOT NULL DEFAULT 0
                         CHECK (shamcash_sent_confirmed IN (0, 1)),
  receipt_snapshot       TEXT NOT NULL CHECK (length(receipt_snapshot) > 0),
  client_request_id      TEXT NOT NULL UNIQUE,
  actor                  TEXT,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (
    (payment_currency = 'USD'
     AND rate_id IS NULL AND rate_units_per_usd IS NULL)
    OR (payment_currency <> 'USD'
        AND rate_id IS NOT NULL AND rate_units_per_usd IS NOT NULL
        AND length(trim(rate_units_per_usd)) > 0)
  ),
  CHECK (net_usd_cents = subtotal_usd_cents - discount_usd_cents)
);

CREATE INDEX idx_refunds_shift ON refunds (shift_id);
CREATE INDEX idx_refunds_created_at ON refunds (created_at);

-- Settings defaults only; no sample products/categories (C8).
-- Minor digits are NOT seeded: MINOR_DIGITS in shared/types.ts is the
-- single authoritative source (global constraints), so settings cannot
-- drift from the code that converts money.
INSERT INTO settings (key, value) VALUES
  ('timezone', 'Asia/Damascus'),
  ('shop_name_en', 'Barhomnz'),
  ('shop_name_ar', 'برهومنز'),
  ('shop_phone', ''),
  ('shop_address', '');

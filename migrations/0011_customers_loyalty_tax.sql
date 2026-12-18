-- 2.0.0: customers, debt collection, loyalty points and tax snapshots.
--
-- Purely additive: existing sales/refunds keep their values; new columns
-- default to zero/null and `sale_items.net_ex_tax_usd_cents` is backfilled
-- from the existing net line total (legacy rows are untaxed).
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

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
ALTER TABLE sales ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_usd_cents >= 0);
ALTER TABLE sales ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_payment_minor >= 0);
ALTER TABLE sales ADD COLUMN tax_inclusive INTEGER NOT NULL DEFAULT 0 CHECK (tax_inclusive IN (0, 1));
ALTER TABLE sales ADD COLUMN points_earned INTEGER NOT NULL DEFAULT 0 CHECK (points_earned >= 0);
ALTER TABLE sales ADD COLUMN points_redeemed INTEGER NOT NULL DEFAULT 0 CHECK (points_redeemed >= 0);
ALTER TABLE sales ADD COLUMN points_paid_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (points_paid_usd_cents >= 0);
CREATE INDEX idx_sales_customer ON sales(customer_id);

ALTER TABLE sale_items ADD COLUMN tax_rate_bp INTEGER NOT NULL DEFAULT 0
  CHECK (tax_rate_bp BETWEEN 0 AND 10000);
ALTER TABLE sale_items ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_usd_cents >= 0);
ALTER TABLE sale_items ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_payment_minor >= 0);
ALTER TABLE sale_items ADD COLUMN net_ex_tax_usd_cents INTEGER
  CHECK (net_ex_tax_usd_cents IS NULL OR net_ex_tax_usd_cents >= 0);
UPDATE sale_items SET net_ex_tax_usd_cents = net_line_total_usd_cents WHERE net_ex_tax_usd_cents IS NULL;

COMMIT;

PRAGMA foreign_keys = ON;

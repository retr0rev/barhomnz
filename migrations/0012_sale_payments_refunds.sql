-- 2.0.0: split sale payments and refund method/tax/points/credit columns.
--
-- Legacy sales have no sale_payments rows (effective payment is the single
-- legacy payment columns); legacy refunds keep refund_method NULL and use
-- COALESCE(refund_method, payment_method) as their effective method.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE sale_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('cash','shamcash','card','wallet','credit','points')),
  amount_payment_minor INTEGER NOT NULL CHECK (amount_payment_minor >= 0),
  tendered_payment_minor INTEGER CHECK (tendered_payment_minor IS NULL OR tendered_payment_minor >= 0),
  change_payment_minor INTEGER CHECK (change_payment_minor IS NULL OR change_payment_minor >= 0),
  usd_cents INTEGER NOT NULL CHECK (usd_cents >= 0),
  points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  reference TEXT,
  shamcash_receipt_no TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_sale_payments_sale ON sale_payments(sale_id);

ALTER TABLE refunds ADD COLUMN refund_method TEXT
  CHECK (refund_method IS NULL OR refund_method IN ('cash','shamcash','card','wallet','credit'));
ALTER TABLE refunds ADD COLUMN reason_text TEXT;
ALTER TABLE refunds ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_usd_cents >= 0);
ALTER TABLE refunds ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_payment_minor >= 0);
ALTER TABLE refunds ADD COLUMN points_reversed INTEGER NOT NULL DEFAULT 0 CHECK (points_reversed >= 0);
ALTER TABLE refunds ADD COLUMN credit_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_usd_cents >= 0);
ALTER TABLE refund_items ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_usd_cents >= 0);
ALTER TABLE refund_items ADD COLUMN tax_payment_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_payment_minor >= 0);

COMMIT;

PRAGMA foreign_keys = ON;

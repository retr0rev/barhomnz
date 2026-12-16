-- 1.4.0: purchase invoice editing + audit, supplier payments, and partial
-- customer returns (multiple returns per sale with per-line details).
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

/* ---- Purchase edits ------------------------------------------------ */
ALTER TABLE purchases ADD COLUMN updated_at TEXT;
ALTER TABLE purchases ADD COLUMN updated_by TEXT;

CREATE TABLE purchase_edits (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id       INTEGER NOT NULL,
  supplier_id       INTEGER,
  kind              TEXT NOT NULL CHECK (kind IN ('edit', 'delete')),
  before_json       TEXT NOT NULL,
  after_json        TEXT,
  actor             TEXT,
  client_request_id TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX idx_purchase_edits_purchase ON purchase_edits (purchase_id, id);

/* ---- Supplier payments (payment vouchers) -------------------------- */
CREATE TABLE supplier_payments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id       INTEGER NOT NULL REFERENCES suppliers(id),
  purchase_id       INTEGER NOT NULL REFERENCES purchases(id),
  amount_usd_cents  INTEGER NOT NULL CHECK (amount_usd_cents > 0),
  method            TEXT NOT NULL CHECK (method IN ('cash', 'shamcash')),
  reference         TEXT,
  note              TEXT,
  paid_at           TEXT NOT NULL,
  actor             TEXT,
  client_request_id TEXT NOT NULL UNIQUE,
  voided_at         TEXT,
  voided_by         TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX idx_supplier_payments_purchase
  ON supplier_payments (purchase_id, id);
CREATE INDEX idx_supplier_payments_supplier
  ON supplier_payments (supplier_id, paid_at);

/* ---- Returns: multiple refunds per sale + business date ----------- */
CREATE TABLE refunds_new (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id                INTEGER NOT NULL REFERENCES sales(id),
  shift_id               INTEGER NOT NULL REFERENCES shifts(id),
  business_date          TEXT NOT NULL CHECK (length(business_date) = 10),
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
  reason                 TEXT CHECK (
                           reason IS NULL
                           OR reason IN ('defective', 'wrong_item', 'changed_mind', 'other')
                         ),
  note                   TEXT,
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

INSERT INTO refunds_new (
  id, sale_id, shift_id, business_date, subtotal_usd_cents, discount_usd_cents,
  net_usd_cents, payment_method, payment_currency, rate_id, rate_units_per_usd,
  converted_subtotal_minor, discount_payment_minor, total_due_minor,
  external_ref, shamcash_sent_confirmed, reason, note, receipt_snapshot,
  client_request_id, actor, created_at
)
SELECT id, sale_id, shift_id,
       COALESCE(json_extract(receipt_snapshot, '$.businessDate'),
                substr(created_at, 1, 10)),
       subtotal_usd_cents, discount_usd_cents, net_usd_cents, payment_method,
       payment_currency, rate_id, rate_units_per_usd, converted_subtotal_minor,
       discount_payment_minor, total_due_minor, external_ref,
       shamcash_sent_confirmed, NULL, NULL, receipt_snapshot,
       client_request_id, actor, created_at
  FROM refunds;

DROP TABLE refunds;
ALTER TABLE refunds_new RENAME TO refunds;

CREATE INDEX idx_refunds_sale ON refunds (sale_id);
CREATE INDEX idx_refunds_shift ON refunds (shift_id);
CREATE INDEX idx_refunds_business_date ON refunds (business_date);
CREATE INDEX idx_refunds_created_at ON refunds (created_at);

CREATE TABLE refund_items (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  refund_id              INTEGER NOT NULL REFERENCES refunds(id),
  sale_item_id           INTEGER NOT NULL REFERENCES sale_items(id),
  product_id             INTEGER NOT NULL REFERENCES products(id),
  sku                    TEXT NOT NULL,
  name_en                TEXT,
  name_ar                TEXT,
  qty                    INTEGER NOT NULL CHECK (qty > 0),
  unit_price_usd_cents   INTEGER NOT NULL CHECK (unit_price_usd_cents >= 0),
  unit_cost_usd_cents    INTEGER NOT NULL CHECK (unit_cost_usd_cents >= 0),
  refund_usd_cents       INTEGER NOT NULL CHECK (refund_usd_cents >= 0),
  refund_payment_minor   INTEGER NOT NULL CHECK (refund_payment_minor >= 0),
  cost_usd_cents         INTEGER NOT NULL CHECK (cost_usd_cents >= 0),
  restock                INTEGER NOT NULL DEFAULT 1 CHECK (restock IN (0, 1)),
  reason                 TEXT
);

CREATE INDEX idx_refund_items_refund ON refund_items (refund_id);
CREATE INDEX idx_refund_items_sale_item ON refund_items (sale_item_id);

-- Backfill per-line rows for historical full-sale refunds so remaining
-- returnable quantities and profit/top-seller reversals stay correct.
INSERT INTO refund_items (
  refund_id, sale_item_id, product_id, sku, name_en, name_ar, qty,
  unit_price_usd_cents, unit_cost_usd_cents, refund_usd_cents,
  refund_payment_minor, cost_usd_cents, restock, reason
)
SELECT r.id, si.id, si.product_id, si.sku, si.name_en, si.name_ar, si.qty,
       si.unit_price_usd_cents, si.unit_cost_usd_cents,
       si.net_line_total_usd_cents, 0,
       si.qty * si.unit_cost_usd_cents, 1, NULL
  FROM refunds r
  JOIN sale_items si ON si.sale_id = r.sale_id;

/* ---- Default return window (days; 0 = unlimited) ------------------ */
INSERT OR IGNORE INTO settings (key, value) VALUES ('return_window_days', '14');

COMMIT;

PRAGMA foreign_keys = ON;

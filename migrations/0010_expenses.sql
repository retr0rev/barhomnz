-- 1.5.x: drawer expenses (paid from the open shift, deducted from cash
-- expectations and profit, never touching product cost or stock).
--
-- Amounts stay in the currency they were entered in (`amount_minor`, which
-- drives the matching drawer bucket) alongside the USD value derived at the
-- pinned rate (`amount_usd_cents`, used by profit reporting). Rows are
-- voided, never deleted; a void records its own idempotency key.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE expenses (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  shift_id               INTEGER NOT NULL REFERENCES shifts(id),
  business_date          TEXT    NOT NULL,
  category               TEXT    NOT NULL
                         CHECK (category IN ('rent', 'salaries', 'utilities',
                                             'transport', 'maintenance', 'supplies',
                                             'marketing', 'other')),
  note                   TEXT,
  amount_minor           INTEGER NOT NULL CHECK (amount_minor > 0),
  currency               TEXT    NOT NULL CHECK (currency IN ('USD', 'TL', 'SYP')),
  rate_id                INTEGER REFERENCES exchange_rates(id),
  rate_units_per_usd     TEXT,
  amount_usd_cents       INTEGER NOT NULL CHECK (amount_usd_cents > 0),
  payment_method         TEXT    NOT NULL CHECK (payment_method IN ('cash', 'shamcash')),
  actor                  TEXT,
  client_request_id      TEXT    NOT NULL UNIQUE,
  voided_at              TEXT,
  voided_by              TEXT,
  void_reason            TEXT,
  void_client_request_id TEXT    UNIQUE,
  created_at             TEXT    NOT NULL
);

CREATE INDEX idx_expenses_shift ON expenses (shift_id);
CREATE INDEX idx_expenses_date ON expenses (business_date);

COMMIT;

PRAGMA foreign_keys = ON;

-- 3.0.0: cash movements (pay in/out, drop, no-sale) and stocktake sessions.
--
-- Purely additive: new tables only; existing rows are untouched.
-- stocktake_items.expected_qty stores the on-hand snapshot taken when the
-- stocktake is completed so completed variance reports stay stable.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE cash_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shift_id INTEGER NOT NULL REFERENCES shifts(id),
  business_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pay_in','pay_out','drop','no_sale')),
  currency TEXT NOT NULL CHECK (currency IN ('USD','TL','SYP')),
  amount_minor INTEGER NOT NULL DEFAULT 0 CHECK (amount_minor >= 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  note TEXT, actor TEXT,
  client_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK ((kind = 'no_sale' AND amount_minor = 0) OR (kind <> 'no_sale' AND amount_minor > 0))
);
CREATE INDEX idx_cash_movements_shift ON cash_movements(shift_id, id);

CREATE TABLE stocktake_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  status TEXT NOT NULL DEFAULT 'counting' CHECK (status IN ('counting','completed','cancelled')),
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  blind_count INTEGER NOT NULL DEFAULT 1 CHECK (blind_count IN (0,1)),
  note TEXT, created_by TEXT, completed_by TEXT,
  client_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  completed_at TEXT
);

CREATE TABLE stocktake_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES stocktake_sessions(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  counted_qty INTEGER CHECK (counted_qty IS NULL OR counted_qty >= 0),
  expected_qty INTEGER CHECK (expected_qty IS NULL OR expected_qty >= 0),
  note TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (session_id, product_id)
);
CREATE INDEX idx_stocktake_items_session ON stocktake_items(session_id);

COMMIT;

PRAGMA foreign_keys = ON;

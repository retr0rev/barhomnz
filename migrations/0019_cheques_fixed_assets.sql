-- 4.0.0: cheques and fixed assets (with monthly depreciation schedule).
--
-- Purely additive: new tables and indexes only; existing rows are untouched.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE cheques (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cheque_no TEXT NOT NULL CHECK(length(trim(cheque_no)) > 0),
  direction TEXT NOT NULL CHECK (direction IN ('incoming','outgoing')),
  party_type TEXT NOT NULL DEFAULT 'other' CHECK (party_type IN ('customer','supplier','other')),
  party_name TEXT NOT NULL CHECK(length(trim(party_name)) > 0),
  bank_name TEXT,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD','TL','SYP')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents > 0),
  due_date TEXT NOT NULL CHECK (length(due_date) = 10),
  issue_date TEXT CHECK (issue_date IS NULL OR length(issue_date) = 10),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','deposited','cleared','bounced','cancelled')),
  notes TEXT,
  reference TEXT,
  created_by TEXT,
  cleared_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_cheques_due ON cheques(due_date, id);
CREATE INDEX idx_cheques_status ON cheques(status, direction);

CREATE TABLE fixed_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT,
  name_ar TEXT NOT NULL CHECK(length(trim(name_ar)) > 0),
  name_en TEXT NOT NULL CHECK(length(trim(name_en)) > 0),
  category TEXT,
  purchase_date TEXT NOT NULL CHECK(length(purchase_date) = 10),
  cost_usd_cents INTEGER NOT NULL CHECK(cost_usd_cents > 0),
  salvage_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK(salvage_usd_cents >= 0 AND salvage_usd_cents <= cost_usd_cents),
  useful_life_months INTEGER NOT NULL CHECK(useful_life_months > 0 AND useful_life_months <= 1200),
  accumulated_depreciation_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK(accumulated_depreciation_usd_cents >= 0),
  funding_account_id INTEGER NOT NULL REFERENCES accounts(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disposed')),
  notes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_fixed_assets_status ON fixed_assets(status, id);

CREATE TABLE fixed_asset_depreciations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK(length(period) = 7),
  amount_usd_cents INTEGER NOT NULL CHECK(amount_usd_cents > 0),
  journal_entry_id INTEGER REFERENCES journal_entries(id),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (asset_id, period)
);
CREATE INDEX idx_fixed_asset_dep_asset ON fixed_asset_depreciations(asset_id, period);

COMMIT;

PRAGMA foreign_keys = ON;

-- 4.1.0: accounting completeness (item tree parent, group accounts, receipt /
-- payment vouchers, fiscal closings, supplier payment shift link).
--
-- Purely additive: ALTER TABLE ADD COLUMN only, new tables / indexes and new
-- seed rows. Existing system leaf accounts keep their codes; their parent_id
-- is pointed at the new standard group header accounts (only where NULL).
-- The group header seed uses INSERT OR IGNORE on code so re-running the seed
-- never duplicates or overwrites manual edits.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

/* ---- Categories tree (Part 3) ------------------------------------- */
ALTER TABLE categories ADD COLUMN parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;
CREATE INDEX idx_categories_parent ON categories(parent_id);

/* ---- Chart of accounts hierarchy (Part 3) ------------------------- */
ALTER TABLE accounts ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0 CHECK (is_group IN (0,1));

INSERT OR IGNORE INTO accounts (code, name_ar, name_en, type, is_group, system_key, is_system, active) VALUES
  ('1',  'الأصول',              'Assets',                  'asset',     1, NULL, 1, 1),
  ('11', 'الأصول المتداولة',    'Current assets',          'asset',     1, NULL, 1, 1),
  ('13', 'الأصول الثابتة',      'Fixed assets',            'asset',     1, NULL, 1, 1),
  ('2',  'الخصوم',              'Liabilities',             'liability', 1, NULL, 1, 1),
  ('21', 'الخصوم المتداولة',    'Current liabilities',     'liability', 1, NULL, 1, 1),
  ('3',  'حقوق الملكية',        'Equity',                  'equity',    1, NULL, 1, 1),
  ('4',  'الإيرادات',           'Revenue',                 'revenue',   1, NULL, 1, 1),
  ('5',  'المصروفات',           'Expenses',                'expense',   1, NULL, 1, 1),
  ('50', 'تكلفة المبيعات',      'Cost of sales',           'expense',   1, NULL, 1, 1),
  ('51', 'مصروفات تشغيلية',     'Operating expenses',      'expense',   1, NULL, 1, 1),
  ('52', 'تسويات وإهلاك',       'Adjustments & depreciation', 'expense', 1, NULL, 1, 1);

-- Group hierarchy: subgroups under their class root.
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '1')
 WHERE code IN ('11', '13') AND parent_id IS NULL;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '2')
 WHERE code = '21' AND parent_id IS NULL;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '5')
 WHERE code IN ('50', '51', '52') AND parent_id IS NULL;

-- Existing system leaf accounts (only where parent_id IS NULL).
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '11')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code GLOB '[0-9][0-9][0-9][0-9]'
   AND CAST(code AS INTEGER) BETWEEN 1000 AND 1290;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '13')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code IN ('1300', '1390');
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '21')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code GLOB '[0-9][0-9][0-9][0-9]'
   AND CAST(code AS INTEGER) BETWEEN 2100 AND 2490;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '3')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code GLOB '[0-9][0-9][0-9][0-9]'
   AND CAST(code AS INTEGER) BETWEEN 3100 AND 3990;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '4')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code GLOB '[0-9][0-9][0-9][0-9]'
   AND CAST(code AS INTEGER) BETWEEN 4000 AND 4990;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '50')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code = '5000';
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '51')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code GLOB '[0-9][0-9][0-9][0-9]'
   AND CAST(code AS INTEGER) BETWEEN 5100 AND 5170;
UPDATE accounts
   SET parent_id = (SELECT id FROM accounts WHERE code = '52')
 WHERE parent_id IS NULL AND is_system = 1 AND is_group = 0
   AND code GLOB '[0-9][0-9][0-9][0-9]'
   AND CAST(code AS INTEGER) BETWEEN 5180 AND 5200;

/* ---- Receipt / payment vouchers (Part 4) -------------------------- */
CREATE TABLE vouchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voucher_no TEXT NOT NULL UNIQUE CHECK (length(trim(voucher_no)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('receipt','payment')),
  voucher_date TEXT NOT NULL CHECK (length(voucher_date) = 10),
  party_type TEXT CHECK (party_type IS NULL OR party_type IN ('customer','supplier','other')),
  party_id INTEGER,
  party_name TEXT,
  contra_account_id INTEGER NOT NULL REFERENCES accounts(id),
  method TEXT NOT NULL CHECK (method IN ('cash','shamcash','card','wallet')),
  currency TEXT NOT NULL CHECK (currency IN ('USD','SYP')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  rate_id INTEGER REFERENCES exchange_rates(id),
  rate_units_per_usd TEXT,
  amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents > 0),
  shift_id INTEGER REFERENCES shifts(id),
  reference TEXT,
  description TEXT NOT NULL CHECK (length(trim(description)) > 0),
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed')),
  reversal_entry_id INTEGER REFERENCES journal_entries(id),
  reversed_by TEXT,
  reversed_at TEXT,
  client_request_id TEXT UNIQUE,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (
    (currency = 'USD' AND rate_id IS NULL AND rate_units_per_usd IS NULL)
    OR (currency = 'SYP' AND rate_id IS NOT NULL AND rate_units_per_usd IS NOT NULL)
  )
);
CREATE INDEX idx_vouchers_shift ON vouchers(shift_id);
CREATE INDEX idx_vouchers_kind_date ON vouchers(kind, voucher_date);
CREATE INDEX idx_vouchers_party ON vouchers(party_type, party_id);

/* ---- Fiscal-year closings (Part 6) -------------------------------- */
CREATE TABLE fiscal_closings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 1900 AND 9999),
  from_date TEXT NOT NULL CHECK (length(from_date) = 10),
  to_date TEXT NOT NULL CHECK (length(to_date) = 10),
  entry_id INTEGER NOT NULL UNIQUE REFERENCES journal_entries(id),
  net_income_usd_cents INTEGER NOT NULL,
  revenue_total_usd_cents INTEGER NOT NULL,
  expense_total_usd_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed')),
  reversal_entry_id INTEGER REFERENCES journal_entries(id),
  reversed_by TEXT,
  reversed_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  client_request_id TEXT UNIQUE
);
CREATE UNIQUE INDEX idx_fiscal_closings_active_year
  ON fiscal_closings(fiscal_year) WHERE status = 'active';
CREATE INDEX idx_fiscal_closings_year ON fiscal_closings(fiscal_year, id);

/* ---- Supplier payments drawer linkage (Corrections) --------------- */
ALTER TABLE supplier_payments ADD COLUMN shift_id INTEGER REFERENCES shifts(id);
CREATE INDEX idx_supplier_payments_shift ON supplier_payments(shift_id);

COMMIT;

PRAGMA foreign_keys = ON;

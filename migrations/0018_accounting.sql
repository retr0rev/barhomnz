-- 4.0.0: accounting core (chart of accounts, journal entries and lines)
-- Plus 31 system accounts (see the seed list below; every row is is_system=1,
-- active=1 with a unique code and system_key).
--
-- Purely additive: new tables, indexes and seed rows only; existing rows are
-- untouched. System accounts are seeded with INSERT OR IGNORE so re-running
-- the seed never duplicates or overwrites manual edits to names/notes.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL CHECK(length(trim(code)) > 0),
  name_ar TEXT NOT NULL CHECK(length(trim(name_ar)) > 0),
  name_en TEXT NOT NULL CHECK(length(trim(name_en)) > 0),
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  parent_id INTEGER REFERENCES accounts(id),
  system_key TEXT,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX idx_accounts_code_nocase ON accounts(code COLLATE NOCASE);
CREATE UNIQUE INDEX idx_accounts_system_key ON accounts(system_key) WHERE system_key IS NOT NULL;
CREATE INDEX idx_accounts_parent ON accounts(parent_id);
CREATE INDEX idx_accounts_type ON accounts(type);

CREATE TABLE journal_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_no TEXT NOT NULL UNIQUE,
  entry_date TEXT NOT NULL CHECK(length(entry_date) = 10),
  description TEXT NOT NULL CHECK(length(trim(description)) > 0),
  note TEXT,
  source_type TEXT,
  source_id INTEGER,
  source_ref TEXT,
  reverses_entry_id INTEGER REFERENCES journal_entries(id),
  voided_by_entry_id INTEGER REFERENCES journal_entries(id),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_journal_entries_date ON journal_entries(entry_date, id);
CREATE INDEX idx_journal_entries_source ON journal_entries(source_type, source_id);
CREATE UNIQUE INDEX idx_journal_entries_active_source
  ON journal_entries(source_type, source_id)
  WHERE source_type IS NOT NULL AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL;

CREATE TABLE journal_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  debit_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_usd_cents >= 0),
  credit_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_usd_cents >= 0),
  memo TEXT,
  party_type TEXT CHECK (party_type IS NULL OR party_type IN ('customer','supplier','other')),
  party_id INTEGER,
  party_name TEXT,
  currency TEXT CHECK (currency IS NULL OR currency IN ('USD','TL','SYP')),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor >= 0),
  CHECK ((debit_usd_cents > 0 AND credit_usd_cents = 0) OR (credit_usd_cents > 0 AND debit_usd_cents = 0))
);
CREATE INDEX idx_journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX idx_journal_lines_account ON journal_lines(account_id, entry_id);
CREATE INDEX idx_journal_lines_party ON journal_lines(party_type, party_name);

INSERT OR IGNORE INTO accounts (code, name_ar, name_en, type, system_key, is_system, active) VALUES
  ('1000', 'النقدية بالدرج', 'Cash on hand', 'asset', 'cash', 1, 1),
  ('1010', 'شام كاش', 'ShamCash wallet', 'asset', 'shamcash', 1, 1),
  ('1020', 'البنك والبطاقات', 'Bank & cards', 'asset', 'bank', 1, 1),
  ('1030', 'المحافظ الإلكترونية', 'E-wallets', 'asset', 'wallet', 1, 1),
  ('1040', 'الخزنة', 'Safe', 'asset', 'safe', 1, 1),
  ('1100', 'الذمم المدينة (العملاء)', 'Accounts receivable', 'asset', 'ar', 1, 1),
  ('1200', 'المخزون', 'Inventory', 'asset', 'inventory', 1, 1),
  ('1300', 'الأصول الثابتة', 'Fixed assets', 'asset', 'fixed_assets', 1, 1),
  ('1390', 'مجمع إهلاك الأصول الثابتة', 'Accumulated depreciation', 'asset', 'accum_depreciation', 1, 1),
  ('2100', 'الذمم الدائنة (الموردون)', 'Accounts payable', 'liability', 'ap', 1, 1),
  ('2200', 'ضريبة المبيعات المستحقة', 'Sales tax payable', 'liability', 'tax_payable', 1, 1),
  ('2300', 'تكاليف ومستحقات أخرى', 'Accrued liabilities', 'liability', 'accrued_liabilities', 1, 1),
  ('2400', 'أرصدة العملاء', 'Store credit', 'liability', 'store_credit', 1, 1),
  ('3100', 'رأس المال', 'Capital', 'equity', 'capital', 1, 1),
  ('3200', 'الأرباح المحتجزة', 'Retained earnings', 'equity', 'retained_earnings', 1, 1),
  ('3300', 'جاري المالك', 'Owner current account', 'equity', 'owner_current', 1, 1),
  ('3900', 'الأرصدة الافتتاحية', 'Opening balance equity', 'equity', 'opening_equity', 1, 1),
  ('4000', 'إيرادات المبيعات', 'Sales revenue', 'revenue', 'sales_revenue', 1, 1),
  ('4010', 'مرتجعات المبيعات', 'Sales returns', 'revenue', 'sales_returns', 1, 1),
  ('4020', 'خصومات المبيعات', 'Sales discounts', 'revenue', 'sales_discounts', 1, 1),
  ('4900', 'إيرادات أخرى', 'Other income', 'revenue', 'other_income', 1, 1),
  ('5000', 'تكلفة المبيعات', 'Cost of goods sold', 'expense', 'cogs', 1, 1),
  ('5100', 'إيجار', 'Rent expense', 'expense', 'exp_rent', 1, 1),
  ('5110', 'رواتب وأجور', 'Salaries & wages', 'expense', 'exp_salaries', 1, 1),
  ('5120', 'كهرباء وماء', 'Utilities', 'expense', 'exp_utilities', 1, 1),
  ('5130', 'نقل وشحن', 'Transport & delivery', 'expense', 'exp_transport', 1, 1),
  ('5140', 'صيانة وإصلاحات', 'Maintenance & repairs', 'expense', 'exp_maintenance', 1, 1),
  ('5150', 'مستلزمات ونظافة', 'Supplies & cleaning', 'expense', 'exp_supplies', 1, 1),
  ('5160', 'تسويق وإعلان', 'Marketing & advertising', 'expense', 'exp_marketing', 1, 1),
  ('5170', 'مصروفات متنوعة', 'Other expenses', 'expense', 'exp_other', 1, 1),
  ('5180', 'فروقات وتسويات المخزون', 'Inventory adjustments', 'expense', 'inventory_adjustments', 1, 1),
  ('5190', 'إهلاك الأصول الثابتة', 'Depreciation expense', 'expense', 'depreciation_expense', 1, 1),
  ('5200', 'عجز وزيادة الصندوق', 'Cash over & short', 'expense', 'cash_over_short', 1, 1);

COMMIT;

PRAGMA foreign_keys = ON;

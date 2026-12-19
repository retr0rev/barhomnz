-- 5.0.0: advanced accounting suite — aging/credit terms & limits, purchase tax,
-- bank reconciliation, warehouses, cost centers, budgets, payroll and
-- scheduled-backup settings. Purely additive: ALTER TABLE ADD COLUMN, new
-- tables/indexes and seed rows only; existing rows are untouched.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

/* ---- 1. Aging: payment terms & credit limits ----------------------- */
ALTER TABLE customers ADD COLUMN credit_limit_usd_cents INTEGER
  CHECK (credit_limit_usd_cents IS NULL OR credit_limit_usd_cents >= 0);
ALTER TABLE customers ADD COLUMN payment_term_days INTEGER NOT NULL DEFAULT 0
  CHECK (payment_term_days >= 0 AND payment_term_days <= 365);
ALTER TABLE suppliers ADD COLUMN payment_term_days INTEGER NOT NULL DEFAULT 0
  CHECK (payment_term_days >= 0 AND payment_term_days <= 365);

/* ---- 2. Purchase tax (input VAT) ----------------------------------- */
ALTER TABLE purchases ADD COLUMN tax_rate_bp INTEGER NOT NULL DEFAULT 0
  CHECK (tax_rate_bp BETWEEN 0 AND 10000);
ALTER TABLE purchases ADD COLUMN tax_usd_cents INTEGER NOT NULL DEFAULT 0
  CHECK (tax_usd_cents >= 0);

INSERT OR IGNORE INTO accounts
  (code, name_ar, name_en, type, parent_id, system_key, is_system, active, is_group)
VALUES
  ('1150', 'ضريبة القيمة المضافة - مشتريات', 'Input VAT receivable', 'asset',
   (SELECT id FROM accounts WHERE code = '11'), 'tax_receivable', 1, 1, 0);

/* ---- 3. Bank reconciliation ---------------------------------------- */
CREATE TABLE bank_reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  statement_date TEXT NOT NULL CHECK (length(statement_date) = 10),
  statement_balance_usd_cents INTEGER NOT NULL,
  book_balance_usd_cents INTEGER NOT NULL DEFAULT 0,
  cleared_balance_usd_cents INTEGER NOT NULL DEFAULT 0,
  difference_usd_cents INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_by TEXT,
  client_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_bank_reconciliations_account
  ON bank_reconciliations(account_id, statement_date DESC, id DESC);

CREATE TABLE bank_reconciliation_lines (
  reconciliation_id INTEGER NOT NULL
    REFERENCES bank_reconciliations(id) ON DELETE CASCADE,
  journal_line_id INTEGER NOT NULL
    REFERENCES journal_lines(id) ON DELETE CASCADE,
  PRIMARY KEY (reconciliation_id, journal_line_id)
);
CREATE INDEX idx_bank_reconciliation_lines_line
  ON bank_reconciliation_lines(journal_line_id);

/* ---- 4. Warehouses & transfers ------------------------------------- */
CREATE TABLE warehouses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL CHECK (length(trim(code)) > 0),
  name_ar TEXT NOT NULL CHECK (length(trim(name_ar)) > 0),
  name_en TEXT NOT NULL CHECK (length(trim(name_en)) > 0),
  address TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX idx_warehouses_code_nocase ON warehouses(code COLLATE NOCASE);
CREATE UNIQUE INDEX idx_warehouses_default ON warehouses(is_default) WHERE is_default = 1;

INSERT OR IGNORE INTO warehouses (code, name_ar, name_en, is_default, active)
VALUES ('MAIN', 'المستودع الرئيسي', 'Main warehouse', 1, 1);

-- Non-default warehouse allocations. The default warehouse balance is the
-- residual: products.on_hand − Σ(non-default warehouse_stock.qty).
CREATE TABLE warehouse_stock (
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (product_id, warehouse_id)
);
CREATE INDEX idx_warehouse_stock_warehouse ON warehouse_stock(warehouse_id);

CREATE TABLE warehouse_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_no TEXT NOT NULL UNIQUE,
  transfer_date TEXT NOT NULL CHECK (length(transfer_date) = 10),
  from_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  to_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  note TEXT,
  actor TEXT,
  client_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (from_warehouse_id <> to_warehouse_id)
);
CREATE INDEX idx_warehouse_transfers_date
  ON warehouse_transfers(transfer_date DESC, id DESC);

CREATE TABLE warehouse_transfer_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL REFERENCES warehouse_transfers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  UNIQUE (transfer_id, product_id)
);

/* ---- 5. Cost centers ----------------------------------------------- */
CREATE TABLE cost_centers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL CHECK (length(trim(code)) > 0),
  name_ar TEXT NOT NULL CHECK (length(trim(name_ar)) > 0),
  name_en TEXT NOT NULL CHECK (length(trim(name_en)) > 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX idx_cost_centers_code_nocase ON cost_centers(code COLLATE NOCASE);

ALTER TABLE journal_lines ADD COLUMN cost_center_id INTEGER
  REFERENCES cost_centers(id) ON DELETE SET NULL;
CREATE INDEX idx_journal_lines_cost_center ON journal_lines(cost_center_id);

ALTER TABLE vouchers ADD COLUMN cost_center_id INTEGER
  REFERENCES cost_centers(id) ON DELETE SET NULL;
CREATE INDEX idx_vouchers_cost_center ON vouchers(cost_center_id);

/* ---- 6. Budgets ---------------------------------------------------- */
CREATE TABLE budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 1900 AND 9999),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (fiscal_year, name)
);
CREATE INDEX idx_budgets_year ON budgets(fiscal_year, id);

CREATE TABLE budget_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  budget_id INTEGER NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  amount_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_usd_cents >= 0),
  UNIQUE (budget_id, account_id)
);
CREATE INDEX idx_budget_lines_budget ON budget_lines(budget_id);

/* ---- 7. Payroll ---------------------------------------------------- */
CREATE TABLE employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  position TEXT,
  phone TEXT,
  hire_date TEXT CHECK (hire_date IS NULL OR length(hire_date) = 10),
  base_salary_usd_cents INTEGER NOT NULL CHECK (base_salary_usd_cents >= 0),
  allowances_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (allowances_usd_cents >= 0),
  deductions_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (deductions_usd_cents >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_employees_active ON employees(active, name);

CREATE TABLE payroll_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_no TEXT NOT NULL UNIQUE,
  period TEXT NOT NULL CHECK (length(period) = 7),
  pay_date TEXT NOT NULL CHECK (length(pay_date) = 10),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'posted', 'reversed')),
  gross_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (gross_usd_cents >= 0),
  deductions_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (deductions_usd_cents >= 0),
  net_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (net_usd_cents >= 0),
  payment_method TEXT NOT NULL DEFAULT 'cash'
    CHECK (payment_method IN ('cash', 'shamcash', 'card', 'wallet')),
  shift_id INTEGER REFERENCES shifts(id),
  journal_entry_id INTEGER REFERENCES journal_entries(id),
  reversal_entry_id INTEGER REFERENCES journal_entries(id),
  note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  reversed_by TEXT,
  reversed_at TEXT,
  client_request_id TEXT UNIQUE
);
CREATE UNIQUE INDEX idx_payroll_runs_active_period
  ON payroll_runs(period) WHERE status <> 'reversed';
CREATE INDEX idx_payroll_runs_pay_date ON payroll_runs(pay_date DESC, id DESC);

CREATE TABLE payroll_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  employee_name TEXT NOT NULL,
  position TEXT,
  base_salary_usd_cents INTEGER NOT NULL CHECK (base_salary_usd_cents >= 0),
  allowances_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (allowances_usd_cents >= 0),
  deductions_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (deductions_usd_cents >= 0),
  net_usd_cents INTEGER NOT NULL CHECK (net_usd_cents >= 0),
  UNIQUE (run_id, employee_id)
);
CREATE INDEX idx_payroll_items_run ON payroll_items(run_id);

/* ---- 8. Scheduled backup settings ---------------------------------- */
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('backup_auto_enabled', '0'),
  ('backup_auto_interval_hours', '24'),
  ('backup_auto_keep', '7'),
  ('backup_extra_dir', ''),
  ('backup_auto_last_at', '');

COMMIT;

PRAGMA foreign_keys = ON;

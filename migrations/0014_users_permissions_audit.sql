-- 3.0.0: multi-user roles/permissions and audit log + v3 settings defaults.
--
-- Purely additive: existing users become active owners with no discount
-- limit and no approval PIN; existing rows are untouched. All new settings
-- keys are seeded with INSERT OR IGNORE so values already saved survive.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','manager','cashier','stockkeeper'));
ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1));
ALTER TABLE users ADD COLUMN max_discount_percent INTEGER NOT NULL DEFAULT 0 CHECK (max_discount_percent >= 0 AND max_discount_percent <= 100);
ALTER TABLE users ADD COLUMN approval_pin_hash TEXT;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER, username TEXT, role TEXT,
  action TEXT NOT NULL,
  entity_type TEXT, entity_id TEXT, summary TEXT,
  before_json TEXT, after_json TEXT, metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_audit_log_created ON audit_log(created_at DESC, id DESC);
CREATE INDEX idx_audit_log_entity ON audit_log(entity_type, entity_id);
CREATE INDEX idx_audit_log_action ON audit_log(action);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('printer_enabled', '0'),
  ('printer_connection', 'network'),
  ('printer_host', ''),
  ('printer_port', '9100'),
  ('printer_name', ''),
  ('printer_encoding', 'cp1256'),
  ('printer_codepage', '22'),
  ('printer_cols', '42'),
  ('auto_print_receipt', '0'),
  ('auto_open_drawer', '0'),
  ('print_copies', '1'),
  ('receipt_show_qr', '1'),
  ('label_width_mm', '40'),
  ('label_height_mm', '30'),
  ('blind_shift_close', '0'),
  ('cash_denom_usd', '10000,5000,2000,1000,500,100,50,25,10,5,1'),
  ('cash_denom_tl', '20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1'),
  ('cash_denom_syp', '500000,100000,50000,20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1'),
  ('reorder_lead_days', '7'),
  ('reorder_cover_days', '14'),
  ('dead_stock_days', '60'),
  ('rounding_step_tl', '0'),
  ('rounding_step_syp', '0'),
  ('label_show_cost', '0');

COMMIT;

PRAGMA foreign_keys = ON;

-- Data-safety defaults (v5.1.2)
-- Daily automatic backups are on out of the box, shifting closes snapshot
-- the database, and the scheduler records when the newest backup was last
-- integrity-verified. Existing installations that had the feature seeded as
-- '0' are opted in as well because the owner asked for verified backups.
UPDATE settings SET value = '1' WHERE key = 'backup_auto_enabled' AND value = '0';
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('backup_auto_enabled', '1'),
  ('backup_on_shift_close', '1'),
  ('backup_last_verified_at', ''),
  ('backup_last_verified_file', ''),
  ('backup_shift_last_at', '');

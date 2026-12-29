-- Migration 0024: Update default Syrian Pound cash denominations to the
-- redenominated (new) Syrian Pound notes: 500, 200, 100, 50, 25, 10, 5.
-- Only updates existing installs that still hold the legacy v3 default so
-- any shop-customized denomination list is preserved intact.

INSERT OR IGNORE INTO settings (key, value)
VALUES ('cash_denom_syp', '500,200,100,50,25,10,5');

UPDATE settings
   SET value = '500,200,100,50,25,10,5'
 WHERE key = 'cash_denom_syp'
   AND value = '500000,100000,50000,20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1';

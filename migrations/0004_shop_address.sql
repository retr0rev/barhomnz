-- Seed the shop's Arabic address so a freshly installed app prints a
-- complete receipt instead of a blank address line.
--
-- Insert only when the key is absent, and fill only when the stored value
-- is blank — an owner who has already typed an address is never
-- overwritten by a later app update.

INSERT INTO settings (key, value)
SELECT 'shop_address_ar', 'إدلب، عبارة البلور'
 WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'shop_address_ar');

UPDATE settings
   SET value = 'إدلب، عبارة البلور'
 WHERE key = 'shop_address_ar'
   AND trim(value) = '';

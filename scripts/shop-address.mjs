/**
 * Read (or set) the shop address stored in the running app's SQLite database.
 *
 *   node scripts/shop-address.mjs
 *   node scripts/shop-address.mjs "إدلب، عبارة البلور"
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const dbPath = join(process.env.APPDATA ?? '', 'com.barhomnz.pos', 'barhomnz.db');
if (!existsSync(dbPath)) {
  console.error('database not found:', dbPath);
  process.exit(1);
}

const next = process.argv[2];
const db = new DatabaseSync(dbPath);

const keys = db
  .prepare("SELECT key, value FROM settings WHERE key LIKE '%shop%' OR key LIKE '%address%'")
  .all();
console.log(`db: ${dbPath}`);
for (const row of keys) {
  console.log(`  ${row.key} = ${row.value}`);
}

if (next !== undefined) {
  const now = new Date().toISOString();
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  // The settings UI edits shop_address_ar / _en; older databases carry a
  // bare `shop_address` key, so keep it in step.
  for (const key of ['shop_address_ar', 'shop_address']) {
    upsert.run(key, next);
    console.log(`set ${key}`);
  }
  console.log('\nafter:');
  for (const row of db
    .prepare("SELECT key, value FROM settings WHERE key LIKE '%shop%' OR key LIKE '%address%'")
    .all()) {
    console.log(`  ${row.key} = ${row.value}`);
  }
}

db.close();

-- 1.3.1: widen product units (box -> dozen, add pack and kg) and add an
-- optional reference weight. SQLite cannot alter the unit CHECK in place,
-- so the products table is rebuilt; existing rows keep their ids and every
-- `box` unit becomes `dozen`.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

CREATE TABLE products_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  sku               TEXT NOT NULL,
  name_en           TEXT,
  name_ar           TEXT,
  category_id       INTEGER REFERENCES categories(id),
  cost_usd_cents    INTEGER NOT NULL CHECK (cost_usd_cents >= 0),
  on_hand           INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  bin_label         TEXT,
  reorder_point     INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  unit              TEXT NOT NULL DEFAULT 'piece'
                    CHECK (unit IN ('piece', 'dozen', 'set', 'pack', 'kg')),
  weight_grams      INTEGER CHECK (weight_grams IS NULL OR weight_grams >= 0),
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (
    length(trim(coalesce(name_en, ''))) > 0
    OR length(trim(coalesce(name_ar, ''))) > 0
  )
);

INSERT INTO products_new (
  id, sku, name_en, name_ar, category_id, cost_usd_cents, on_hand,
  bin_label, reorder_point, unit, weight_grams, active, created_at, updated_at
)
SELECT id, sku, name_en, name_ar, category_id, cost_usd_cents, on_hand,
       bin_label, reorder_point,
       CASE WHEN unit = 'box' THEN 'dozen' ELSE unit END,
       NULL, active, created_at, updated_at
  FROM products;

DROP TABLE products;
ALTER TABLE products_new RENAME TO products;

CREATE UNIQUE INDEX idx_products_sku_nocase
  ON products (sku COLLATE NOCASE);
CREATE INDEX idx_products_category ON products (category_id);
CREATE INDEX idx_products_bin ON products (bin_label);

COMMIT;

PRAGMA foreign_keys = ON;

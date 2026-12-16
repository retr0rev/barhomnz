-- 1.5.0: multi-unit conversions.
--
-- Every product gets a base unit: piece for count products, kg for products
-- whose unit is kg. Secondary unit factors live in product_units (relative to
-- the base unit); global defaults live in settings for new products. Existing
-- stock and cost are converted to the base unit, while sale_items keeps the
-- entered unit/qty plus base_qty for stock/COGS.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

/* ---- Global default unit factors (used for new products) ----------- */
INSERT OR IGNORE INTO settings (key, value) VALUES ('unit_factor_dozen', '12');
INSERT OR IGNORE INTO settings (key, value) VALUES ('unit_factor_set', '1');
INSERT OR IGNORE INTO settings (key, value) VALUES ('unit_factor_pack', '1');
INSERT OR IGNORE INTO settings (key, value) VALUES ('unit_factor_carton', '1');

/* ---- Products: explicit base unit ---------------------------------- */
ALTER TABLE products ADD COLUMN base_unit TEXT NOT NULL DEFAULT 'piece'
  CHECK (base_unit IN ('piece', 'kg'));

UPDATE products SET base_unit = 'kg' WHERE unit = 'kg';

/* ---- Per-product conversion factors (relative to base_unit) -------- */
CREATE TABLE product_units (
  product_id INTEGER NOT NULL REFERENCES products(id),
  unit       TEXT NOT NULL
             CHECK (unit IN ('piece', 'dozen', 'set', 'pack', 'kg', 'carton')),
  factor     INTEGER NOT NULL CHECK (factor > 0),
  PRIMARY KEY (product_id, unit)
);

INSERT INTO product_units (product_id, unit, factor)
SELECT p.id, u.unit,
       COALESCE((SELECT CAST(s.value AS INTEGER)
                   FROM settings s
                  WHERE s.key = 'unit_factor_' || u.unit), 1)
  FROM products p
  CROSS JOIN (
    SELECT 'dozen' AS unit
    UNION ALL SELECT 'set'
    UNION ALL SELECT 'pack'
    UNION ALL SELECT 'carton'
  ) u
 WHERE p.base_unit = 'piece';

/* ---- Convert existing stock and cost to base units ----------------- */
UPDATE products
   SET on_hand = on_hand * COALESCE(
         (SELECT CAST(s.value AS INTEGER)
            FROM settings s
           WHERE s.key = 'unit_factor_' || products.unit), 1)
 WHERE base_unit = 'piece' AND unit <> 'piece';

UPDATE products
   SET cost_usd_cents = CAST(
         (cost_usd_cents + COALESCE(
            (SELECT CAST(s.value AS INTEGER)
               FROM settings s
              WHERE s.key = 'unit_factor_' || products.unit), 1) - 1)
         / COALESCE(
            (SELECT CAST(s.value AS INTEGER)
               FROM settings s
              WHERE s.key = 'unit_factor_' || products.unit), 1)
         AS INTEGER)
 WHERE base_unit = 'piece' AND unit <> 'piece' AND cost_usd_cents > 0;

/* ---- Purchases: add entered unit metadata and base quantity -------- */
ALTER TABLE purchase_items ADD COLUMN unit TEXT NOT NULL DEFAULT 'piece'
  CHECK (unit IN ('piece', 'dozen', 'set', 'pack', 'kg', 'carton'));
ALTER TABLE purchase_items ADD COLUMN unit_factor INTEGER NOT NULL DEFAULT 1
  CHECK (unit_factor > 0);
ALTER TABLE purchase_items ADD COLUMN base_qty INTEGER NOT NULL DEFAULT 0;

-- Existing purchase lines were entered in the product's old unit.
UPDATE purchase_items
   SET unit = COALESCE(
         (SELECT p.unit FROM products p WHERE p.id = purchase_items.product_id),
         'piece');

UPDATE purchase_items
   SET unit_factor = COALESCE(
         (SELECT CAST(s.value AS INTEGER)
            FROM settings s
           WHERE s.key = 'unit_factor_' || purchase_items.unit), 1);

UPDATE purchase_items SET base_qty = qty * unit_factor;

/* ---- Sale items: rebuild with entered unit, factor and base_qty ---- */
CREATE TABLE sale_items_new (
  id                           INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id                      INTEGER NOT NULL REFERENCES sales(id),
  product_id                   INTEGER NOT NULL REFERENCES products(id),
  sku                          TEXT NOT NULL,
  name_en                      TEXT,
  name_ar                      TEXT,
  unit                         TEXT NOT NULL DEFAULT 'piece'
                               CHECK (unit IN ('piece', 'dozen', 'set', 'pack', 'kg', 'carton')),
  unit_factor                  INTEGER NOT NULL DEFAULT 1 CHECK (unit_factor > 0),
  qty                          INTEGER NOT NULL CHECK (qty > 0),
  base_qty                     INTEGER NOT NULL
                               CHECK (base_qty > 0 AND base_qty = qty * unit_factor),
  unit_price_usd_cents         INTEGER NOT NULL CHECK (unit_price_usd_cents >= 0),
  unit_price_minor             INTEGER CHECK (unit_price_minor IS NULL OR unit_price_minor >= 0),
  line_total_minor             INTEGER
                               CHECK (line_total_minor IS NULL
                                      OR (line_total_minor >= 0
                                          AND line_total_minor = qty * unit_price_minor)),
  net_line_total_minor         INTEGER
                               CHECK (net_line_total_minor IS NULL OR net_line_total_minor >= 0),
  unit_cost_usd_cents          INTEGER NOT NULL CHECK (unit_cost_usd_cents >= 0),
  gross_line_total_usd_cents   INTEGER NOT NULL
                               CHECK (gross_line_total_usd_cents >= 0),
  allocated_discount_usd_cents INTEGER NOT NULL DEFAULT 0
                               CHECK (allocated_discount_usd_cents >= 0
                                      AND allocated_discount_usd_cents
                                          <= gross_line_total_usd_cents),
  net_line_total_usd_cents     INTEGER NOT NULL
                               CHECK (net_line_total_usd_cents
                                      = gross_line_total_usd_cents
                                        - allocated_discount_usd_cents),
  profit_usd_cents             INTEGER NOT NULL
                               CHECK (profit_usd_cents
                                      = net_line_total_usd_cents
                                        - base_qty * unit_cost_usd_cents)
);

-- Historical sale rows keep their exact financial values: qty, price, cost
-- and profit are preserved and treated as base-unit rows (factor 1).
INSERT INTO sale_items_new (
  id, sale_id, product_id, sku, name_en, name_ar,
  unit, unit_factor, qty, base_qty,
  unit_price_usd_cents, unit_price_minor, line_total_minor, net_line_total_minor,
  unit_cost_usd_cents,
  gross_line_total_usd_cents, allocated_discount_usd_cents,
  net_line_total_usd_cents, profit_usd_cents
)
SELECT id, sale_id, product_id, sku, name_en, name_ar,
       'piece', 1, qty, qty,
       unit_price_usd_cents, NULL, NULL, NULL,
       unit_cost_usd_cents,
       gross_line_total_usd_cents, allocated_discount_usd_cents,
       net_line_total_usd_cents, profit_usd_cents
  FROM sale_items;

-- Legacy USD sales: payment-currency minor units equal USD cents.
UPDATE sale_items_new
   SET unit_price_minor = unit_price_usd_cents,
       line_total_minor = gross_line_total_usd_cents,
       net_line_total_minor = net_line_total_usd_cents
 WHERE EXISTS (
   SELECT 1 FROM sales s
    WHERE s.id = sale_items_new.sale_id AND s.payment_currency = 'USD'
 );

DROP TABLE sale_items;
ALTER TABLE sale_items_new RENAME TO sale_items;

CREATE INDEX idx_sale_items_sale ON sale_items (sale_id);
CREATE INDEX idx_sale_items_product ON sale_items (product_id);

COMMIT;

PRAGMA foreign_keys = ON;

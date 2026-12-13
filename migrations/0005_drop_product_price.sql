-- 1.3: the sale price is no longer a product attribute.
--
-- Every ticket line carries a manually entered USD price, validated
-- server-side to be strictly above the product's cost (رأس المال).
-- Cost stays on the product as the reference; history keeps its own
-- price snapshots in sale_items, so nothing needs to be backfilled.
ALTER TABLE products DROP COLUMN price_usd_cents;

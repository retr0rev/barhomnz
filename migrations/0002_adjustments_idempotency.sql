-- Task 7 hardening (review I2): idempotency key on stock adjustments.
--
-- Every financial/stock POST carries a unique `client_request_id`
-- (spec §6); `inventory_movements` gains the same column so a replayed
-- `POST /api/products/:id/adjust` can return the original result instead
-- of double-posting stock. Partial unique index: legacy rows (sales,
-- purchases, opening stock) leave the column NULL and are unconstrained.
ALTER TABLE inventory_movements ADD COLUMN client_request_id TEXT;

CREATE UNIQUE INDEX idx_inventory_movements_client_request
  ON inventory_movements (client_request_id)
  WHERE client_request_id IS NOT NULL;

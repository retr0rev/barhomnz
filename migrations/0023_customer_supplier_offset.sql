-- Customer <-> Supplier contra-offset support.
-- Allows linking a customer record to a supplier record and recording
-- sale-to-purchase contra settlements on `supplier_payments` without
-- affecting cash/ShamCash shift drawers.

ALTER TABLE customers
  ADD COLUMN linked_supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL;

ALTER TABLE supplier_payments
  ADD COLUMN offset_sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_customers_linked_supplier
  ON customers (linked_supplier_id);

CREATE INDEX IF NOT EXISTS idx_supplier_payments_offset_sale
  ON supplier_payments (offset_sale_id);

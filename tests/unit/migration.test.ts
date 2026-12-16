// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Vitest's bundler cannot resolve `node:sqlite` as a static import; the
// built-in module is still reachable through Node itself.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')

const migration = (name: string) =>
  readFileSync(join(process.cwd(), 'migrations', name), 'utf8')

let dir: string | null = null
let activeDb: DatabaseSyncType | null = null

function freshDb(): DatabaseSyncType {
  dir = mkdtempSync(join(tmpdir(), 'barhomnz-migration-'))
  const db = new DatabaseSync(join(dir, 'test.db'))
  activeDb = db
  db.exec('PRAGMA foreign_keys = ON')
  for (const file of [
    '0001_init.sql',
    '0002_adjustments_idempotency.sql',
    '0003_auth.sql',
    '0004_shop_address.sql',
    '0005_drop_product_price.sql',
  ]) {
    db.exec(migration(file))
  }
  db.prepare(
    "INSERT INTO products (sku, name_en, cost_usd_cents, on_hand, unit) VALUES ('BOX-1', 'Boxed', 500, 1, 'box')",
  ).run()
  const productId = (db.prepare("SELECT id FROM products WHERE sku = 'BOX-1'").get() as { id: number }).id
  db.prepare(
    "INSERT INTO inventory_movements (product_id, qty_delta, type, reason, note) VALUES (?, 1, 'adjustment', 'count_correction', 'opening')",
  ).run(productId)
  return db
}

/** Mirrors the migration runner's failure handling. */
function applyMirroringRunner(db: DatabaseSyncType, sql: string): void {
  try {
    db.exec(sql)
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The migration may have failed before BEGIN; nothing to roll back.
    }
    db.exec('PRAGMA foreign_keys = ON')
    throw error
  }
}

afterEach(() => {
  try {
    activeDb?.close()
  } catch {
    // Already closed by the test.
  }
  activeDb = null
  if (dir !== null) rmSync(dir, { recursive: true, force: true })
  dir = null
})

describe('migration 0006', () => {
  it('is atomic: a late failure restores the products table, stock and FK enforcement', () => {
    const db = freshDb()
    const sql = migration('0006_units_and_weight.sql').replace(
      /\nCOMMIT;/,
      '\nINSERT INTO missing_table VALUES (1);\nCOMMIT;',
    )

    expect(() => applyMirroringRunner(db, sql)).toThrow()

    const columns = (db.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    )
    const product = db.prepare("SELECT unit FROM products WHERE sku = 'BOX-1'").get() as {
      unit: string
    }
    const movements = db.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get() as {
      n: number
    }
    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }

    expect(columns).not.toContain('weight_grams')
    expect(product.unit).toBe('box')
    expect(movements.n).toBe(1)
    expect(fk.foreign_keys).toBe(1)
    db.close()
  })

  it('maps box to dozen and adds the weight column on success', () => {
    const db = freshDb()
    db.exec(migration('0006_units_and_weight.sql'))

    const product = db.prepare("SELECT unit FROM products WHERE sku = 'BOX-1'").get() as {
      unit: string
    }
    const columns = (db.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    )
    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }

    expect(product.unit).toBe('dozen')
    expect(columns).toContain('weight_grams')
    expect(fk.foreign_keys).toBe(1)
    db.close()
  })
})

describe('migration 0007', () => {
  it('allows carton, keeps existing units and weights, and stays atomic', () => {
    const db = freshDb()
    db.exec(migration('0006_units_and_weight.sql'))
    db.prepare(
      "INSERT INTO products (sku, name_en, cost_usd_cents, unit, weight_grams) VALUES ('KG-1', 'Rice', 400, 'kg', 1250)",
    ).run()

    const failing = migration('0007_carton_unit.sql').replace(
      /\nCOMMIT;/,
      '\nINSERT INTO missing_table VALUES (1);\nCOMMIT;',
    )
    expect(() => applyMirroringRunner(db, failing)).toThrow()
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM products WHERE sku = 'KG-1'").get() as { n: number }).n,
    ).toBe(1)

    db.exec(migration('0007_carton_unit.sql'))

    const kg = db.prepare("SELECT unit, weight_grams FROM products WHERE sku = 'KG-1'").get() as {
      unit: string
      weight_grams: number | null
    }
    expect(kg).toEqual({ unit: 'kg', weight_grams: 1250 })

    db.prepare(
      "INSERT INTO products (sku, name_en, cost_usd_cents, unit) VALUES ('CARTON-1', 'Tea', 100, 'carton')",
    ).run()
    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }
    expect(fk.foreign_keys).toBe(1)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })
})

describe('migration 0008', () => {
  it('adds purchase edits, supplier payments, partial returns and is atomic', () => {
    const db = freshDb()
    db.exec(migration('0006_units_and_weight.sql'))
    db.exec(migration('0007_carton_unit.sql'))

    const failing = migration('0008_ledger_purchasing_returns.sql').replace(
      /\nCOMMIT;/,
      '\nINSERT INTO missing_table VALUES (1);\nCOMMIT;',
    )
    expect(() => applyMirroringRunner(db, failing)).toThrow()

    const tablesAfterFailure = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('purchase_edits','supplier_payments','refund_items')")
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(tablesAfterFailure).toEqual([])
    const fkAfterFailure = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }
    expect(fkAfterFailure.foreign_keys).toBe(1)

    db.exec(migration('0008_ledger_purchasing_returns.sql'))

    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('purchase_edits','supplier_payments','refund_items') ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(tables).toEqual(['purchase_edits', 'refund_items', 'supplier_payments'])

    const purchaseColumns = (
      db.prepare('PRAGMA table_info(purchases)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(purchaseColumns).toContain('updated_at')
    expect(purchaseColumns).toContain('updated_by')

    const refundColumns = (
      db.prepare('PRAGMA table_info(refunds)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(refundColumns).toEqual(
      expect.arrayContaining(['business_date', 'reason', 'note']),
    )

    const setting = db
      .prepare("SELECT value FROM settings WHERE key = 'return_window_days'")
      .get() as { value: string }
    expect(setting.value).toBe('14')
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })
})

describe('migration 0009', () => {
  it('adds base units and conversion factors, converts dozen stock/cost, and is atomic', () => {
    const db = freshDb()
    db.exec(migration('0006_units_and_weight.sql'))
    db.exec(migration('0007_carton_unit.sql'))
    db.exec(migration('0008_ledger_purchasing_returns.sql'))

    const failing = migration('0009_multi_unit_conversions.sql').replace(
      /\nCOMMIT;/,
      '\nINSERT INTO missing_table VALUES (1);\nCOMMIT;',
    )
    expect(() => applyMirroringRunner(db, failing)).toThrow()
    const columnsBefore = (
      db.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(columnsBefore).not.toContain('base_unit')
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })

    db.exec(migration('0009_multi_unit_conversions.sql'))

    const product = db
      .prepare("SELECT unit, base_unit, on_hand, cost_usd_cents FROM products WHERE sku = 'BOX-1'")
      .get() as { unit: string; base_unit: string; on_hand: number; cost_usd_cents: number }
    expect(product).toEqual({
      unit: 'dozen',
      base_unit: 'piece',
      on_hand: 12,
      cost_usd_cents: 42,
    })
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM product_units').get() as { n: number }).n,
    ).toBe(4)

    const factors = db
      .prepare(
        "SELECT unit, factor FROM product_units WHERE product_id = (SELECT id FROM products WHERE sku = 'BOX-1') ORDER BY unit",
      )
      .all() as Array<{ unit: string; factor: number }>
    expect(factors).toEqual([
      { unit: 'carton', factor: 1 },
      { unit: 'dozen', factor: 12 },
      { unit: 'pack', factor: 1 },
      { unit: 'set', factor: 1 },
    ])

    const saleColumns = (
      db.prepare('PRAGMA table_info(sale_items)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(saleColumns).toEqual(
      expect.arrayContaining(['unit', 'unit_factor', 'base_qty']),
    )
    const purchaseColumns = (
      db.prepare('PRAGMA table_info(purchase_items)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(purchaseColumns).toEqual(
      expect.arrayContaining(['unit', 'unit_factor', 'base_qty']),
    )
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })

  it('backfills purchase and sale line metadata without rewriting history', () => {
    const db = freshDb()
    for (const file of [
      '0006_units_and_weight.sql',
      '0007_carton_unit.sql',
      '0008_ledger_purchasing_returns.sql',
    ]) {
      db.exec(migration(file))
    }
    const productId = (
      db.prepare("SELECT id FROM products WHERE sku = 'BOX-1'").get() as { id: number }
    ).id
    db.prepare("INSERT INTO suppliers (name) VALUES ('Legacy Supplier')").run()
    db.prepare(
      "INSERT INTO purchases (supplier_id, received_at, total_cost_usd_cents, client_request_id, created_at) VALUES (1, '2026-12-01T10:00:00Z', 500, 'legacy-purchase', '2026-12-01T10:00:00Z')",
    ).run()
    db.prepare(
      'INSERT INTO purchase_items (purchase_id, product_id, qty, unit_cost_usd_cents, line_total_usd_cents) VALUES (1, ?, 2, 250, 500)',
    ).run(productId)
    db.prepare(
      "INSERT INTO shifts (business_date, status, opened_at) VALUES ('2026-12-01', 'closed', '2026-12-01T08:00:00Z')",
    ).run()
    db.prepare(
      `INSERT INTO sales
         (receipt_no, shift_id, business_date, subtotal_usd_cents, discount_usd_cents,
          net_usd_cents, payment_method, payment_currency, converted_subtotal_minor,
          discount_payment_minor, discount_currency, total_due_minor, receipt_snapshot,
          client_request_id, created_at)
       VALUES ('BH-LEGACY-1', 1, '2026-12-01', 150, 10, 140, 'cash', 'USD', 150,
               10, 'USD', 140, '{}', 'legacy-sale', '2026-12-01T11:00:00Z')`,
    ).run()
    db.prepare(
      `INSERT INTO sale_items
         (sale_id, product_id, sku, qty, unit_price_usd_cents, unit_cost_usd_cents,
          gross_line_total_usd_cents, allocated_discount_usd_cents,
          net_line_total_usd_cents, profit_usd_cents)
       VALUES (1, ?, 'BOX-1', 1, 150, 42, 150, 10, 140, 98)`,
    ).run(productId)

    db.exec(migration('0009_multi_unit_conversions.sql'))

    const purchaseLine = db
      .prepare('SELECT unit, unit_factor, qty, base_qty FROM purchase_items WHERE id = 1')
      .get() as { unit: string; unit_factor: number; qty: number; base_qty: number }
    expect(purchaseLine).toEqual({ unit: 'dozen', unit_factor: 12, qty: 2, base_qty: 24 })

    const saleLine = db
      .prepare(
        `SELECT unit, unit_factor, qty, base_qty, unit_price_usd_cents,
                unit_price_minor, line_total_minor, net_line_total_minor,
                net_line_total_usd_cents, profit_usd_cents
           FROM sale_items WHERE id = 1`,
      )
      .get() as Record<string, number | string>
    expect(saleLine).toEqual({
      unit: 'piece',
      unit_factor: 1,
      qty: 1,
      base_qty: 1,
      unit_price_usd_cents: 150,
      unit_price_minor: 150,
      line_total_minor: 150,
      net_line_total_minor: 140,
      net_line_total_usd_cents: 140,
      profit_usd_cents: 98,
    })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })
})

describe('migration 0010', () => {
  it('adds the drawer-expenses table atomically with money/method constraints', () => {
    const db = freshDb()
    for (const file of [
      '0006_units_and_weight.sql',
      '0007_carton_unit.sql',
      '0008_ledger_purchasing_returns.sql',
      '0009_multi_unit_conversions.sql',
    ]) {
      db.exec(migration(file))
    }
    const failing = migration('0010_expenses.sql').replace(
      /\nCOMMIT;/,
      '\nINSERT INTO missing_table VALUES (1);\nCOMMIT;',
    )
    expect(() => applyMirroringRunner(db, failing)).toThrow()
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='expenses'").get(),
    ).toBeUndefined()
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })

    db.exec(migration('0010_expenses.sql'))
    const columns = (
      db.prepare('PRAGMA table_info(expenses)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(columns).toEqual(
      expect.arrayContaining([
        'shift_id',
        'business_date',
        'category',
        'amount_minor',
        'currency',
        'rate_id',
        'rate_units_per_usd',
        'amount_usd_cents',
        'payment_method',
        'client_request_id',
        'voided_at',
        'voided_by',
        'void_reason',
        'void_client_request_id',
      ]),
    )
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })
})

// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { postSource } from '../../server/accounting/posting'
import { createMigratedDb, insertRow, type TestDatabase } from './testDatabase'

const open: TestDatabase[] = []
afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup()
})

describe('purchase journal business date', () => {
  it('uses the store-local receipt date when UTC falls on the previous day', async () => {
    const test = await createMigratedDb()
    open.push(test)
    const db = test.db
    await db.prepare("UPDATE settings SET value = 'Asia/Damascus' WHERE key = 'timezone'").bind().run()
    const supplierId = await insertRow(db, 'suppliers', { name: 'Date Supplier', active: 1 })
    const purchaseId = await insertRow(db, 'purchases', {
      supplier_id: supplierId,
      invoice_ref: 'LOCAL-DATE-1',
      // 27 Dec 22:30 UTC = 28 Dec 01:30 in Damascus.
      received_at: '2026-12-27T22:30:00Z',
      total_cost_usd_cents: 1000,
      landed_cost_usd_cents: 0,
      tax_usd_cents: 0,
      actor: 'Ahmad',
      client_request_id: 'purchase-local-date-1',
      created_at: '2026-12-27T22:30:00Z',
    })

    const entryId = await postSource(db, 'purchase', purchaseId)
    expect(entryId).not.toBeNull()
    const entry = await db
      .prepare('SELECT entry_date, entry_no FROM journal_entries WHERE id = ?')
      .bind(entryId)
      .first<{ entry_date: string; entry_no: string }>()
    expect(entry?.entry_date).toBe('2026-12-28')
    expect(entry?.entry_no).toMatch(/^JE-20261228-/)
  })
})

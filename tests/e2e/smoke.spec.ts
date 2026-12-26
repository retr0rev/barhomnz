import { expect, test, type APIRequestContext } from '@playwright/test'

const OWNER = { username: 'Ahmad', password: 'Ahmad123##' }

async function api(request: APIRequestContext, method: 'GET' | 'POST', path: string, data?: unknown) {
  const res = await request.fetch(path, { method, data })
  return { status: res.status(), data: await res.json().catch(() => null) }
}

async function login(page: import('@playwright/test').Page) {
  await page.locator('#login-username').fill(OWNER.username)
  await page.locator('#login-password').fill(OWNER.password)
  await page.locator('button[type=submit]').click()
  await expect(page.getByRole('navigation')).toBeVisible()
}

test('login → POS sale → refund → shift close → automatic backup → preview → restore', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => window.localStorage.setItem('barhomnz-lang', 'en'))
  await page.goto('/')
  await login(page)

  // `?` opens the shortcut cheat sheet; Escape closes it.
  await page.keyboard.type('?')
  await expect(page.getByRole('dialog').getByText('Keyboard shortcuts')).toBeVisible()
  await expect(page.getByRole('dialog').getByText('Ctrl + K')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const request = context.request
  const sku = `E2E-${Date.now()}`
  const productRes = await request.post('/api/products', {
    data: {
      sku,
      nameEn: 'E2E Tea',
      nameAr: 'شاي اختبار',
      costUsdCents: 100,
      onHand: 20,
      unit: 'piece',
      reorderPoint: 5,
    },
  })
  expect(productRes.status(), await productRes.text()).toBe(201)
  const product = await productRes.json()
  expect(product.id).toBeGreaterThan(0)

  const openRes = await request.post('/api/shifts/open', { data: { floats: { USD: 10000, SYP: 0 } } })
  expect(openRes.status(), await openRes.text()).toBe(201)
  const shift = await openRes.json()
  expect(shift.id).toBeGreaterThan(0)

  // F2 global shortcut opens POS, product adds to the cart, F9 pays it.
  await page.keyboard.press('F2')
  await expect(page).toHaveURL(/#\/pos/)
  await page.getByRole('button', { name: new RegExp('E2E Tea') }).first().click()
  await page.getByLabel('Unit price: E2E Tea').fill('2')
  await page.keyboard.press('F9')
  await expect(page.getByRole('dialog').getByText('Payment & checkout')).toBeVisible()
  const exact = page.getByRole('button', { name: 'Exact amount' })
  if (await exact.count()) await exact.first().click()
  const saleResponse = page.waitForResponse(
    (res) => res.url().endsWith('/api/sales') && res.request().method() === 'POST',
  )
  await page.getByRole('button', { name: 'Confirm payment' }).click()
  const saleHttp = await saleResponse
  expect(saleHttp.status(), await saleHttp.text()).toBeLessThan(300)
  const sale = await saleHttp.json()
  expect(sale.totalDueMinor).toBe(200)

  // Close the receipt if it opened, then refund the single line through the API.
  await page.keyboard.press('Escape')
  const detailRes = await request.get(`/api/sales/${sale.id}`)
  expect(detailRes.status()).toBe(200)
  const detail = await detailRes.json()
  const line = detail.lines?.[0]
  expect(line?.id, 'sale line id').toBeTruthy()
  const refundRes = await request.post(`/api/sales/${sale.id}/refunds`, {
    data: {
      clientRequestId: `e2e-refund-${Date.now()}`,
      lines: [{ saleItemId: line.id, qty: 1, restock: true }],
      reason: 'defective',
      refundMethod: 'cash',
    },
  })
  expect(refundRes.status(), await refundRes.text()).toBe(201)

  // Closing the shift triggers the automatic shift-* backup.
  const closeRes = await request.post(`/api/shifts/${shift.id}/close`, {
    data: {
      countedCash: { USD: 10000, SYP: 0 },
      countedShamCash: { USD: 0, SYP: 0 },
      notes: 'e2e close',
    },
  })
  expect(closeRes.status(), await closeRes.text()).toBe(200)

  let shiftBackup: { file: string } | null = null
  for (let attempt = 0; attempt < 20 && !shiftBackup; attempt += 1) {
    const status = await request.get('/api/backup')
    expect(status.status()).toBe(200)
    const data = await status.json()
    shiftBackup = (data.backups ?? []).find((b: { file: string }) => b.file.startsWith('shift-')) ?? null
    if (!shiftBackup) await page.waitForTimeout(250)
  }
  expect(shiftBackup, 'shift-close backup exists').not.toBeNull()

  const previewRes = await request.get(
    `/api/backup/preview?file=${encodeURIComponent(shiftBackup!.file)}`,
  )
  expect(previewRes.status(), await previewRes.text()).toBe(200)
  const preview = await previewRes.json()
  expect(preview.integrity).toBe('ok')
  expect(preview.counts.sales).toBeGreaterThan(0)
  expect(preview.counts.products).toBeGreaterThan(0)

  // Browser: Data tab shows the backup; Restore opens the read-only preview.
  await page.goto('/#/settings?section=data')
  await expect(page.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible()
  const row = page.locator('li', { hasText: shiftBackup!.file })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(row.getByText('Integrity check passed')).toBeVisible()
  await expect(row.getByText('Products', { exact: true })).toBeVisible()
  await expect(row.getByText('Invoices', { exact: true })).toBeVisible()

  // Real restore: logs out, reloads; then sign in again and confirm data is back.
  await row.getByRole('button', { name: 'Restore now', exact: true }).click()
  await expect(page.locator('#login-username')).toBeVisible({ timeout: 30_000 })
  await login(page)

  const afterProducts = await api(request, 'GET', '/api/products')
  expect(afterProducts.status).toBe(200)
  const restoredProduct = (afterProducts.data ?? []).find((p: { sku: string }) => p.sku === sku)
  expect(restoredProduct, 'product survives restore').toBeTruthy()

  const afterSale = await request.get(`/api/sales/${sale.id}`)
  expect(afterSale.status()).toBe(200)
  const restoredSale = await afterSale.json()
  expect(restoredSale.totalDueMinor).toBe(200)

  // The restored database's integrity check recorded the verification stamp.
  const settingsRes = await request.get('/api/settings')
  expect(settingsRes.status()).toBe(200)
  const settings = await settingsRes.json()
  expect(settings.backup_on_shift_close).toBe('1')
  expect(settings.backup_auto_enabled).toBe('1')

  // Dashboard shows the fresh-backup banner after a verified snapshot.
  await page.getByRole('button', { name: /^Dashboard$/ }).click()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible()
  await expect(page.getByText('Backup is up to date')).toBeVisible()
})

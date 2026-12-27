import { expect, test } from '@playwright/test'

const OWNER = { username: 'Ahmad', password: 'Ahmad123##' }

test('expanded POS cart edits exact line totals and checks out', async ({ page, context }) => {
  await page.addInitScript(() => window.localStorage.setItem('barhomnz-lang', 'en'))
  await page.goto('/')
  await page.locator('#login-username').fill(OWNER.username)
  await page.locator('#login-password').fill(OWNER.password)
  await page.locator('button[type=submit]').click()
  await expect(page.getByRole('navigation')).toBeVisible()

  const request = context.request
  const stamp = Date.now()
  const products = [
    { sku: `E2E-TOTAL-TEA-${stamp}`, nameEn: 'E2E Total Tea', nameAr: 'شاي الإجمالي' },
    { sku: `E2E-TOTAL-CUPS-${stamp}`, nameEn: 'E2E Total Cups', nameAr: 'أكواب الإجمالي' },
  ]
  for (const item of products) {
    const response = await request.post('/api/products', {
      data: { ...item, costUsdCents: 100, onHand: 20, unit: 'piece', reorderPoint: 5 },
    })
    expect(response.status(), await response.text()).toBe(201)
  }
  const openRes = await request.post('/api/shifts/open', {
    data: { floats: { USD: 10000, SYP: 0 } },
  })
  expect(openRes.status(), await openRes.text()).toBe(201)
  const shift = await openRes.json()

  await page.keyboard.press('F2')
  await expect(page).toHaveURL(/#\/pos/)
  const tea = page.getByRole('button', { name: /E2E Total Tea/ }).first()
  const cups = page.getByRole('button', { name: /E2E Total Cups/ }).first()
  await tea.click()
  await tea.click()
  await tea.click()
  await cups.click()
  await cups.click()

  await page.getByRole('button', { name: 'Expand current order' }).click()
  const expanded = page.getByRole('dialog', { name: /Expanded current order/ })
  await expect(expanded).toBeVisible()
  await expect(expanded.getByText('E2E Total Tea', { exact: true })).toBeVisible()
  await expect(expanded.getByText('E2E Total Cups', { exact: true })).toBeVisible()
  const box = await expanded.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.width).toBeGreaterThanOrEqual(1440 * 0.9)
  expect(box!.height).toBeGreaterThanOrEqual(900 * 0.85)

  await expect(expanded.getByText('Unit and line-total prices stay synchronized')).toBeVisible()
  const teaTotal = expanded.getByLabel('Line total: E2E Total Tea')
  await teaTotal.fill('10')
  await expect(expanded.getByText(/divides exactly by the quantity 3/)).toBeVisible()
  await expect(teaTotal).toHaveAttribute('aria-describedby', /.+/)
  await expect(expanded.getByLabel('Unit price: E2E Total Tea')).not.toHaveAttribute(
    'aria-invalid',
    'true',
  )
  await expect(expanded.getByRole('button', { name: 'Checkout from expanded order' })).toBeDisabled()

  // Invalid totals must never become a valid price merely by changing qty.
  await expanded.getByRole('button', { name: 'Increase quantity' }).first().click()
  await expect(expanded.getByLabel('Unit price: E2E Total Tea')).toHaveValue('')
  await expect(expanded.getByRole('button', { name: 'Checkout from expanded order' })).toBeDisabled()
  await expanded.getByRole('button', { name: 'Decrease quantity' }).first().click()
  await expect(expanded.getByRole('button', { name: 'Checkout from expanded order' })).toBeDisabled()

  await teaTotal.fill('9')
  await expanded.getByLabel('Line total: E2E Total Cups').fill('10')
  await expect(expanded.getByText(/divides exactly/)).toHaveCount(0)
  await expect(expanded.getByLabel('Unit price: E2E Total Tea')).toHaveValue('3.00')
  await expect(expanded.getByLabel('Unit price: E2E Total Cups')).toHaveValue('5.00')

  // Quantity edits keep the entered unit price; the total is recalculated.
  await expanded.getByRole('button', { name: 'Increase quantity' }).first().click()
  await expect(expanded.getByLabel('Unit price: E2E Total Tea')).toHaveValue('3.00')
  await expect(expanded.getByLabel('Line total: E2E Total Tea')).toHaveValue('12.00')
  await expanded.getByRole('button', { name: 'Decrease quantity' }).first().click()
  await expect(expanded.getByLabel('Line total: E2E Total Tea')).toHaveValue('9.00')

  const saleResponse = page.waitForResponse(
    (response) => response.url().endsWith('/api/sales') && response.request().method() === 'POST',
  )
  await expanded.getByRole('button', { name: 'Checkout from expanded order' }).click()
  const payment = page.getByRole('dialog', { name: /Payment & checkout/ })
  await expect(payment).toBeVisible()
  await payment.getByRole('button', { name: 'Exact amount' }).click()
  await payment.getByRole('button', { name: 'Confirm payment' }).click()
  const saleHttp = await saleResponse
  expect(saleHttp.status(), await saleHttp.text()).toBeLessThan(300)
  const sale = await saleHttp.json()
  expect(sale.totalDueMinor).toBe(1900)
  expect(sale.lines).toHaveLength(2)
  expect(sale.lines.map((line: { qty: number }) => line.qty).sort()).toEqual([2, 3])
  expect(
    sale.lines
      .map((line: { unitPriceMinor: number }) => line.unitPriceMinor)
      .sort((a: number, b: number) => a - b),
  ).toEqual([300, 500])
  expect(
    sale.lines
      .map((line: { lineTotalMinor: number }) => line.lineTotalMinor)
      .sort((a: number, b: number) => a - b),
  ).toEqual([900, 1000])

  const closeRes = await request.post(`/api/shifts/${shift.id}/close`, {
    data: {
      countedCash: { USD: 10000, SYP: 0 },
      countedShamCash: { USD: 0, SYP: 0 },
      notes: 'e2e expanded cart close',
    },
  })
  expect(closeRes.status(), await closeRes.text()).toBe(200)
})

test('compact total entry recovers cleanly and survives a held-cart round trip', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => window.localStorage.setItem('barhomnz-lang', 'en'))
  await page.goto('/')
  await page.locator('#login-username').fill(OWNER.username)
  await page.locator('#login-password').fill(OWNER.password)
  await page.locator('button[type=submit]').click()
  await expect(page.getByRole('navigation')).toBeVisible()

  const request = context.request
  const stamp = Date.now()
  const productRes = await request.post('/api/products', {
    data: {
      sku: `E2E-COMPACT-${stamp}`,
      nameEn: 'E2E Compact Mug',
      nameAr: 'كوب الاختبار',
      costUsdCents: 100,
      onHand: 20,
      unit: 'piece',
      reorderPoint: 5,
    },
  })
  expect(productRes.status(), await productRes.text()).toBe(201)
  const openRes = await request.post('/api/shifts/open', {
    data: { floats: { USD: 10000, SYP: 0 } },
  })
  expect(openRes.status(), await openRes.text()).toBe(201)
  const shift = await openRes.json()

  await page.keyboard.press('F2')
  const product = page.getByRole('button', { name: /E2E Compact Mug/ }).first()
  await product.click()
  await product.click()
  await product.click()
  await page.getByRole('button', { name: 'Line total', exact: true }).click()
  await page.getByLabel('Line total: E2E Compact Mug').fill('10')
  await expect(page.getByText(/divides exactly by the quantity 3/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Hold order', exact: true })).toBeDisabled()

  await page.getByRole('button', { name: 'Unit price', exact: true }).click()
  await expect(page.getByText(/divides exactly by the quantity/)).toHaveCount(0)
  const unitPrice = page.getByLabel('Unit price: E2E Compact Mug')
  await expect(unitPrice).toHaveValue('')
  await unitPrice.fill('3')
  await page.getByRole('button', { name: 'Line total', exact: true }).click()
  await expect(page.getByLabel('Line total: E2E Compact Mug')).toHaveValue('9.00')

  await page.getByRole('button', { name: 'Hold order', exact: true }).click()
  const holdDialog = page.getByRole('dialog', { name: 'Hold order', exact: true })
  await expect(holdDialog).toBeVisible()
  await holdDialog.getByRole('button', { name: 'Save held order', exact: true }).click()
  await expect(holdDialog).toHaveCount(0)
  await page.getByRole('button', { name: 'Held orders', exact: true }).click()
  await page.getByRole('button', { name: /^Resume: Order/ }).click()
  await expect(page.getByLabel('Line total: E2E Compact Mug')).toHaveValue('9.00')

  const closeRes = await request.post(`/api/shifts/${shift.id}/close`, {
    data: {
      countedCash: { USD: 10000, SYP: 0 },
      countedShamCash: { USD: 0, SYP: 0 },
      notes: 'e2e compact cart close',
    },
  })
  expect(closeRes.status(), await closeRes.text()).toBe(200)
})

import { expect, test } from '@playwright/test'

const OWNER = { username: 'Ahmad', password: 'Ahmad123##' }

async function login(page: import('@playwright/test').Page) {
  await page.locator('#login-username').fill(OWNER.username)
  await page.locator('#login-password').fill(OWNER.password)
  await page.locator('button[type=submit]').click()
  await expect(page.getByRole('navigation')).toBeVisible()
}

test('bundled guide opens from Settings and reduced motion stays intentional', async ({ page, request }) => {
  await page.addInitScript(() => window.localStorage.setItem('barhomnz-lang', 'en'))
  await page.goto('/')
  await login(page)

  const pdf = await request.get('/docs/USER-GUIDE-ar.pdf')
  expect(pdf.status()).toBe(200)
  expect(pdf.headers()['content-type']).toContain('application/pdf')
  expect((await pdf.body()).subarray(0, 4).toString()).toBe('%PDF')

  await page.goto('/#/settings?section=data')
  await expect(page.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible()
  const guideButton = page.getByRole('button', { name: 'Open user guide PDF', exact: true })
  await expect(guideButton).toBeVisible()
  const popupPromise = page.waitForEvent('popup')
  await guideButton.click()
  const popup = await popupPromise
  await popup.waitForURL(/\/docs\/USER-GUIDE-ar\.pdf/)
  await popup.close()

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload()
  await page.goto('/#/settings?section=data')
  await expect(page.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible()
  const viewMotion = await page.locator('#settings-panel-data').evaluate((element) => {
    const style = getComputedStyle(element)
    return { name: style.animationName, duration: style.animationDuration }
  })
  expect(viewMotion.name).toBe('fade-in')
  expect(viewMotion.duration).toBe('0.12s')
})

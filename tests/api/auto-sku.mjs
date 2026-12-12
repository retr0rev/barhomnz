/**
 * Automatic product codes — integration test.
 *
 * Runs against the desktop sidecar (`npm run local`, port 8787), because the
 * code is generated server-side from the products table.
 *
 *   node tests/api/auto-sku.mjs
 *   TEST_BASE_URL=http://127.0.0.1:8787 BH_USER=Ahmad BH_PASS='…' node tests/api/auto-sku.mjs
 *
 * The products it creates are deleted again at the end (only possible while
 * they have no sales/purchases), so the dev database stays tidy.
 */
const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8787'
const USER = process.env.BH_USER ?? 'Ahmad'
const PASS = process.env.BH_PASS ?? 'Ahmad123##'

let cookie = ''
let checks = 0
let failures = 0
const created = []

function ok(condition, label, extra = '') {
  checks += 1
  if (condition) console.log(`ok ${checks} - ${label}`)
  else {
    failures += 1
    console.log(`not ok ${checks} - ${label}${extra ? ` :: ${extra}` : ''}`)
  }
}

async function api(path, init = {}) {
  const headers = { ...(init.headers ?? {}) }
  if (cookie) headers.cookie = cookie
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${BASE}${path}`, { ...init, headers })
  const setCookie = response.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  const text = await response.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: response.status, body, text }
}

async function createProduct(payload) {
  const result = await api('/api/products', {
    method: 'POST',
    body: JSON.stringify({
      nameAr: 'منتج اختبار الرمز',
      costUsdCents: 100,
      priceUsdCents: 200,
      ...payload,
    }),
  })
  if (result.status === 201 && result.body?.id) created.push(result.body.id)
  return result
}

async function main() {
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: USER, password: PASS }),
  })
  ok(login.status === 200, 'login succeeds', `${login.status} ${login.text}`)
  if (login.status !== 200) process.exit(1)

  // 1. No `sku` field at all → generated.
  const first = await createProduct({})
  ok(first.status === 201, 'creates a product with no code', `${first.status} ${first.text}`)
  const firstSku = String(first.body?.sku ?? '')
  ok(/^A-\d{4,}$/.test(firstSku), 'assigns an A-#### code', firstSku)

  // 2. Blank string → generated, and higher than the previous one.
  const second = await createProduct({ sku: '   ' })
  const secondSku = String(second.body?.sku ?? '')
  ok(second.status === 201, 'creates a product with a blank code', `${second.status}`)
  ok(/^A-\d{4,}$/.test(secondSku) && secondSku !== firstSku, 'blank code is distinct', secondSku)
  const seq = (sku) => Number(sku.slice(2))
  ok(seq(secondSku) > seq(firstSku), 'the sequence advances', `${firstSku} → ${secondSku}`)

  // 3. A typed code is kept exactly as entered.
  const manualSku = `MAN-${Date.now()}`
  const manual = await createProduct({ sku: manualSku })
  ok(manual.status === 201, 'creates a product with a manual code', `${manual.status}`)
  ok(manual.body?.sku === manualSku, 'manual code is preserved', String(manual.body?.sku))

  // 4. A duplicate manual code is still rejected.
  const duplicate = await createProduct({ sku: manualSku })
  ok(duplicate.status === 409, 'duplicate manual code is rejected', `${duplicate.status}`)
  ok(duplicate.body?.error?.code === 'SKU_CONFLICT', 'duplicate returns SKU_CONFLICT')

  // 5. Names are still required.
  const noName = await createProduct({ nameAr: null, nameEn: null })
  ok(noName.status === 400 || noName.status === 422, 'a product still needs a name', `${noName.status}`)

  // Cleanup: delete what this run created (no sales/purchases reference them).
  for (const id of created) {
    await api(`/api/products/${id}`, { method: 'DELETE' })
  }

  console.log(`\n${checks - failures}/${checks} checks passed.`)
  if (failures > 0) {
    console.log('auto-sku.mjs: FAILURES')
    process.exit(1)
  }
  console.log('auto-sku.mjs: ALL GREEN')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

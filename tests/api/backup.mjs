/**
 * Backup / restore integration test.
 *
 * Runs against the desktop sidecar (`npm run local`, port 8787) because
 * backups touch the real SQLite file and the Node filesystem.
 *
 *   node tests/api/backup.mjs
 *   TEST_BASE_URL=http://127.0.0.1:8787 BH_USER=Ahmad BH_PASS='…' node tests/api/backup.mjs
 *
 * The test is additive: it takes a snapshot, restores it, and cleans up the
 * safety copy it created. It never deletes the routine backup it made, so a
 * developer machine accumulates them exactly like a shop machine would.
 */
const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8787'
const USER = process.env.BH_USER ?? 'Ahmad'
const PASS = process.env.BH_PASS ?? 'Ahmad123##'

let cookie = ''
let checks = 0
let failures = 0

function ok(condition, label, extra = '') {
  checks += 1
  if (condition) {
    console.log(`ok ${checks} - ${label}`)
  } else {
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
  return { status: response.status, body, headers: response.headers, text }
}

async function main() {
  // 0. Unauthenticated access is refused.
  const anonymous = await fetch(`${BASE}/api/backup`)
  ok(anonymous.status === 401, 'backup list requires a session', `status ${anonymous.status}`)

  // 1. Sign in.
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: USER, password: PASS }),
  })
  ok(login.status === 200, 'login succeeds', `${login.status} ${login.text}`)
  if (login.status !== 200) {
    console.log('\nCannot continue without a session.')
    process.exit(1)
  }

  // 2. Status.
  const status = await api('/api/backup')
  ok(status.status === 200, 'GET /api/backup returns 200', String(status.status))
  ok(typeof status.body?.dir === 'string' && status.body.dir.length > 0, 'status exposes the backup folder')
  ok(Array.isArray(status.body?.backups), 'status lists existing backups')
  ok(Number.isFinite(status.body?.dbSizeBytes), 'status reports the database size')

  // 3. Create a snapshot.
  const created = await api('/api/backup', { method: 'POST' })
  ok(created.status === 201, 'POST /api/backup creates a snapshot', `${created.status} ${created.text}`)
  const file = created.body?.file
  ok(typeof file === 'string' && /^barhomnz-\d{8}-\d{6}(-\d+)?\.db$/.test(file), 'snapshot has the expected name', String(file))
  ok(Number(created.body?.sizeBytes) > 0, 'snapshot file has content', String(created.body?.sizeBytes))

  const afterCreate = await api('/api/backup')
  ok(
    afterCreate.body?.backups?.some((entry) => entry.file === file),
    'the new snapshot appears in the list',
  )

  // 4. Mark the live database, then restore the snapshot taken before it.
  const sku = `BKTEST-${Date.now()}`
  const marker = await api('/api/products', {
    method: 'POST',
    body: JSON.stringify({
      sku,
      nameEn: 'Backup probe',
      priceUsdCents: 100,
      costUsdCents: 50,
      onHand: 0,
    }),
  })
  ok(marker.status === 201, 'marker product created after the snapshot', `${marker.status} ${marker.text}`)

  const restore = await api('/api/backup/restore', {
    method: 'POST',
    body: JSON.stringify({ file }),
  })
  ok(restore.status === 200, 'restore succeeds', `${restore.status} ${restore.text}`)
  ok(
    typeof restore.body?.safetyFile === 'string' && restore.body.safetyFile.startsWith('pre-restore-'),
    'a pre-restore safety copy is written',
    String(restore.body?.safetyFile),
  )

  const products = await api('/api/products?active=all')
  ok(
    products.status === 200 && Array.isArray(products.body),
    'the API still serves after the swap',
    String(products.status),
  )
  ok(
    Array.isArray(products.body) && !products.body.some((row) => row.sku === sku),
    'data written after the snapshot is gone after restore',
  )

  // 5. Rejections.
  const traversal = await api('/api/backup/restore', {
    method: 'POST',
    body: JSON.stringify({ file: '../barhomnz.db' }),
  })
  ok(traversal.status === 400, 'path traversal is rejected', `${traversal.status} ${traversal.text}`)

  const missing = await api('/api/backup/restore', {
    method: 'POST',
    body: JSON.stringify({ file: 'barhomnz-19700101-000000.db' }),
  })
  ok(missing.status === 404, 'missing backups are reported as 404', `${missing.status} ${missing.text}`)

  // 6. Download is a real SQLite file.
  const download = await fetch(`${BASE}/api/backup/download?file=${encodeURIComponent(file)}`, {
    headers: { cookie },
  })
  const bytes = new Uint8Array(await download.arrayBuffer())
  const magic = new TextDecoder().decode(bytes.slice(0, 16))
  ok(download.status === 200, 'download returns 200', String(download.status))
  ok(magic.startsWith('SQLite format 3'), 'download is a SQLite database', magic)

  // 7. Delete the safety copy (leave the routine backup in place).
  const safety = restore.body?.safetyFile
  if (safety) {
    const removed = await api('/api/backup/delete', {
      method: 'POST',
      body: JSON.stringify({ file: safety }),
    })
    ok(removed.status === 200, 'delete removes a snapshot', `${removed.status} ${removed.text}`)
    const finalList = await api('/api/backup')
    ok(
      !finalList.body?.backups?.some((entry) => entry.file === safety),
      'deleted snapshot no longer listed',
    )
  }

  console.log(`\n${checks - failures}/${checks} checks passed.`)
  if (failures > 0) {
    console.log('backup.mjs: FAILURES')
    process.exit(1)
  }
  console.log('backup.mjs: ALL GREEN')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

/**
 * Playwright webServer: a throwaway fresh-data Barhomnz API on :8787.
 * Removes the previous E2E data dir, starts the built server, and stays up
 * until Playwright terminates the process.
 */
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dataDir = process.env.BARHOMNZ_E2E_DATA ?? join(tmpdir(), 'barhomnz-e2e-data')
if (process.env.BARHOMNZ_E2E_KEEP !== '1') rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const { startServer } = await import('../../server/dist/main.mjs')
const handle = await startServer({
  port: Number(process.env.BARHOMNZ_PORT ?? 8787),
  dataDir,
  distDir: resolve('dist'),
})
console.log(`[e2e] server on http://127.0.0.1:${handle.port} data=${dataDir}`)

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    try {
      handle.server.close()
    } catch {
      /* ignore */
    }
    process.exit(0)
  })
}

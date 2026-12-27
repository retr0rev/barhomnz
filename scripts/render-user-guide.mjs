import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const input = path.join(root, 'docs', 'guide', 'USER-GUIDE-ar.html')
const output = path.join(root, 'public', 'docs', 'USER-GUIDE-ar.pdf')
const edgeCandidates = [
  process.env.CHROME_PATH,
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter((value) => typeof value === 'string' && value.length > 0)
const edge = edgeCandidates.find((candidate) => existsSync(candidate))
if (!edge) {
  throw new Error('Microsoft Edge or Chromium was not found. Set EDGE_PATH or CHROME_PATH.')
}
mkdirSync(path.dirname(output), { recursive: true })
const profile = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), 'barhomnz-guide-edge-'))
try {
  const result = spawnSync(
    edge,
    [
      '--headless',
      '--disable-gpu',
      '--disable-extensions',
      '--allow-file-access-from-files',
      `--user-data-dir=${profile}`,
      '--no-pdf-header-footer',
      '--print-to-pdf-no-header',
      `--print-to-pdf=${output}`,
      pathToFileURL(input).href,
    ],
    { stdio: 'inherit', timeout: 120_000 },
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Chromium exited with status ${result.status}`)
} finally {
  rmSync(profile, { recursive: true, force: true })
}
if (!existsSync(output) || statSync(output).size < 10_000) {
  throw new Error('The generated PDF is missing or unexpectedly small')
}
console.log(`Rendered ${path.relative(root, output)} (${statSync(output).size} bytes)`)

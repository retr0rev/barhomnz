/**
 * Stage everything the packaged app needs at runtime into
 * `src-tauri/app-resources/`, which Tauri copies into the bundle.
 *
 * The result is a self-contained tree:
 *   app-resources/
 *     dist/            built UI
 *     migrations/      *.sql applied on first run
 *     server/main.mjs  bundled API server (esbuild output)
 *     node/node.exe    Node runtime, so the shop PC needs nothing installed
 *
 * Run via `npm run stage` (and automatically before an app build).
 */
import { cp, mkdir, rm, copyFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');
const STAGE = join(ROOT, 'src-tauri', 'app-resources');

/** Node executable to bundle: explicit override, else the running one. */
function resolveNodeExe() {
  const fromEnv = process.env.BARHOMNZ_NODE_EXE;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  // process.execPath is the node running this script.
  return process.execPath;
}

async function main() {
  const required = [
    join(ROOT, 'dist', 'index.html'),
    join(ROOT, 'server', 'dist', 'main.mjs'),
    join(ROOT, 'dist', 'docs', 'USER-GUIDE-ar.pdf'),
    join(ROOT, 'migrations'),
  ];
  for (const path of required) {
    if (!existsSync(path)) {
      console.error(`Missing ${path} — run \`npm run build\` and \`npm run server:build\` first.`);
      process.exit(1);
    }
  }

  await rm(STAGE, { recursive: true, force: true });
  await mkdir(STAGE, { recursive: true });

  await cp(join(ROOT, 'dist'), join(STAGE, 'dist'), { recursive: true });
  console.log('  staged dist/');

  await cp(join(ROOT, 'migrations'), join(STAGE, 'migrations'), { recursive: true });
  console.log('  staged migrations/');

  await mkdir(join(STAGE, 'server'), { recursive: true });
  await copyFile(join(ROOT, 'server', 'dist', 'main.mjs'), join(STAGE, 'server', 'main.mjs'));
  console.log('  staged server/main.mjs');

  const nodeExe = resolveNodeExe();
  await mkdir(join(STAGE, 'node'), { recursive: true });
  await copyFile(nodeExe, join(STAGE, 'node', 'node.exe'));
  const size = (await stat(nodeExe)).size / (1024 * 1024);
  console.log(`  staged node/node.exe (${size.toFixed(1)} MB) from ${nodeExe}`);

  console.log(`\nStaged resources in ${STAGE}`);
}

main().catch((err) => {
  console.error('Staging failed:', err);
  process.exit(1);
});

/**
 * Bundle the local server + its API handlers into one ESM file.
 *
 * The API handlers import without file extensions
 * (`'../../src/lib/health'`), which Vite resolves but strict Node
 * ESM does not. esbuild resolves them, strips TypeScript types, and
 * emits `server/dist/main.mjs` (plus `verify-auth.mjs`) that Node and the
 * Tauri sidecar can run with no build-time tooling present.
 *
 * `node:*` builtins stay external; nothing else is.
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');
const OUTDIR = resolvePath(ROOT, 'server/dist');

// esbuild's JS API spawns a long-lived service over pipes. Some sandboxed dev
// shells deny that spawn (`spawn EPERM`), so run its CLI bin through inherited
// stdio instead — same result, and it works in a normal terminal too.
const require = createRequire(import.meta.url);
const ESBUILD_BIN = resolvePath(dirname(require.resolve('esbuild')), '..', 'bin', 'esbuild');

// Some bundled CommonJS dependencies (iconv-lite / safer-buffer) call
// `require('buffer')`. In an ESM output there is no ambient `require`, so
// provide one backed by createRequire before esbuild's helpers run.
const BANNER =
  "import { createRequire as __bhCreateRequire } from 'node:module'; const require = __bhCreateRequire(import.meta.url);";

// Build into a temporary directory first; a failed bundle must never destroy
// the current working server/dist.
// Stage inside the project so restricted shells that can write the workspace
// but not the OS temp directory can still run a local build.
const STAGE = await mkdtemp(join(ROOT, 'server', '.dist-build-'));
try {
  const result = spawnSync(
    process.execPath,
    [
      ESBUILD_BIN,
      resolvePath(ROOT, 'server/main.mjs'),
      resolvePath(ROOT, 'server/verify-auth.mjs'),
      '--bundle',
      '--platform=node',
      '--target=node22',
      '--format=esm',
      `--outdir=${STAGE}`,
      // Keep the .mjs extension so Node treats the output as ESM.
      '--out-extension:.js=.mjs',
      // Extensionless TS specifiers are the whole reason for bundling.
      '--resolve-extensions=.ts,.tsx,.mjs,.js,.json',
      // Node builtins must stay runtime imports.
      '--external:node:*',
      '--legal-comments=none',
      '--log-level=info',
      `--banner:js=${BANNER}`,
    ],
    { cwd: ROOT, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`Bundle failed (esbuild exit ${result.status ?? 'unknown'})`);
    process.exitCode = 1;
  } else {
    const built = await readdir(STAGE);
    if (!built.includes('main.mjs') || !built.includes('verify-auth.mjs')) {
      throw new Error(`Unexpected bundle output: ${built.join(', ') || '(empty)'}`);
    }
    // Replace the whole output directory only after a successful build, so
    // stale bundles, sample scripts and local databases from older builds
    // cannot linger in server/dist.
    await rm(OUTDIR, { recursive: true, force: true });
    await cp(STAGE, OUTDIR, { recursive: true });
    console.log(`Bundled ${built.sort().join(', ')} -> ${OUTDIR}`);
  }
} finally {
  await rm(STAGE, { recursive: true, force: true });
}

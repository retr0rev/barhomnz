/**
 * Bundle the local server + its API handlers into one ESM file.
 *
 * The API handlers import without file extensions
 * (`'../../src/lib/health'`), which Vite resolves but strict Node
 * ESM does not. esbuild resolves them, strips TypeScript types, and
 * emits a single `server/dist/server.mjs` that Node and the Tauri
 * sidecar can run with no build-time tooling present.
 *
 * `node:*` builtins stay external; nothing else is.
 */
import { build } from 'esbuild';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');

const result = await build({
  entryPoints: [
    resolvePath(ROOT, 'server/main.mjs'),
    resolvePath(ROOT, 'server/verify-auth.mjs'),
  ],
  outdir: resolvePath(ROOT, 'server/dist'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // Some bundled CommonJS dependencies (iconv-lite / safer-buffer) call
  // `require('buffer')`. In an ESM output there is no ambient `require`, so
  // provide one backed by createRequire before esbuild's helpers run.
  banner: {
    js: "import { createRequire as __bhCreateRequire } from 'node:module'; const require = __bhCreateRequire(import.meta.url);",
  },
  // Keep the .mjs extension so Node treats the output as ESM.
  outExtension: { '.js': '.mjs' },
  // Extensionless TS specifiers are the whole reason for bundling.
  resolveExtensions: ['.ts', '.tsx', '.mjs', '.js', '.json'],
  // Node builtins must stay runtime imports.
  external: ['node:*'],
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'info',
});

if (result.errors.length > 0) {
  console.error('Bundle failed:', result.errors);
  process.exit(1);
}
console.log('Bundled ->', resolvePath(ROOT, 'server/dist'));

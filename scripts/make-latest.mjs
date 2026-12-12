/**
 * Build the updater feed (`latest.json`) from a signed NSIS build.
 *
 * Usage: node scripts/make-latest.mjs <version> [notes]
 *
 * The signature is read straight from the `.sig` produced by
 * `tauri build` — never hand-copied, because one wrong character makes the
 * updater reject the package.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const version = process.argv[2];
if (!version) {
  console.error('usage: node scripts/make-latest.mjs <version> [notes]');
  process.exit(1);
}

const notes = process.argv[3] ?? '';
const nsisDir = join('src-tauri', 'target', 'release', 'bundle', 'nsis');
const installer = `Barhomnz_${version}_x64-setup.exe`;
const signature = readFileSync(join(nsisDir, `${installer}.sig`), 'utf8').trim();

const feed = {
  version,
  pub_date: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  notes,
  platforms: {
    'windows-x86_64': {
      signature,
      url: `https://github.com/retr0rev/barhomnz/releases/download/v${version}/${installer}`,
    },
  },
};

writeFileSync(join('release', 'latest.json'), `${JSON.stringify(feed, null, 2)}\n`);
console.log(`release/latest.json → ${version} (${signature.length} byte signature)`);

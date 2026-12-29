import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const assets = ['webui.js', 'webui.css'];
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
  console.error('Usage: node scripts/build-webui.mjs [--check]');
  process.exit(2);
}
const check = args[0] === '--check';

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Only the two hand-written browser assets belong in either directory.
function inspect(dir) {
  const path = resolve(root, dir);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && dir === 'dist') return new Set();
  if (!stat?.isDirectory()) fail(`Expected a directory at ${dir}/`);
  const entries = readdirSync(path, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !assets.includes(entry.name)) fail(`Unexpected entry in ${dir}/: ${entry.name}`);
  }
  return new Set(entries.map(entry => entry.name));
}

const sources = inspect('webui');
const outputs = inspect('dist');
for (const name of assets) {
  if (!sources.has(name)) fail(`Missing source webui/${name}`);
}
if (!check) mkdirSync(resolve(root, 'dist'), { recursive: true });
for (const name of assets) {
  const source = readFileSync(resolve(root, 'webui', name));
  const target = resolve(root, 'dist', name);
  if (outputs.has(name) && source.equals(readFileSync(target))) continue;
  if (check) fail(`dist/${name} is missing or out of sync. Run "npm run build:webui".`);
  writeFileSync(target, source);
}
console.log('OK: dist/webui.js and dist/webui.css match webui/ byte for byte.');

// Reviewed runtime subset. Commit the generated files so source checkouts,
// npm pack --ignore-scripts and offline installs all use the same bytes.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ws = resolve(import.meta.dirname, '..');
const op = resolve(ws, '../cortico-world-dynamic-operator');
const write = process.argv[2] === '--write';
assert.ok(write || process.argv[2] === '--check', 'Use --check or --write');
function bytes(root, path) {
  const file = join(root, path);
  assert.ok(lstatSync(file).isFile(), 'Expected a regular file: ' + path);
  return readFileSync(file);
}
const a = JSON.parse(bytes(ws, 'package.json'));
const b = JSON.parse(bytes(op, 'package.json'));
assert.equal(b.version, a.version, 'Workspace and operator must ship together');
assert.equal(b.license, a.license);
assert.equal(b.cortico.api, 6);
for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
  assert.deepEqual(Object.keys(b[key] ?? {}), [], 'Review new operator dependencies');
}
const expected = new Map();
for (const path of ['ENV_PROMPT.md', 'CHANGELOG.md', 'LICENSE', 'LICENSES/MIT.txt', 'LICENSES/LicenseRef-rtmhjx-Commercial.txt']) {
  expected.set('operator/' + path, bytes(op, path));
}
for (const [dir, pattern] of [
  ['src', /^[a-z-]+[.]mjs$/],
  ['experience-cards', /^(?:index[.]json|[a-z-]+[.]md)$/],
  ['dist', /^webui[.](?:css|js)$/],
]) {
  for (const name of readdirSync(join(op, dir))) {
    assert.match(name, pattern, 'Review unexpected operator resource: ' + name);
    const path = dir + '/' + name;
    expected.set(dir === 'dist' ? path : 'operator/' + path, bytes(op, path));
  }
}
for (const key of ['webUiClient', 'webUiStyle']) {
  assert.equal(a.cortico[key], b.cortico[key]);
  assert.ok(expected.has(a.cortico[key]));
}
const prompt = [ws, op].map(dir => bytes(dir, 'ENV_PROMPT.md').toString().trim()).join('\n') + '\n';
expected.set('PROFILE_PROMPT.md', Buffer.from(prompt));
function checkTree(path) {
  const file = join(ws, path);
  if (!existsSync(file)) return;
  const stat = lstatSync(file);
  if (stat.isDirectory()) {
    for (const name of readdirSync(file)) checkTree(path + '/' + name);
    return;
  }
  assert.ok(stat.isFile() && expected.has(path), 'Unexpected embedded resource: ' + path);
}
for (const path of ['operator', 'dist', 'PROFILE_PROMPT.md']) checkTree(path);
for (const [path, data] of expected) {
  const dest = join(ws, path);
  if (existsSync(dest) && bytes(ws, path).equals(data)) continue;
  assert.ok(write, 'Stale embedded operator file ' + path + '. Run npm run sync:operator');
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, data);
}
console.log(b.name + '@' + b.version + ' · ' + expected.size + ' embedded resources verified');

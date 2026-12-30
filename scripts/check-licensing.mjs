#!/usr/bin/env node
/** Check distribution metadata. The maintainer must verify authorship and signed grants separately. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dual = '(AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial)';
const files = ['LICENSE', 'LICENSES/MIT.txt', 'LICENSES/LicenseRef-rtmhjx-Commercial.txt'];
const text = (dir, name) => readFileSync(join(dir, name), 'utf8').replaceAll('\r\n', '\n');
const hash = s => createHash('sha256').update(s).digest('hex');
const json = (dir, name) => JSON.parse(text(dir, name));

function checkPublicLicense(dir) {
  const license = text(dir, 'LICENSE').trimEnd() + '\n';
  assert.equal(hash(license), '8486a10c4393cee1c25392769ddd3b2d6c242d6ec7928e1414efff7dfb2f07ef',
    'Expected the unmodified GNU AGPL v3 text in ' + dir);
}

function checkArchive(dir, pkg) {
  const args = ['pack', '--offline', '--ignore-scripts', '--dry-run', '--json'];
  const out = execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'npm',
    process.platform === 'win32' ? ['/d', '/c', 'npm.cmd', ...args] : args,
    { cwd: dir, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const [pack] = JSON.parse(out);
  assert.equal(pack.name, pkg.name);
  assert.equal(pack.version, pkg.version);
  const required = [...files, 'README.md'];
  if (pkg.name === 'cortico-world-self-evolution') {
    required.push(...files.map(file => 'operator/' + file));
  }
  for (const file of required) {
    const entry = pack.files.find(item => item.path === file);
    assert.ok(entry?.size > 0, pkg.name + ' does not ship ' + file);
  }
}

export function verifyLicenses({ pack = false } = {}) {
  const policy = json(root, 'licensing.json');
  assert.match(policy.baselineCommit, /^[a-f0-9]{40}$/);
  assert.ok(policy.components.length > 0, 'The licensing scope must be explicit');
  checkPublicLicense(root);
  const cla = text(root, 'CLA.md');
  assert.equal(hash(cla), '26171e7ca7cc289f014e637e6a1b2abf2e63be8777bb9cf0d75f071086a68470',
    'The CLA text changed. Review the agreement version and signing instructions.');
  for (const path of ['CONTRIBUTING.md', '.github/pull_request_template.md']) {
    assert.match(text(root, path), /rtmhjx CLA v1\.0.*CLA\.md/, path);
  }
  if (policy.rootMitSha256) {
    assert.equal(hash(text(root, files[1])), policy.rootMitSha256);
    assert.ok(text(root, files[2]).includes(policy.baselineCommit));
  }
  const scope = new Map();
  for (const item of policy.components) {
    assert.match(item.path, /^(?:\.|packages\/[a-z0-9-]+)$/);
    assert.ok(!scope.has(item.path), 'Duplicate component ' + item.path);
    scope.set(item.path, item);
    const dir = join(root, item.path);
    const pkg = json(dir, 'package.json');
    assert.equal(pkg.name, item.name);
    assert.equal(pkg.license, dual, pkg.name);
    if (pkg.name === 'cortico-world-self-evolution') {
      const source = join(root, 'packages/cortico-world-dynamic-operator');
      for (const rel of files) {
        assert.equal(text(dir, 'operator/' + rel), text(source, rel), 'Embedded operator notice mismatch: ' + rel);
      }
    }
    assert.notEqual(pkg.version, item.previousVersion, 'Do not relabel an existing release');
    assert.equal(pkg.version, item.currentVersion ?? item.firstVersion, 'Check the release record for ' + item.name);
    checkPublicLicense(dir);
    assert.equal(hash(text(dir, files[1])), item.mitSha256, 'Historical MIT notice changed in ' + item.path);
    const option = text(dir, files[2]);
    for (const value of [item.name, item.previousVersion, item.firstVersion, policy.baselineCommit, 'LicenseRef-rtmhjx-Commercial']) {
      assert.ok(option.includes(value), 'Missing scope detail ' + value + ' in ' + item.path);
    }
    assert.ok(text(root, 'LICENSING.md').includes('[' + item.name + '](' + item.path + '/package.json)'), item.name);
    assert.ok(text(dir, 'README.md').includes(files[2]), 'Missing commercial notice link in ' + item.path);
    assert.ok(pkg.files.includes('LICENSES') && pkg.files.includes('LICENSE'), pkg.name);
    if (pack) checkArchive(dir, pkg);
  }
  const app = join(root, 'package.json');
  if (existsSync(app) && !scope.has('.')) {
    assert.equal(json(root, 'package.json').license, 'AGPL-3.0-only', 'Desktop license changed');
  }
  if (existsSync(join(root, 'packages'))) {
    for (const name of readdirSync(join(root, 'packages'))) {
      const path = 'packages/' + name;
      const dir = join(root, path);
      if (!existsSync(join(dir, 'package.json'))) continue;
      const licensed = json(dir, 'package.json').license?.includes('LicenseRef-rtmhjx-Commercial') || existsSync(join(dir, files[2]));
      assert.equal(licensed, scope.has(path), 'Check the licensing scope of ' + path);
    }
  }
  return scope;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pack = process.argv.includes('--pack');
  const scope = verifyLicenses({ pack });
  console.log('Verified ' + scope.size + ' component licenses' + (pack ? ' and npm package contents' : ''));
}

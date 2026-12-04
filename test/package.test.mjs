import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function collectMjsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await collectMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full);
  }
  return files;
}

function extractImportSpecifiers(source) {
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const specifiers = [];
  const staticRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      specifiers.push(match[1]);
    }
  }
  return specifiers;
}

test('T-pkg: package.json aligns with Cortina spec, has zero third-party deps, and src only imports node:/relative modules', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^2\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/);
  for (const requiredFile of ['src', 'assets', 'skills', 'ENV_PROMPT.md', 'describe.json', 'CHANGELOG.md', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(requiredFile), `package.json files missing ${requiredFile}`);
  }
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.equal(pkg.cortico.displayName, '自我进化');
  assert.equal(pkg.cortico.icon, 'assets/icon.svg');
  assert.equal(pkg.cortico.describe, 'describe.json');
  assert.deepEqual(pkg.cortico.tags, ['apps', 'internet', 'injection-risk', 'unsafe']);
  assert.equal(existsSync(join(repoRoot, pkg.cortico.icon)), true);
  assert.equal(existsSync(join(repoRoot, pkg.cortico.describe)), true);

  const changelog = await readFile(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\]`, 'm'));

  assert.equal(existsSync(join(repoRoot, pkg.cortico.webUiClient)), true);
  assert.equal(pkg.cortico.webUiStyle, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  assert.ok(!pkg.keywords.includes('d' + 'sh'));
  assert.ok(!pkg.files.includes('npm-shrinkwrap.json'));
  assert.doesNotMatch(pkg.description, /sub-agent/i);
  assert.doesNotMatch(pkg.cortico.locales.zh.description, /子代理协同/);
  assert.doesNotMatch(pkg.cortico.locales.en.description, /sub-agent/i);
  assert.equal(existsSync(join(repoRoot, 'npm-shrinkwrap.json')), false);
  assert.equal(existsSync(join(repoRoot, 'node_modules')), false);

  const srcFiles = await collectMjsFiles(join(repoRoot, 'src'));
  assert.ok(srcFiles.length > 0);
  for (const file of srcFiles) {
    const content = await readFile(file, 'utf8');
    const specifiers = extractImportSpecifiers(content);
    for (const spec of specifiers) {
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
        `Unexpected import specifier "${spec}" in ${file}`,
      );
    }
  }
});

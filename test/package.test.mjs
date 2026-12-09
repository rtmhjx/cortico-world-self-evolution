import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function extractImportSpecifiers(source) {
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const staticRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  return [staticRe, dynamicRe].flatMap(re => Array.from(cleaned.matchAll(re), match => match[1]));
}

test('T-pkg: package.json aligns with Cortina spec, has zero third-party deps, and src only imports node:/relative modules', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^2\.\d+\.\d+$/);
  for (const requiredFile of ['bin', 'src', 'assets', 'skills', 'ENV_PROMPT.md', 'describe.json', 'CHANGELOG.md', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(requiredFile), `package.json files missing ${requiredFile}`);
  }
  assert.equal(pkg.bin?.['cortico-wse'], './bin/cortico-wse.mjs');
  assert.equal(existsSync(join(repoRoot, pkg.bin['cortico-wse'])), true);
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.equal(pkg.cortico.displayName, '超级智能体？');
  assert.equal(pkg.cortico.locales.zh.displayName, '超级智能体？');
  assert.equal(pkg.cortico.locales.en.displayName, 'Super Agent?');
  assert.equal(pkg.cortico.icon, 'assets/icon.svg');
  assert.equal(pkg.cortico.describe, 'describe.json');
  assert.deepEqual(pkg.cortico.tags, ['apps', 'unsafe']);
  assert.equal(existsSync(join(repoRoot, pkg.cortico.icon)), true);
  assert.equal(existsSync(join(repoRoot, pkg.cortico.describe)), true);

  const changelog = await readFile(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\]`, 'm'));

  assert.equal(pkg.cortico.webUiClient, undefined);
  assert.equal(pkg.cortico.webUiStyle, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  assert.ok(!pkg.keywords.includes('dsh'));
  assert.ok(!pkg.files.includes('npm-shrinkwrap.json'));
  assert.doesNotMatch(pkg.description, /sub-agent/i);
  assert.doesNotMatch(pkg.cortico.locales.zh.description, /子代理协同/);
  assert.doesNotMatch(pkg.cortico.locales.en.description, /sub-agent/i);
  assert.equal(existsSync(join(repoRoot, 'npm-shrinkwrap.json')), false);
  assert.equal(existsSync(join(repoRoot, 'node_modules')), false);

  const srcFiles = await Array.fromAsync(glob('{src,bin}/**/*.mjs', { cwd: repoRoot }));
  assert.ok(srcFiles.length > 0);
  for (const file of srcFiles) {
    const content = await readFile(join(repoRoot, file), 'utf8');
    const specifiers = extractImportSpecifiers(content);
    for (const spec of specifiers) {
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
        `Unexpected import specifier "${spec}" in ${file}`,
      );
    }
  }
});

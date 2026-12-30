import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { npm, read, RELEASE } from '../scripts/public-install.mjs';
import { mergeWorkspaceConfig } from '../scripts/merge-workspace-config.mjs';

const root = mkdtempSync(join(tmpdir(), 'workspace-npm-'));
const name = 'cortico-world-self-evolution';
const source = resolve(import.meta.dirname, '../packages', name);
const installed = join(root, 'node_modules', name);
let definition, createWorld, pkg, meta;

before(async () => {
  const home = join(root, 'home');
  mkdirSync(home);
  [meta] = JSON.parse(npm(['pack', '--json', '--pack-destination', root], source, home));
  writeFileSync(join(root, 'package.json'), '{"private":true}');
  npm(['install', '--prefix', root, '--package-lock=false', './' + meta.filename], root, home);
  pkg = read(join(installed, 'package.json'));
  ({ default: definition, createWorld } = await import(pathToFileURL(join(installed, pkg.main))));
});
after(() => rmSync(root, { recursive: true, force: true }));

function context(cfg) {
  const botDir = mkdtempSync(join(root, 'host-'));
  const dataDir = join(botDir, 'data');
  mkdirSync(dataDir);
  return { id: 'workspace', botDir, dataDir, repoRoot: botDir, packageDir: installed,
    cfg: { ...definition.defaults(), enabled: true, loginShell: false, useScope: false, ...cfg } };
}

test('the public npm tarball is self-contained with one operator and both license notices', () => {
  assert.equal(pkg.version, RELEASE);
  assert.equal(pkg.name, name);
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(definition.id, 'workspace');
  assert.equal(definition.create, createWorld);
  assert.equal(definition.defaults().enabled, false);
  assert.equal(definition.defaults().operator.enabled, false);
  assert.equal(definition.describe.tools.length, 6);
  assert.deepEqual(read(join(installed, 'describe.json')).tools, definition.describe.tools);
  assert.equal(meta.files.filter(f => f.path.endsWith('src/bridge.mjs')).length, 1);
  assert.ok(!meta.files.some(f => f.path.includes('operator/operator/') || f.path.includes('node_modules/')));
  for (const rel of [pkg.cortico.webUiClient, pkg.cortico.webUiStyle, 'PROFILE_PROMPT.md', 'operator/src/subprocess-worker.mjs',
    'operator/experience-cards/index.json', 'LICENSE', 'operator/LICENSE', 'operator/LICENSES/MIT.txt',
    'operator/LICENSES/LicenseRef-rtmhjx-Commercial.txt']) assert.ok(existsSync(join(installed, rel)), rel);
});

test('default, omitted and disabled sections preserve config, handlers, prompt, permissions and injection', async t => {
  for (const operator of [undefined, {}, { registryPath: 'missing.json' }, { enabled: false, registryPath: 'missing.json' }]) {
    const ctx = context({ operator, permissions: ['read'] });
    definition.preflight(ctx);
    const world = createWorld(ctx, { toolImpls: { workspace_read: async () => 'ok' } });
    t.after(() => world.stop());
    await world.start({});
    assert.deepEqual(world.tools().map(t => t.name), ['workspace_read', 'workspace_search']);
    assert.deepEqual([...world.config.permissions], ['read']);
    assert.equal(await world.handlers.get('workspace_read')({}), 'ok');
    assert.doesNotMatch(world.renderEnvPrompt(), /world_operator/);
    assert.ok(!world.webUi().invoke);
    assert.ok(!existsSync(join(ctx.dataDir, 'dynamic-operator-rules.json')));
  }
  for (const operator of [false, null, [], 'yes', { enabled: 'false' }]) {
    assert.throws(() => definition.preflight(context({ operator })), /workspace[.]operator/);
  }
});

test('migrated workspace accepts an opt-in child by IPC, preserving existing permissions and the same owner', async t => {
  const migrated = mergeWorkspaceConfig({ worlds: {
    workspace: { enabled: true, permissions: ['read'] },
    'world-operator': { enabled: true, registry: [{ id: 'sample', modulePath: './sample.mjs' }] },
  } });
  const ctx = context(migrated.worlds.workspace);
  writeFileSync(join(ctx.botDir, 'sample.mjs'), `export default {
    id: 'sample', create() { return { id: 'sample', tools: () => [{
      name: 'sample_advice', parameters: { type: 'object' }, description: 'Sample',
      handler: async () => JSON.stringify({ok:true, value:12}),
    }], async start() {}, async stop() {} }; },
  };`);
  definition.preflight(ctx);
  const world = definition.create(ctx);
  t.after(() => world.stop());
  await world.start({});
  assert.equal(world.id, 'workspace');
  assert.deepEqual(world.tools().map(t => t.name), ['workspace_read', 'workspace_search', 'world_operator']);
  assert.equal(world.webUi().promptDocs.length, 1);
  assert.match(world.renderEnvPrompt(), /world_operator/);
  assert.equal(world.renderEnvPrompt().match(/world_operator/g).length, 1);
  const bridge = world.handlers.get('world_operator');
  const catalog = JSON.parse(await bridge({ action: 'catalog' }));
  assert.equal(catalog.bundledExperienceCards.length, 6);
  assert.equal(catalog.catalog[0].id, 'sample');
  const result = JSON.parse(await bridge({ action: 'exec', id: 'sample', tool: 'sample_advice' }));
  assert.equal(result.autoUnmounted, true);
  assert.equal(JSON.parse(result.output).value, 12);
  await world.stop();
  await world.start({});
  assert.deepEqual(JSON.parse(await bridge({ action: 'status' })).mounted, []);
});

test('an alias cannot recursively start this workspace or its bridge', async t => {
  for (const path of ['src/world.mjs', 'operator/src/world.mjs']) {
    const ctx = context({ permissions: [], operator: { enabled: true, registry: [
      { id: 'alias', modulePath: join(installed, path) },
    ] } });
    const world = definition.create(ctx);
    t.after(() => world.stop());
    await world.start({});
    const result = await world.handlers.get('world_operator')({ action: 'mount', id: 'alias' });
    assert.equal(result.failed, true);
    assert.match(result.text, /Do not nest/);
    assert.deepEqual(JSON.parse(await world.handlers.get('world_operator')({ action: 'status' })).mounted, []);
  }
});

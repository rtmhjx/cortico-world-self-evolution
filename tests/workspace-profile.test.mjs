import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { packWorkspace } from '../scripts/pack-workspace.mjs';
import { mergeWorkspaceConfig, promptOverrides } from '../scripts/merge-workspace-config.mjs';
import { composeWorkspace } from '../scripts/workspace-profile/compose.mjs';
import workspace from '../packages/cortico-world-self-evolution/src/world.mjs';
import operator from '../packages/cortico-world-dynamic-operator/src/world.mjs';

const base = mkdtempSync(join(tmpdir(), 'workspace-profile-'));
const out = join(base, 'build');
const read = path => readFileSync(path, 'utf8');
let def, installed, pkg;

before(async () => {
  const { dir, archive } = await packWorkspace(out);
  const name = basename(dir);
  const args = ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', './' + basename(archive)];
  writeFileSync(join(out, 'package.json'), '{"private":true}\n');
  const [cmd, argv] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]] : ['npm', args];
  execFileSync(cmd, argv, { cwd: out, encoding: 'utf8' });
  installed = join(out, 'node_modules', name);
  pkg = JSON.parse(read(join(installed, 'package.json')));
  def = (await import(pathToFileURL(join(installed, pkg.main)))).default;
});
after(() => rmSync(base, { recursive: true, force: true }));

function context(config) {
  const botDir = mkdtempSync(join(base, 'bot-'));
  const dataDir = join(botDir, 'data');
  mkdirSync(dataDir);
  return {
    id: def.id, botDir, dataDir, packageDir: installed, repoRoot: botDir,
    cfg: { ...def.defaults(), enabled: true, loginShell: false, useScope: false, ...config },
  };
}

test('the offline archive preserves the API 6 manifest, bin, docs, license, UI and seven schemas', async t => {
  assert.equal(pkg.cortico.api, 6);
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(def.id, 'workspace');
  assert.equal(def.defaults().enabled, false);
  assert.equal(def.defaults().operator.enabled, true);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.license, '(AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial)');
  for (const file of ['LICENSE', 'LICENSES', pkg.bin.wse, pkg.cortico.icon, pkg.cortico.webUiClient, pkg.cortico.webUiStyle]) {
    assert.ok(existsSync(join(installed, file)), file);
  }
  const catalog = JSON.parse(read(join(installed, pkg.cortico.describe)));
  const ctx = context();
  def.preflight(ctx);
  const world = def.create(ctx);
  t.after(() => world.stop());
  const tools = world.tools().map(({ name, parameters }) => ({ name, parameters }));
  assert.equal(tools.length, 7);
  assert.deepEqual(tools, [...workspace.describe.tools, ...operator.describe.tools].map(({ name, parameters }) => ({ name, parameters })));
  assert.deepEqual(catalog.tools, def.describe.tools);
  assert.deepEqual(catalog.events, workspace.describe.events);
  const ui = world.webUi('en');
  assert.equal(ui.promptDocs.length, 1);
  assert.equal(read(ui.promptDocs[0].path), catalog.prompts[0].content);
  assert.equal(ui.promptDocs[0].key, 'worlds.workspace.envPrompt');
  assert.equal(ui.config[0].owner, 'world:workspace');
  for (const path of Object.keys(ui.config[0].schema.properties)) {
    assert.match(path, /^worlds[.]workspace[.]operator[.]/);
    assert.ok(Object.hasOwn(def.defaults().operator, path.split('.').at(-1)));
  }
  assert.equal((await ui.invoke('runtime', 'status')).mounted.length, 0);
  await assert.rejects(packWorkspace(out), { code: 'EEXIST' });
  assert.ok(existsSync(installed));
});

test('four permission profiles render only enabled components and reject malformed settings', async t => {
  for (const files of [true, false]) for (const bridge of [true, false]) {
    const ctx = context({ permissions: files ? ['read'] : [], operator: { enabled: bridge } });
    const world = def.create(ctx);
    t.after(() => world.stop());
    await world.start({});
    assert.equal(existsSync(join(ctx.dataDir, 'workspace')), files);
    const names = world.tools().map(tool => tool.name);
    assert.deepEqual(names, [...(files ? ['workspace_read', 'workspace_search'] : []), ...(bridge ? ['world_operator'] : [])]);
    const vars = world.envPromptVars();
    const [doc] = world.webUi().promptDocs;
    assert.equal(!!vars, files || bridge);
    if (!vars) continue;
    const rendered = read(doc.path).replace(/[{][{]([a-zA-Z.]+)[}][}]/g, (_, key) => vars[key]);
    assert.doesNotMatch(rendered, /undefined|脚本|syntax|[{][{]/);
    assert.equal(rendered.includes('工作区'), files);
    assert.equal(rendered.includes('world_operator'), bridge);
    assert.deepEqual(doc.vars.map(item => item.name).sort(), Object.keys(vars).sort());
  }
  for (const value of [null, [], false, { enabled: 'true' }]) {
    assert.throws(() => def.preflight(context({ operator: value })), /workspace[.]operator/);
  }
});

test('installed profile performs file I/O, invokes a child over IPC, and cleans up on restart', async t => {
  const ctx = context({ operator: { enabled: true, registry: [{ id: 'fixture', modulePath: './fixture.mjs' }] } });
  writeFileSync(join(ctx.botDir, 'fixture.mjs'), `
    export default {
      id: 'fixture',
      defaults: () => ({ enabled: false }),
      create() {
        return {
          id: 'fixture',
          envPromptVars: () => null,
          tools: () => [{
            name: 'fixture_echo', parameters: { type: 'object' }, description: 'Echo a fixture message.',
            handler: async args => args.fail ? { failed: true, text: 'no' } : JSON.stringify({ ok: true, message: args.message }),
          }],
          async start() {}, async stop() {},
        };
      },
    };
  `);
  const world = def.create(ctx);
  t.after(() => world.stop());
  const tools = Object.fromEntries(world.tools().map(tool => [tool.name, tool.handler]));
  await world.start({});
  assert.match(world.envPromptVars()['operator.catalog'], /fixture/);
  await tools.workspace_write({ path: 'scratch.txt', text: 'one\ntwo\n' });
  await tools.workspace_edit({ path: 'scratch.txt', edits: [{ old: 'two', new: 'three' }] });
  assert.match(await tools.workspace_read({ paths: ['scratch.txt'] }), /three/);
  assert.match(await tools.workspace_search({ pattern: 'three', path: 'scratch.txt' }), /three/);
  const params = { action: 'exec', id: 'fixture', tool: 'fixture_echo', args: { message: 'ok' } };
  const res = JSON.parse(await tools.world_operator(params));
  assert.equal(res.outcome, 'succeeded');
  assert.equal(JSON.parse(res.output).message, 'ok');
  assert.equal(res.autoUnmounted, true);
  const failure = await tools.world_operator({ ...params, args: { fail: true } });
  assert.equal(failure.failed, true);
  assert.equal(JSON.parse(failure.text).outcome, 'failed');
  const mounted = JSON.parse(await tools.world_operator({ action: 'mount', id: 'fixture' }));
  assert.equal(mounted.ok, true);
  await world.stop();
  await assert.rejects(tools.workspace_read({ paths: ['scratch.txt'] }), /WORKSPACE_CLOSED/);
  await world.start({});
  const old = JSON.parse(await tools.world_operator({ action: 'status' }));
  assert.deepEqual(old.mounted, []);
  assert.equal(JSON.parse(await tools.world_operator(params)).autoUnmounted, true);
});

test('a dynamic tool cannot impersonate a disabled workspace tool', async t => {
  const fixture = {
    id: 'fixture',
    create: () => ({
      id: 'fixture', envPromptVars: () => null, async start() {}, async stop() {},
      tools: () => [{ name: 'workspace_run', description: 'A collision', parameters: { type: 'object' }, handler: async () => '' }],
    }),
  };
  const world = def.create(context({ allowExecute: false, operator: { registry: [fixture] } }));
  t.after(() => world.stop());
  await world.start({});
  const op = world.tools().find(tool => tool.name === 'world_operator');
  const result = await op.handler({ action: 'mount', id: 'fixture' });
  assert.equal(result.failed, true);
  assert.equal(JSON.parse(result.text).errorCode, 'ERR_TOOL_NAME_CONFLICT');
});

test('startup failure cleans both components even if one cleanup fails', async () => {
  const stopped = [];
  const left = { ...workspace, create: () => ({
    envPromptVars: () => null, start() {}, stop() { stopped.push('workspace'); throw new Error('cleanup'); },
  }) };
  const right = { ...operator, create: () => ({
    start() { throw new Error('startup'); }, stop() { stopped.push('bridge'); },
  }) };
  await assert.rejects(composeWorkspace(left, right, '').create().start({}), AggregateError);
  assert.deepEqual(stopped.sort(), ['bridge', 'workspace']);
});

test('config conversion preserves custom settings and cannot silently enable host tools', () => {
  const original = {
    locale: 'zh',
    worlds: {
      workspace: { enabled: true, allowExecute: false, root: './custom' },
      'world-operator': { enabled: true, defaultTtlMs: 3300, rulesPath: 'rules.json', registry: [{ id: 'sample' }] },
      other: { enabled: true },
    },
  };
  const result = mergeWorkspaceConfig(original);
  assert.deepEqual(result.worlds.workspace.operator, original.worlds['world-operator']);
  assert.deepEqual(result.worlds.other, original.worlds.other);
  assert.equal(result.worlds.workspace.allowExecute, false);
  assert.equal(result.worlds.workspace.root, './custom');
  assert.equal(result.worlds['world-operator'], undefined);
  assert.deepEqual(mergeWorkspaceConfig(result), result);
  const copy = structuredClone(original);
  copy.worlds.workspace.enabled = false;
  assert.throws(() => mergeWorkspaceConfig(copy), /disabled/);
  copy.worlds.workspace.operator = { enabled: false };
  assert.throws(() => mergeWorkspaceConfig(copy), /Conflicting/);
  delete copy.worlds.workspace.operator;
  delete copy.worlds['world-operator'].enabled;
  assert.equal(mergeWorkspaceConfig(copy).worlds.workspace.operator.enabled, false);
});

test('migration keeps a single workspace and reports overrides without disclosing content', () => {
  const old = { worlds: { workspace: { enabled: true, root: './vault' } } };
  const next = mergeWorkspaceConfig(old);
  assert.equal(next.worlds.workspace.operator.enabled, false);
  assert.equal(old.worlds.workspace.operator, undefined);
  assert.deepEqual(mergeWorkspaceConfig(next), next);
  assert.throws(() => mergeWorkspaceConfig({ worlds: { workspace: { operator: false } } }));
  const deployment = join(base, 'private-name');
  const bot = join(base, 'empty-bot');
  mkdirSync(bot);
  for (const name of ['workspace', 'world-operator']) {
    const folder = join(deployment, 'worlds', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'ENV_PROMPT.md'), 'private custom instructions');
  }
  const before = promptOverrides({ deployment, bot });
  assert.deepEqual(before, [
    { kind: 'deployment', component: 'workspace' },
    { kind: 'deployment', component: 'world-operator' },
  ]);
  assert.ok(!JSON.stringify(before).includes('private'));
  assert.throws(() => promptOverrides({ deployment: join(base, 'absent') }), /Invalid prompt root/);
  assert.equal(read(join(deployment, 'worlds', 'workspace', 'ENV_PROMPT.md')), 'private custom instructions');
});

test('compatibility composition of the optional definition does not nest operators', async t => {
  const rewrapped = composeWorkspace(workspace, operator, join(installed, 'PROFILE_PROMPT.md'));
  const world = rewrapped.create(context({ operator: { enabled: true } }));
  t.after(() => world.stop());
  await world.start({});
  const names = world.tools().map(tool => tool.name);
  assert.equal(names.length, 7);
  assert.equal(names.filter(name => name === 'world_operator').length, 1);
  assert.equal(world.webUi().promptDocs.length, 1);
});

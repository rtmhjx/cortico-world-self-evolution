// Real Cortico + bot definitions from the selected checkout, installed World entrypoints only.
// No Core loop, channel listener, desktop device, provider, external registry or production data.
import assert from 'node:assert/strict';
import { cpSync, globSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { RELEASE, TOOLKIT_BINS, check, choose, read, run, save } from './public-install.mjs';

const [kit, work, desktopRoot, output] = process.argv.slice(2);
const home = join(work, 'home');
const cortico = join(desktopRoot, 'vendor/cortico');
const lib = path => import(pathToFileURL(path).href);
const core = path => lib(join(cortico, 'src', path + '.ts'));
const manifest = read(join(kit, 'manifest.json'));
const { loadExtensions } = await core('extensions');
const { dryMountWorld, fakeLoadedConfig } = await core('extensions/dry-mount');
const { checkDescribe } = await core('extensions/describe-export');
const { withWorlds, WorldAssembly } = await core('world');
const { collectWorldContexts, assembleSystemSegments, joinSegments } = await core('core/prefix');
const rootOf = { cormini: join(cortico, 'bots/cormini'), coo: join(desktopRoot, 'packages/cortico-bot-coo') };
const locks = globSync('*/locks/base.json', { cwd: desktopRoot, exclude: ['node_modules', 'build'] });
assert.equal(locks.length, 1, '宿主应提供一份内核锁定清单');
const origin = read(join(desktopRoot, locks[0]));
const lock = origin.framework;
assert.equal(lock.version, read(join(cortico, 'package.json')).version);
const data = {
  upstream: lock.commit, step: manifest.step, version: manifest.version,
  api: manifest.api, cortico: read(join(cortico, 'package.json')).version,
  botVersion: read(join(rootOf.coo, 'package.json')).version, node: process.versions.node,
  platform: process.platform + '-' + process.arch, installations: 0, profiles: {}, warnings: [],
  instanceSchemaDifferences: {}, checks: [], excluded: ['live chat', 'real memory', 'LLM inference', 'real peer callback', 'mobile client', 'X11 / Windows desktop', 'Electron GUI'],
};
const installed = new Map();
const toText = value => typeof value === 'string' ? value : value.text;
const asJson = value => JSON.parse(toText(value));
const strings = text => [...text].length;
const spec = ({ name, description, parameters }) => ({ name, description, parameters });
const order = values => [...values].sort();
const install = (kitRoot, ...args) => run(process.execPath, [join(kitRoot, 'install.mjs'), ...args], work, home);
const testHost = { emit() {}, log() {} };
const tool = (world, name, args) => world.tools().find(t => t.name === name).handler(args, { signal: AbortSignal.timeout(10000) });

async function validateWorlds(ext, items, folder, tag) {
  assert.equal(ext.records.length, items.length);
  const seen = new Map();
  for (const item of items) {
    const record = ext.records.find(r => r.name === item.name);
    check(record?.loaded && record.worldId === item.id, '加载失败 ' + JSON.stringify(record));
    const def = ext.worlds.find(d => d.id === item.id);
    const path = join(folder, 'node_modules', item.name);
    const desc = read(join(path, 'describe.json'));
    const pkg = read(join(path, 'package.json'));
    const report = await dryMountWorld(def, {
      scratchDir: join(work, tag, 'dry', item.id), repoRoot: cortico, packageDir: path,
      hasWebUiClient: !!pkg.cortico.webUiClient, language: 'zh', takenToolNames: seen,
    });
    assert.deepEqual(report.failures, [], item.name + ' ' + report.failures.join('\n'));
    const catalogue = await checkDescribe('world', def, pkg.cortico.describe, { packageDir: path, scratchDir: join(work, tag, 'describe', item.id), repoRoot: cortico });
    assert.deepEqual(catalogue.failures, [], item.name + ' ' + catalogue.failures.join(', '));
    for (const message of catalogue.warnings) data.warnings.push(item.name + ': ' + message);
    for (const warning of report.warnings) data.warnings.push(item.name + ': ' + warning);
    const template = readFileSync(join(path, item.name === manifest.packages.combined.name ? 'PROFILE_PROMPT.md' : 'ENV_PROMPT.md'), 'utf8').trim();
    const doc = desc.prompts.find(p => p.role === 'envPrompt');
    assert.equal(doc?.content?.trim(), template, item.name + ' 环境模板与目录不一致');
    for (const name of item.tools) {
      check(!seen.has(name), '重复工具 ' + name);
      seen.set(name, item.id);
    }
  }
  return [...seen.keys()];
}

async function assemble(ext, items, folder, tag, botId, expected, optIn = false) {
  const packageDir = rootOf[botId];
  const { default: definition } = await lib(join(packageDir, botId === 'coo' ? 'src/index.ts' : 'index.ts'));
  const bot = withWorlds(definition, ext.worlds);
  const config = bot.defaults();
  const fragment = read(join(folder, 'worlds.example.json'));
  for (const item of items) {
    const section = config.worlds[item.id];
    check(section.enabled === false, item.id + ' 新装自动启用');
    Object.assign(section, fragment.worlds[item.id]);
    if (optIn) {
      assert.equal(section.operator.enabled, false);
      section.operator.enabled = true;
    }
  }
  const loaded = fakeLoadedConfig(config, { scratchDir: join(work, tag, botId), packageDir, repoRoot: cortico });
  // This fixture models adding these Worlds to a bot, not bundling the app's own channels.
  const assembly = new WorldAssembly(loaded, ext.worlds, []);
  const worlds = assembly.mounted;
  assert.deepEqual(assembly.missing.map(s => s.id), []);
  assert.deepEqual(order(worlds.map(w => w.id)), order(items.map(p => p.id)));
  const dirs = { deploymentDir: loaded.rootDir, packageDir };
  const { contexts, failed } = await collectWorldContexts(worlds, dirs);
  assert.deepEqual(failed.map(f => f.detail), []);
  assert.equal(contexts.length, worlds.length);
  const parts = await bot.build(loaded, worlds);
  try {
    const segments = await assembleSystemSegments({ persona: parts.persona, worlds, now: new Date(0), timezone: config.timezone, dirs });
    const prefix = joinSegments(segments);
    const main = parts.persona.declareSessions().find(s => s.label === 'main');
    const tools = main.tools();
    const worldTools = tools.filter(t => expected.includes(t.name));
    assert.deepEqual(order(worldTools.map(t => t.name)), order(expected));
    assert.equal(new Set(tools.map(t => t.name)).size, tools.length, botId + ' 主会话工具重名');
    const normalize = str => str.replaceAll(join(loaded.dataDir, 'workspace'), '/data/workspace');
    const normalized = contexts.map(c => normalize(c.envPrompt)).join('\n');
    const rendered = segments.filter(s => contexts.some(c => c.sourceKey === s.sourceKey)).map(s => normalize(s.text)).join('');
    const byWorld = {};
    for (const { id, envPrompt, sourceKey } of contexts) {
      const item = items.find(p => p.id === id);
      check(envPrompt.trim() && !envPrompt.includes('{{'), item.name + ' 环境段为空或变量未渲染');
      check(prefix.split(envPrompt).length === 2 && segments.filter(s => s.sourceKey === sourceKey).length === 1, item.name + ' 最终前缀缺失或重复');
      if (item.tools.includes('world_operator')) check(envPrompt.includes('world_operator'), '算子段遗漏');
      if (item.tools.includes('workspace_read')) check(envPrompt.includes('workspace'), '工作区环境段遗漏');
      const desc = read(join(folder, 'node_modules', item.name, 'describe.json'));
      if (optIn) {
        // One workspace package, compared to the independently installed
        // operator contract. No second World is mounted in this instance.
        desc.tools.push(...read(join(installed.get('operator').folder, 'node_modules',
          manifest.packages.operator.name, 'describe.json')).tools);
      }
      const runtime = worlds.find(w => w.id === id).tools();
      assert.deepEqual(order(runtime.map(t => t.name)), order(optIn ? expected : item.tools));
      for (const t of runtime) {
        const declared = desc.tools.find(d => d.name === t.name);
        const actual = JSON.parse(JSON.stringify(spec(t)));
        const reference = structuredClone(spec(declared));
        if (!isDeepStrictEqual(actual, reference)) {
          // Fast CUA advertises both drivers in the catalogue. Deployment defaults
          // and the Windows-only fastTarget field differ on an X11 instance.
          assert.equal(id, 'fast-cua', '目录与运行时漂移 ' + t.name);
          const changes = {};
          for (const [key, field] of Object.entries(actual.parameters.properties)) {
            const base = reference.parameters.properties[key];
            if (field.default !== base?.default) {
              changes[key] = field.default;
              base.default = field.default;
            }
          }
          if (reference.parameters.properties.fastTarget && !actual.parameters.properties.fastTarget) {
            changes.fastTarget = 'omitted for x11';
            delete reference.parameters.properties.fastTarget;
          }
          assert.deepEqual(actual, reference, '非默认值或平台差异 ' + t.name);
          data.instanceSchemaDifferences[t.name] = changes;
        }
      }
      byWorld[id] = { sourceKey, envChars: strings(envPrompt), normalizedEnvBytes: Buffer.byteLength(normalize(envPrompt)), schemaBytes: Buffer.byteLength(JSON.stringify(runtime.map(spec))), tools: runtime.length };
    }
    return {
      byWorld, tools: worldTools.length, hostTools: tools.length - worldTools.length,
      envChars: contexts.reduce((n, c) => n + strings(c.envPrompt), 0),
      normalizedEnvBytes: Buffer.byteLength(normalized), normalizedSegmentBytes: Buffer.byteLength(rendered),
      schemaBytes: Buffer.byteLength(JSON.stringify(worldTools.map(spec))),
    };
  } finally { await parts.onStop?.(); }
}

async function scenario(tag, profile, extras, cli = false) {
  const items = choose(manifest, profile, extras);
  const target = join(work, tag + '-initial');
  const folder = join(work, tag + '-extensions');
  install(kit, '--target', target, '--profile', profile, ...(extras ? ['--with', extras] : []), ...(cli ? ['--toolkit'] : []));
  assert.equal(existsSync(join(target, 'toolkit')), cli);
  renameSync(target, folder); // catches absolute local file dependencies and loader paths
  data.installations++;
  const ext = await loadExtensions(cortico, { dir: folder });
  const expected = await validateWorlds(ext, items, folder, tag);
  // WebUI assets are package-scoped. A dormant operator exposes no panel.
  assert.equal(ext.webUiAssets.length, items.filter(item => ['workspace', 'world-operator'].includes(item.id)).length,
    '算子 WebUI 资源挂载异常');
  const result = { packages: items.length, names: expected, bots: {} };
  for (const bot of Object.keys(rootOf)) result.bots[bot] = await assemble(ext, items, folder, tag, bot, expected);
  data.profiles[tag] = result;
  installed.set(tag, { ext, folder, items });
}

await scenario('minimal', 'minimal');
await scenario('split', 'split');
await scenario('legacyFull', 'split', 'peer,mobile,desktop');
await scenario('full', 'minimal', 'peer,mobile,desktop');
for (const name of ['operator', 'workspace', 'worker', 'mobile', 'desktop']) await scenario(name, name);
await scenario('workspaceWorker', 'workspace', 'peer', true);

data.workspaceOptIn = {};
for (const bot of Object.keys(rootOf)) {
  const { ext, folder, items } = installed.get('workspace');
  const reference = data.profiles.minimal.bots[bot];
  const result = await assemble(ext, items, folder, 'workspace-opt-in', bot, data.profiles.minimal.names, true);
  for (const field of ['normalizedEnvBytes', 'normalizedSegmentBytes', 'schemaBytes', 'tools']) {
    assert.equal(result[field], reference[field], field + ' differs from combined profile');
  }
  data.workspaceOptIn[bot] = result;
}
data.checks.push('workspace.explicit-operator-both-bots');

function fixture(tag, id, patch = {}, extra = {}) {
  const { ext, folder, items } = installed.get(tag);
  const def = ext.worlds.find(d => d.id === id);
  const pkg = items.find(p => p.id === id);
  const packageDir = join(folder, 'node_modules', pkg.name);
  const botDir = join(work, tag, 'fixture', id);
  const dataDir = join(botDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const cfg = { ...def.defaults(), enabled: true, ...patch };
  const ctx = { id, cfg, timezone: 'UTC', botName: 'fixture', botDir, dataDir, packageDir, repoRoot: cortico,
    secret: () => '', storeSecret: () => assert.fail('unexpected secret write'), persist: p => Object.assign(cfg, p), ...extra };
  def.preflight?.(ctx);
  return { world: def.create(ctx), packageDir, botDir, dataDir };
}

async function workspace(tag) {
  // No login shell, active user bus, or external workspace involved.
  const { world, dataDir } = fixture(tag, 'workspace', { loginShell: false, useScope: false });
  const call = (op, args) => tool(world, 'workspace_' + op, args);
  const path = 'offline-fixture.txt';
  await world.start(testHost);
  try {
    await call('write', { path, text: 'alpha\n' });
    assert.match(toText(await call('read', { paths: [path] })), /alpha/);
    await call('edit', { path, edits: [{ old: 'alpha', new: 'beta' }] });
    assert.equal(readFileSync(join(dataDir, 'workspace', path), 'utf8'), 'beta\n');
    assert.match(toText(await call('search', { path: '.', pattern: 'beta' })), /offline-fixture/);
    assert.match(toText(await call('run', { steps: [{ command: process.execPath, args: ['-p', '6*7'] }] })), /42/);
    const jobs = await call('job', { action: 'list' });
    check(!jobs.failed && toText(jobs), 'workspace_job list 未返回结果');
    data.checks.push(tag + '.workspace.six-tools');
  } finally { await world.stop({ cancelAll: true }); }
}

async function operator(tag, combined) {
  const id = 'fixture';
  const modulePath = join(work, tag, 'sample.mjs');
  // Only these synthetic handlers live in the child. The public bridge itself
  // runs from the installed package, with IPC and no device connections.
  writeFileSync(modulePath, `export default {
    id: 'fixture', defaults: () => ({ enabled: true }),
    create() { return {
      id: 'fixture', envPromptVars: () => ({}), start() {}, stop() {},
      tools: () => [{ name: 'fixture_echo', tags: ['read'], description: 'Test receipt',
        parameters: { type: 'object', properties: { phase: {type:'string'}, outcome:{type:'string'} } },
        handler: async input => JSON.stringify({ ...input, pid: process.pid }) },
        { name: 'coodock_use', tags: ['act'], description: 'Simulated queue',
          parameters: { type: 'object', properties: {} },
          handler: async () => JSON.stringify({ phase: 'queued', outcome: 'pending',
            output: JSON.stringify({ phase: 'completed', outcome: 'succeeded' }) }) },
        { name: 'cua_status', tags: ['read'], description: 'Simulated observation',
          parameters: { type: 'object', properties: {} },
          handler: async () => JSON.stringify({ kind: 'observation', phase: 'completed', outcome: 'succeeded' }) }],
    }; },
  };`);
  const options = { enabled: true, registry: [{ id, modulePath, transport: 'ipc', toolNames: ['fixture_echo', 'coodock_use', 'cua_status'] }] };
  const { world } = fixture(tag, combined ? 'workspace' : 'world-operator', combined ? { operator: options } : options);
  const invoke = async (action, fields = {}) => asJson(await tool(world, 'world_operator', { action, ...fields }));
  await world.start(testHost);
  try {
    const catalog = await invoke('catalog');
    assert.ok(catalog.catalog.some(p => p.id === id));
    assert.ok(catalog.bundledExperienceCards.length);
    assert.equal((await invoke('status')).mounted.length, 0);
    const mounted = await invoke('mount', { id });
    check(mounted.ok && mounted.tools.includes('fixture_echo'), JSON.stringify(mounted));
    for (const [phase, outcome] of [['queued','pending'], ['unknown','unknown'], ['blocked','needs_permission'], ['completed','succeeded']]) {
      const out = await invoke('call', { id, tool: 'fixture_echo', args: { phase, outcome } });
      assert.equal(out.outcome, outcome, JSON.stringify(out));
      assert.equal(out.phase, phase);
      check(JSON.stringify(out.output).includes('pid') && !JSON.stringify(out.output).includes(':' + process.pid + '}'), '子进程隔离失败');
    }
    const queue = await invoke('call', { id, tool: 'coodock_use', args: {} });
    const observed = await invoke('call', { id, tool: 'cua_status', args: {} });
    assert.deepEqual([queue.tool, queue.phase, queue.outcome], ['coodock_use', 'queued', 'pending']);
    assert.deepEqual([observed.tool, observed.kind, observed.outcome], ['cua_status', 'observation', 'succeeded']);
    if (tag === 'minimal') {
      logSample('world_operator', queue);
      logSample('world_operator', observed);
      logSample('world_operator', { output: queue });
      logSample('world_operator', { ...queue, tool: 'unrelated', output: observed });
    }
    await invoke('unmount', { id });
    const once = await invoke('exec', { id, tool: 'fixture_echo', args: { phase: 'accepted', outcome: 'pending' } });
    check(once.autoUnmounted && once.outcome === 'pending', 'exec 未按期释放或误报完成');
    assert.equal((await invoke('status')).mounted.length, 0);
    data.checks.push(tag + '.operator.ipc-mount-call-unmount-exec', tag + '.operator.preserve-receipts');
    data.guideCount = catalog.bundledExperienceCards.length;
  } finally { await world.stop({ cancelAll: true }); }
}

const calls = [];
function logSample(tool, receipt, failed = false) {
  calls.push({ ts: new Date(Date.now() - 1000).toISOString(), tool, receipt, failed });
}

function reviewWithToolkit() {
  const cwd = installed.get('workspaceWorker').folder;
  const sample = join(work, 'isolated-review');
  const runDir = join(sample, 'runs/main/trial');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'toolcalls.jsonl'), calls.map(c => JSON.stringify(c) + '\n').join(''));
  const cli = (name, ...args) => run('python3', ['-B', 'toolkit/bin/' + name, ...args], cwd, home, { EVO_DATA_DIR: sample });
  const report = JSON.parse(cli('evo', 'stats', '--data-dir', sample, '--json'));
  for (const rel of TOOLKIT_BINS) {
    if (process.platform !== 'win32') {
      for (const root of [kit, cwd]) {
        assert.ok(statSync(join(root, 'toolkit', rel)).mode & 0o100, '缺少可执行权限 ' + rel);
      }
    }
    if (rel.startsWith('bin/')) {
      const command = rel.slice(4);
      assert.equal(cli(command, '--version').trim(), command + ' ' + RELEASE);
    }
  }
  const registry = JSON.parse(cli('kit', 'ls', '--json')).skills;
  assert.deepEqual(order(registry.map(skill => skill.name)), ['disk-audit', 'dispatch']);
  for (const skill of registry) {
    assert.ok(skill.executable && statSync(join(cwd, 'toolkit', skill.smokeTest)).isFile());
  }
  const audit = JSON.parse(cli('kit', 'disk-audit', '--root', sample, '--json'));
  assert.equal(audit.read_only, true);
  assert.deepEqual(audit.scan_roots.map(path => realpathSync(path)), [realpathSync(sample)]);
  const counts = report.deviceOutcomes;
  const expected = {
    'desktop.planned': 1, 'desktop.pending': 1, 'desktop.unknown': 1, 'desktop.observed': 1,
    'mobile.pending': 2, 'mobile.needs_permission': 1, 'mobile.unknown': 1,
  };
  // Six direct results + two proxy results. The other two rows contain only
  // nested or unrelated device text and must never enter the device counts.
  assert.deepEqual(counts, expected, '工具链混淆了传输结果、设备效果或嵌套文本');
  assert.equal(report.summary.failedCalls, 3, '传输失败应单独保留');
  data.toolkit = { version: RELEASE, samples: calls.length, deviceOutcomes: counts, failedCalls: report.summary.failedCalls,
    preservesUnknown: true, ignoredNestedOrUnrelated: 2 };
  data.checks.push('toolkit.cli-versions', 'toolkit.read-only-disk-audit', 'toolkit.installed-review-and-registry', 'toolkit.planned-pending-needs-permission',
    'toolkit.failed-with-unknown-effect', 'toolkit.typed-operator-only');
}

async function devices() {
  const peer = fixture('legacyFull', 'peer-stream');
  const refused = await tool(peer.world, 'peer_report', {});
  check(refused.failed && asJson(refused).error === 'PEER_STREAM_NOT_STARTED', '没有回环服务时不得自报成功');
  data.checks.push('peer.disabled-callback');

  const { world, packageDir } = fixture('legacyFull', manifest.packages.mobile.id);
  const dock = (action, args = {}) => tool(world, 'coodock_use', { action, argsJson: JSON.stringify(args) });
  const actions = asJson(await dock('help')).actions;
  for (const action of ['capture', 'screen', 'camera', 'device_request', 'device_result', 'reply']) assert.ok(actions.includes(action));
  const { MobileStore } = await lib(join(packageDir, 'src/store.mjs'));
  const { NativeDeviceChannel } = await lib(join(packageDir, 'src/native-device.mjs'));
  world.host = testHost;
  world.store = new MobileStore(':memory:');
  try {
    const channel = world.nativeDevices = new NativeDeviceChannel(world.store);
    const device_id = 'phone';
    const operation_id = 'offline-capture';
    const poll = () => channel.poll({ device_id, capabilities: { capture: { screen: { active: true } } } });
    poll();
    const missing = await dock('screen', { device_id });
    assert.equal(asJson(missing).outcome, 'unavailable');
    assert.equal(poll().operations.length, 0, '读缓存触发了新请求');
    const queued = asJson(await dock('capture', { device_id, source: 'screen', wait_ms: 0, operation_id }));
    assert.deepEqual([queued.phase, queued.outcome], ['queued', 'pending']);
    const accepted = poll().operations;
    assert.equal(accepted.length, 1);
    channel.complete({ device_id, operation_id, result: { ok: false, state: 'needs_permission', permission: 'media_projection' } });
    const blocked = await dock('device_result', { operation_id });
    check(blocked.failed && !blocked.blobs && asJson(blocked).outcome === 'needs_permission', '缺少权限不得返回成功或帧');
    logSample('coodock_use', queued);
    logSample('coodock_use', asJson(blocked), true);
    // Cancellation after queuing is not proof of device failure.
    logSample('coodock_use', { phase: 'unknown', outcome: 'unknown', reason: 'wait_cancelled' }, true);
    data.mobileActions = actions;
    data.checks.push('mobile.help', 'mobile.shared-read-no-enqueue', 'mobile.capture-queue-no-pixels-on-denial');
  } finally { world.store.close(); }

  const driver = { probeCapabilities: async () => ({ ok: false, missing: ['fixture'], tools: {} }), findWindow: async () => null };
  const desktop = fixture('legacyFull', 'fast-cua', {}, { driver, fetchImpl: () => assert.fail('unexpected model request') });
  const cua = desktop.world;
  await cua.start(testHost);
  try {
    const status = asJson(await tool(cua, 'cua_status', {}));
    assert.equal(status.toolsReady, false);
    assert.equal(status.apiKeyConfigured, false);
    data.desktopDryRunDefault = status.dryRunDefault;
    const { desktopReceipt } = await lib(join(desktop.packageDir, 'src/receipt.mjs'));
    for (const [raw, phase] of [
      [{ ok: true, dryRun: true }, 'planned'],
      [{ ok: true, steps: [{ executed: true, action: { type: 'click' } }] }, 'accepted'],
      [{ ok: false, steps: [{ dispatchUnknown: true }] }, 'unknown'],
    ]) {
      const receipt = desktopReceipt(raw, 'action');
      assert.equal(receipt.phase, phase);
      assert.equal(receipt.effect, 'unknown');
      logSample('cua_act', receipt, !receipt.ok);
    }
    data.checks.push('desktop.synthetic-driver-status', 'desktop.preview-dispatch-unknown-effect');
  } finally { await cua.stop(); }
}

for (const [tag, bin] of [['minimal', 'wse'], ['workspace', 'wse'], ['worker', 'peer-cli']]) {
  const { folder, items: [pkg] } = installed.get(tag);
  const path = join(folder, 'node_modules', pkg.name);
  const cli = join(path, read(join(path, 'package.json')).bin[bin]);
  assert.match(run(process.execPath, [cli, '--help'], work, home), /Usage:/i);
}
data.checks.push('cli.wse-and-peer-cli-help');
await workspace('minimal');
await operator('legacyFull', false);
await operator('minimal', true);
await operator('workspace', true);
await devices();
reviewWithToolkit();

async function composition() {
  const combined = installed.get('minimal');
  const legacy = installed.get('legacyFull');
  const prior = legacy.ext.worlds.find(d => d.id === 'world-operator');
  const target = combined.ext.worlds.find(d => d.id === 'workspace');
  const defs = [target, prior];
  const { default: bot } = await lib(join(rootOf.cormini, 'index.ts'));
  const cfg = withWorlds(bot, defs).defaults();
  for (const def of defs) cfg.worlds[def.id].enabled = true;
  const loaded = fakeLoadedConfig(cfg, { scratchDir: join(work, 'collision'), packageDir: rootOf.cormini, repoRoot: cortico });
  const collision = new WorldAssembly(loaded, defs, []);
  assert.deepEqual(collision.missing.map(d => d.id), ['world-operator']);
  assert.match(collision.missing[0].reason('en'), /world_operator/);
  data.checks.push('combined.legacy-operator-tool-collision-rejected');

  const { mergeWorkspaceConfig } = await lib(join(kit, 'merge-workspace-config.mjs'));
  const original = { worlds: { workspace: { enabled: true, root: './example' }, 'world-operator': { enabled: true, defaultTtlMs: 6000 } } };
  const converted = mergeWorkspaceConfig(original);
  assert.equal(converted.worlds.workspace.operator.defaultTtlMs, 6000);
  assert.equal(converted.worlds.workspace.root, './example');
  assert.equal(converted.worlds['world-operator'], undefined);
  assert.deepEqual(mergeWorkspaceConfig(converted), converted);
  assert.throws(() => mergeWorkspaceConfig({ worlds: { ...converted.worlds, 'world-operator': { enabled: false } } }));
  data.checks.push('combined.config-migration-idempotent-and-conflict-rejected');

  const { world: files } = fixture('minimal', 'workspace', { operator: { enabled: false } });
  const { world: bridge } = fixture('minimal', 'workspace', { permissions: [] });
  const { world: both } = fixture('minimal', 'workspace');
  const env = async (w, dirs) => (await collectWorldContexts([w], dirs)).contexts[0].envPrompt;
  assert.equal(files.tools().length, manifest.packages.workspace.tools.length);
  assert.doesNotMatch(await env(files), /world_operator/);
  assert.deepEqual(bridge.tools().map(t => t.name), ['world_operator']);
  assert.match(await env(bridge), /world_operator/);
  assert.doesNotMatch(await env(bridge), /workspace_/);
  assert.match(await env(both), /world_operator/);
  data.checks.push('combined.disabled-component-prompt-and-tool-removed');

  // A real override replaces the entire World prompt, even if only one of
  // the two components authored it. Exercise this on a new fixture deployment.
  const override = join(work, 'override');
  const dir = join(override, 'worlds/workspace');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ENV_PROMPT.md'), 'legacy workspace override');
  assert.equal(await env(both, { deploymentDir: override }), 'legacy workspace override');
  assert.match(await env(both), /world_operator/);
  data.checks.push('combined.legacy-prompt-override-masks-operator-reproduced');
}

async function negative() {
  const target = join(work, 'intact');
  mkdirSync(target);
  const marker = join(target, 'marker');
  writeFileSync(marker, 'keep');
  assert.throws(() => install(kit, '--target', join(kit, 'nested')), /目标父目录/);
  if (process.platform !== 'win32') {
    const link = join(work, 'link-to-kit');
    symlinkSync(kit, link);
    assert.throws(() => install(kit, '--target', join(link, 'packages', 'nested')), /目标父目录/);
  }
  assert.equal(existsSync(join(kit, 'packages', 'nested')), false);
  assert.throws(() => install(kit, '--target', target), /EEXIST/);
  assert.equal(readFileSync(marker, 'utf8'), 'keep');
  for (const args of [['--profile', 'missing'], ['--with', 'operator'], ['--with', 'peer,peer']]) {
    assert.throws(() => install(kit, '--target', target + '-new', ...args), /未知/);
    assert.equal(existsSync(target + '-new'), false);
  }
  const copy = join(work, 'corrupted');
  cpSync(kit, copy, { recursive: true });
  writeFileSync(join(copy, 'packages', manifest.packages.workspace.file), 'damaged');
  assert.throws(() => install(copy, '--target', target + '-new'), /校验失败/);
  assert.equal(existsSync(target + '-new'), false);
  data.checks.push('installer.refuse-existing', 'installer.reject-invalid-profiles', 'installer.detect-tampered-archive');

  const { APP_PACKAGES } = await lib(join(desktopRoot, 'core/builtin-list.ts'));
  const reserved = APP_PACKAGES.filter(p => p.kind === 'world').map(p => p.id);
  // Release names come from package metadata and entrypoints, never from
  // machine configuration. This allowlist stays in the scratch directory.
  const { default: bot } = await lib(join(rootOf.coo, 'src/index.ts'));
  const mobile = manifest.packages.mobile;
  const description = read(join(installed.get('mobile').folder, 'node_modules', mobile.name, 'describe.json'));
  save(join(work, 'public-names.json'), [
    origin.desktop.name, read(join(desktopRoot, 'package.json')).name.split('-')[0],
    mobile.id.split('-')[0], ...mobile.tools.map(t => t.split('_')[0]),
    ...description.events.map(e => e.type.split('.')[0]), ...reserved,
    ...bot.declares.map(d => typeof d === 'string' ? d : d.id),
  ]);
  const { folder, items } = installed.get('full');
  const filtered = await loadExtensions(cortico, { dir: folder, reserved });
  const duplicate = items.filter(p => reserved.includes(p.id)).map(p => p.id);
  assert.ok(duplicate.length > 0);
  assert.deepEqual(order(filtered.worlds.map(w => w.id)), order(items.map(p => p.id).filter(id => !reserved.includes(id))));
  data.forkReserved = duplicate;
  data.checks.push('loader.refuse-fork-builtin-duplicates');
}

await composition();
await negative();
data.warnings = [...new Set(data.warnings)];
data.checks.push('pack.two-identical-archives-per-package', 'installer.relocated-local-tarballs', 'api6.dry-mount',
  'api6.check-describe', 'api6.both-bot-main-tool-sets', 'api6.both-bot-system-segments');
data.passed = true;
save(output, data);

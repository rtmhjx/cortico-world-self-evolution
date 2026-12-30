#!/usr/bin/env node
// Run with the host's own tsx. Only source checkouts are read. The API 6
// loader, dummy deployments and every writable state file live in tmpdir().
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [host, baseline, profile] = process.argv.slice(2);
if (!profile) throw new Error('Usage: tsx scripts/compare-worlds.mjs <cortico-source> <baseline-source> <profile-package-dir>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const load = file => import(pathToFileURL(resolve(host, 'src', file)));
const { loadExtensions } = await load('extensions.ts');
const { dryMountWorld, fakeWorldContext } = await load('extensions/dry-mount.ts');
const { collectWorldContexts } = await load('core/prefix.ts');
const components = ['self-evolution', 'dynamic-operator', 'peer-stream'];
const standalone = dir => components.map(name => resolve(dir, 'packages', 'cortico-world-' + name));
const scratch = mkdtempSync(join(tmpdir(), 'compare-worlds-'));
const cleanup = [];
const packageInfo = path => JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));

function toolShapes(worlds) {
  return worlds.flatMap(world => world.tools().map(({ name, description, parameters }) => ({ name, description, parameters })));
}

async function prefix(worlds) {
  const { contexts, failed } = await collectWorldContexts(worlds);
  assert.deepEqual(failed, []);
  return contexts.map(c => c.envPrompt).filter(Boolean).join('\n');
}

async function footprint(worlds, path) {
  const tools = toolShapes(worlds);
  const text = (await prefix(worlds)).replaceAll(path, '/data/workspace');
  assert.doesNotMatch(text, /[{][{]/);
  return {
    worlds: worlds.length,
    tools: tools.length,
    promptChars: text.length,
    promptBytes: Buffer.byteLength(text),
    toolJsonBytes: Buffer.byteLength(JSON.stringify(tools)),
  };
}

async function mount(name, packages) {
  const dir = join(scratch, name, 'extensions');
  mkdirSync(dir, { recursive: true });
  const loaded = await loadExtensions(scratch, { dir, given: packages });
  assert.equal(loaded.records.length, packages.length);
  // In 4.1 the standalone workspace also ships an optional UI bundle.
  const uiPackages = packages.filter(dir => packageInfo(dir).cortico.webUiClient);
  assert.ok(uiPackages.length);
  assert.equal(loaded.webUiAssets.length, uiPackages.length);
  const bindings = new Map();
  for (const record of loaded.records) {
    assert.equal(record.loaded, true, record.reason);
    const def = loaded.worlds.find(world => world.id === record.worldId);
    const packageDir = packages.find(path => packageInfo(path).name === record.name);
    const pkg = packageInfo(packageDir);
    assert.equal(pkg.cortico.api, 6);
    const opts = { packageDir, scratchDir: scratch, repoRoot: scratch, hasWebUiClient: !!pkg.cortico.webUiClient };
    for (const language of ['zh', 'en']) {
      const { warnings, failures } = await dryMountWorld(def, { ...opts, language });
      assert.deepEqual({ warnings, failures }, { warnings: [], failures: [] });
    }
    const ctx = fakeWorldContext(def, opts);
    ctx.cfg.enabled = true;
    const instance = def.create(ctx);
    cleanup.push(instance);
    // Peer stays unbound here. Its loopback transport has its own E2E suite.
    if (def.id !== 'peer-stream') await instance.start({});
    bindings.set(def.id, { def, ctx, instance });
  }
  const main = [...bindings.values()].filter(b => b.def.id !== 'peer-stream');
  const worlds = main.map(b => b.instance);
  const worker = [...worlds, bindings.get('peer-stream').instance];
  const tool = Object.fromEntries(worlds.flatMap(world => world.tools().map(t => [t.name, t.handler])));
  assert.equal(new Set(toolShapes(worker).map(t => t.name)).size, 8);
  assert.equal(toolShapes(worker).length, 8);
  const workDir = join(bindings.get('workspace').ctx.dataDir, 'workspace');
  writeFileSync(join(workDir, 'probe.txt'), 'line one\nline two\n'.repeat(30));
  const read = () => tool.workspace_read({ paths: ['probe.txt:1-8'] });
  const catalog = () => tool.world_operator({ action: 'catalog' });
  assert.match(await read(), /line one/);
  assert.equal(JSON.parse(await catalog()).ok, true);
  const data = {
    main: await footprint(worlds, workDir),
    worker: await footprint(worker, workDir),
    webUiAssets: loaded.webUiAssets.length,
    toolNames: toolShapes(worker).map(t => t.name).sort(),
  };
  const actions = {
    async lifecycle() {
      for (const { def, ctx } of main) {
        const instance = def.create(ctx);
        try { await instance.start({}); }
        finally { await instance.stop(); }
      }
    },
    async context() {
      await prefix(worlds);
      JSON.stringify(toolShapes(worlds));
    },
    read, catalog,
  };
  return { name, data, actions };
}

async function compare(groups, key, count, rounds = 18) {
  // Rotate the first variant and warm all paths before recording batch means.
  // Times include local I/O. p90 is across rounds, not across single calls.
  const times = new Map(groups.map(group => [group.name, []]));
  for (let round = -3; round < rounds; round++) {
    for (let i = 0; i < groups.length; i++) {
      const group = groups[(round + groups.length + i) % groups.length];
      const invoke = group.actions[key];
      const start = performance.now();
      for (let j = 0; j < count; j++) await invoke();
      if (round >= 0) times.get(group.name).push((performance.now() - start) * 1000 / count);
    }
  }
  const summary = {};
  for (const [name, samples] of times) {
    samples.sort((a, b) => a - b);
    const percentile = q => Number(samples[Math.ceil(samples.length * q) - 1].toFixed(2));
    summary[name] = { p50: percentile(0.5), p90: percentile(0.9) };
  }
  return { rounds, callsPerRound: count, ...summary };
}

try {
  const groups = [
    await mount('baseline', standalone(baseline)),
    await mount('standalone', standalone(root)),
    await mount('profile', [resolve(profile), standalone(root).at(-1)]),
  ];
  for (const group of groups.slice(1)) {
    assert.deepEqual(group.data.toolNames, groups[0].data.toolNames);
    for (const role of ['main', 'worker']) {
      assert.ok(group.data[role].promptBytes < groups[0].data[role].promptBytes);
      assert.ok(group.data[role].toolJsonBytes < groups[0].data[role].toolJsonBytes);
    }
  }
  const timings = {};
  for (const [key, count] of Object.entries({ lifecycle: 8, context: 40, read: 20, catalog: 100 })) {
    timings[key] = await compare(groups, key, count);
  }
  console.log(JSON.stringify({
    host: packageInfo(host).version,
    node: process.version,
    platform: process.platform + '-' + process.arch,
    units: 'UTF-8 bytes, UTF-16 code units and microseconds per call. Prompt root normalized to /data/workspace.',
    footprints: Object.fromEntries(groups.map(({ name, data }) => [name, data])),
    mainTimingUs: timings,
  }, null, 2));
} finally {
  await Promise.allSettled(cleanup.map(world => world.stop()));
  rmSync(scratch, { recursive: true, force: true });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import worldDef, {
  createWorld,
  defaults,
  discoverInstalledWorlds,
  DynamicWorldManager,
  ERR,
  ID,
} from '../src/world.mjs';

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function writeFixtureSubprocessWorld(filePath, id, toolName = `${id.replace(/-/g, '_')}_ping`) {
  writeFileSync(
    filePath,
    `
    export default {
      id: ${JSON.stringify(id)},
      label: ${JSON.stringify(`Fixture ${id}`)},
      defaults: () => ({ enabled: false }),
      create() {
        return {
          id: ${JSON.stringify(id)},
          envPromptVars: () => ({}),
          tools: () => [{
            name: ${JSON.stringify(toolName)},
            description: 'Ping fixture tool.',
            tags: ['read'],
            parameters: { type: 'object', properties: { msg: { type: 'string' } } },
            handler: async (args) => JSON.stringify({ ok: true, id: ${JSON.stringify(id)}, msg: args?.msg ?? 'pong' }),
          }],
          async start() {},
          async stop() {},
        };
      },
    };
    `,
    'utf8',
  );
}

test('per-world ttlMs overrides global defaultTtlMs while call opts.ttlMs retains top priority', async () => {
  let stopsFast = 0;
  let stopsLong = 0;
  const mgr = new DynamicWorldManager({ defaultTtlMs: 220 });

  mgr.register({
    id: 'fast-world',
    label: 'Fast World',
    ttlMs: 35,
    create: () => ({
      id: 'fast-world',
      tools: () => [{ name: 'fast_ping', description: 'ping', parameters: {}, handler: async () => 'fast' }],
      async start() {},
      async stop() { stopsFast += 1; },
    }),
  });

  mgr.register({
    id: 'default-world',
    label: 'Default World',
    create: () => ({
      id: 'default-world',
      tools: () => [{ name: 'def_ping', description: 'ping', parameters: {}, handler: async () => 'def' }],
      async start() {},
      async stop() { stopsLong += 1; },
    }),
  });

  const catalog = mgr.listCatalog();
  const fastCat = catalog.find((c) => c.id === 'fast-world');
  const defCat = catalog.find((c) => c.id === 'default-world');
  assert.equal(fastCat.ttlMs, 35);
  assert.equal(fastCat.ttlOverrideMs, 35);
  assert.equal(defCat.ttlMs, 220);
  assert.equal(defCat.ttlOverrideMs, null);

  await mgr.mount('fast-world');
  await mgr.mount('default-world');
  assert.equal(mgr.listMounted().find((m) => m.id === 'fast-world').ttlMs, 35);
  assert.equal(mgr.listMounted().find((m) => m.id === 'default-world').ttlMs, 220);

  await new Promise((r) => setTimeout(r, 85));
  assert.equal(stopsFast, 1, 'fast-world should reclaim at 35ms per-world TTL');
  assert.equal(stopsLong, 0, 'default-world should remain mounted under 220ms global TTL');
  assert.equal(mgr.listMounted().length, 1);

  // Explicit call-site opts.ttlMs overrides per-world ttlMs
  await mgr.mount('fast-world', { ttlMs: 180 });
  assert.equal(mgr.listMounted().find((m) => m.id === 'fast-world').ttlMs, 180);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(stopsFast, 1, 'explicit mount opts.ttlMs=180 must override entry ttlMs=35');

  await mgr.dispose();
});

test('rules-store atomic persistence & zero-restart hot reload on disk modification', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dynop-rules-hot-'));
  const dataDir = join(tmp, 'data');
  const modsDir = join(tmp, 'mods');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(modsDir, { recursive: true });

  const alphaMod = join(modsDir, 'alpha.mjs');
  const betaMod = join(modsDir, 'beta.mjs');
  writeFixtureSubprocessWorld(alphaMod, 'alpha-world', 'alpha_ping');
  writeFixtureSubprocessWorld(betaMod, 'beta-world', 'beta_ping');

  let inlineCalls = 0;
  const world = createWorld(null, {
    enabled: true,
    dataDir,
    defaultTtlMs: 120_000,
    registry: [
      {
        id: 'inline-keep',
        label: 'Inline Keep',
        create: () => ({
          id: 'inline-keep',
          tools: () => [{
            name: 'inline_ping',
            description: 'inline',
            parameters: {},
            handler: async () => { inlineCalls += 1; return 'inline-ok'; },
          }],
          async start() {},
          async stop() {},
        }),
      },
    ],
  });

  try {
    await world.start();
    const ui = world.webUi('zh');
    const [op] = world.tools();

    // Upsert alpha-world via WebUI invoke -> atomically persists to dataDir/dynamic-operator-rules.json
    const state1 = await ui.invoke('rules', 'upsertWorld', [{
      id: 'alpha-world',
      label: 'Alpha Operator',
      summary: 'Alpha dynamic tool',
      modulePath: alphaMod,
      ttlMs: 45_000,
      toolNames: ['alpha_ping'],
    }]);

    const rulesFile = join(dataDir, 'dynamic-operator-rules.json');
    assert.equal(state1.rulesPath, rulesFile);
    assert.equal(existsSync(rulesFile), true);

    const diskDoc = JSON.parse(readFileSync(rulesFile, 'utf8'));
    assert.equal(diskDoc.schemaVersion, 1);
    assert.equal(diskDoc.worlds.length, 1);
    assert.equal(diskDoc.worlds[0].ttlMs, 45_000);

    // Mount alpha-world to verify hot registration works immediately
    const mAlpha = JSON.parse(await op.handler({ action: 'mount', id: 'alpha-world' }));
    assert.equal(mAlpha.ok, true);
    assert.equal(world.manager.listMounted().some((m) => m.id === 'alpha-world'), true);

    // Modify rules JSON directly on disk: disable alpha-world, add beta-world, change defaultTtlMs to 90_000
    diskDoc.defaultTtlMs = 90_000;
    diskDoc.worlds[0].enabled = false;
    diskDoc.worlds.push({
      id: 'beta-world',
      label: 'Beta Operator',
      summary: 'Added via external disk edit',
      modulePath: betaMod,
      enabled: true,
      ttlMs: 60_000,
      transport: 'ipc',
      toolNames: ['beta_ping'],
    });
    writeFileSync(rulesFile, JSON.stringify(diskDoc, null, 2), 'utf8');
    const future = new Date(Date.now() + 2500);
    utimesSync(rulesFile, future, future);

    // Next world_operator catalog call must auto-detect mtime change, safely unmount disabled alpha-world, and register beta-world
    const catAfterEdit = JSON.parse(await op.handler({ action: 'catalog' }));
    assert.equal(catAfterEdit.ok, true);
    const ids = catAfterEdit.catalog.map((c) => c.id);
    assert.equal(ids.includes('alpha-world'), false, 'disabled alpha-world must be unmounted and unregistered');
    assert.equal(ids.includes('beta-world'), true, 'beta-world from disk edit must appear without restart');
    assert.equal(ids.includes('inline-keep'), true, 'inline create() registry entry must remain intact');
    assert.equal(world.manager.listMounted().some((m) => m.id === 'alpha-world'), false);
    assert.equal(world.manager.getDefaultTtlMs(), 90_000);

    // Verify inline world and beta world both execute cleanly
    const inlineExec = JSON.parse(await op.handler({ action: 'exec', id: 'inline-keep', tool: 'inline_ping' }));
    assert.equal(inlineExec.ok, true);
    assert.equal(inlineCalls, 1);

    const betaExec = JSON.parse(await op.handler({ action: 'exec', id: 'beta-world', tool: 'beta_ping', args: { msg: 'hot' } }));
    assert.equal(betaExec.ok, true);
    assert.equal(JSON.parse(betaExec.output).msg, 'hot');
  } finally {
    await world.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('discoverInstalledWorlds scans extensions/node_modules & link: specs, excludes self, and classifies 3-state policy', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dynop-discover-'));
  const repoRoot = join(tmp, 'host');
  const botDir = join(repoRoot, 'deployments', 'bot-a');
  const extDir = join(repoRoot, 'extensions');
  const nmDir = join(extDir, 'node_modules');
  const externalLinkedDir = join(tmp, 'linked-search-world');
  mkdirSync(botDir, { recursive: true });
  mkdirSync(nmDir, { recursive: true });
  mkdirSync(externalLinkedDir, { recursive: true });

  try {
    // 1) Self package (must be excluded)
    const selfDir = join(nmDir, 'cortico-world-dynamic-operator');
    mkdirSync(selfDir, { recursive: true });
    writeFileSync(join(selfDir, 'package.json'), JSON.stringify({
      name: 'cortico-world-dynamic-operator',
      version: '0.2.0',
      type: 'module',
      cortico: { kind: 'world', api: 6 },
    }), 'utf8');

    // 2) Non-world provider package (must be excluded)
    const provDir = join(nmDir, 'cortico-provider-sample');
    mkdirSync(provDir, { recursive: true });
    writeFileSync(join(provDir, 'package.json'), JSON.stringify({
      name: 'cortico-provider-sample',
      version: '1.0.0',
      type: 'module',
      cortico: { kind: 'provider', api: 6 },
    }), 'utf8');

    // 3) Installed World A inside node_modules with describe.json & ENV_PROMPT.md
    const realPkgADir = join(tmp, 'store-pkg-a');
    mkdirSync(realPkgADir, { recursive: true });
    writeFileSync(join(realPkgADir, 'ENV_PROMPT.md'), 'World A prompt', 'utf8');
    writeFixtureSubprocessWorld(join(realPkgADir, 'index.mjs'), 'alpha-notes', 'notes_read');
    writeFileSync(join(realPkgADir, 'describe.json'), JSON.stringify({
      tools: [
        { name: 'notes_read', description: 'Read note', summary: { zh: '读取笔记', en: 'Read notes' } },
        { name: 'notes_write', description: 'Write note', summary: { zh: '写入笔记', en: 'Write notes' } },
      ],
      prompts: [{ key: 'worlds.alpha-notes.envPrompt', title: 'Notes', role: 'envPrompt', content: 'World A prompt' }],
    }), 'utf8');
    writeFileSync(join(realPkgADir, 'package.json'), JSON.stringify({
      name: 'cortico-world-alpha-notes',
      version: '1.2.0',
      type: 'module',
      exports: { '.': './index.mjs' },
      cortico: {
        kind: 'world',
        api: 6,
        describe: 'describe.json',
        locales: {
          zh: { displayName: '笔记助手', description: '管理本地结构化笔记' },
          en: { displayName: 'Alpha Notes', description: 'Manage structured local notes' },
        },
      },
    }), 'utf8');
    symlinkSync(realPkgADir, join(nmDir, 'cortico-world-alpha-notes'), 'dir');

    // 4) Linked World B referenced via link: protocol in extensions/package.json
    writeFixtureSubprocessWorld(join(externalLinkedDir, 'world.mjs'), 'deep-search', 'search_query');
    writeFileSync(join(externalLinkedDir, 'describe.json'), JSON.stringify({
      tools: [{ name: 'search_query', description: 'Query index' }],
    }), 'utf8');
    writeFileSync(join(externalLinkedDir, 'package.json'), JSON.stringify({
      name: 'cortico-world-deep-search',
      version: '0.4.0',
      type: 'module',
      main: './world.mjs',
      cortico: {
        kind: 'world',
        api: 6,
        displayName: 'Deep Search',
        describe: 'describe.json',
      },
    }), 'utf8');

    // 5) Protected World C
    const protWorldDir = join(nmDir, 'cortico-world-core-mem');
    mkdirSync(protWorldDir, { recursive: true });
    writeFixtureSubprocessWorld(join(protWorldDir, 'index.js'), 'demo-memory', 'mem_query');
    writeFileSync(join(protWorldDir, 'package.json'), JSON.stringify({
      name: 'cortico-world-core-mem',
      version: '2.0.0',
      type: 'module',
      cortico: { kind: 'world', api: 6, displayName: 'Demo Memory' },
    }), 'utf8');

    writeFileSync(join(extDir, 'package.json'), JSON.stringify({
      name: 'host-extensions',
      private: true,
      dependencies: {
        'cortico-world-dynamic-operator': '0.2.0',
        'cortico-provider-sample': '1.0.0',
        'cortico-world-alpha-notes': '1.2.0',
        'cortico-world-deep-search': `link:${externalLinkedDir}`,
        'cortico-world-core-mem': '2.0.0',
      },
    }), 'utf8');

    const foundZh = discoverInstalledWorlds({
      ctx: { botDir, repoRoot },
      language: 'zh',
      protectedIds: ['demo-memory', 'world-operator'],
      pooledWorlds: [{ id: 'deep-search', enabled: true, ttlMs: 300_000 }],
      defaultTtlMs: 120_000,
    });

    assert.equal(foundZh.length, 3);
    const notes = foundZh.find((w) => w.id === 'alpha-notes');
    const search = foundZh.find((w) => w.id === 'deep-search');
    const mem = foundZh.find((w) => w.id === 'demo-memory');

    assert.equal(notes.label, '笔记助手');
    assert.equal(notes.toolCount, 2);
    assert.equal(notes.hasEnvPrompt, true);
    assert.equal(notes.policy, 'unmanaged');
    assert.equal(notes.ttlMs, 120_000);

    assert.equal(search.policy, 'dynamic');
    assert.equal(search.ttlMs, 300_000);
    assert.equal(search.ttlOverrideMs, 300_000);
    assert.equal(search.toolCount, 1);

    assert.equal(mem.policy, 'system');
    assert.equal(mem.ttlMs, null);

    const foundEn = discoverInstalledWorlds({
      ctx: { botDir, repoRoot },
      language: 'en',
      protectedIds: ['demo-memory', 'world-operator'],
    });
    assert.equal(foundEn.find((w) => w.id === 'alpha-notes').label, 'Alpha Notes');

    // Missing extensions directory returns empty array gracefully
    assert.deepEqual(discoverInstalledWorlds({ ctx: { botDir: join(tmp, 'no-such-dir') } }), []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('WebUI panels (zh/en) and invoke(rules/runtime) full workflow', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dynop-webui-flow-'));
  const extDir = join(tmp, 'extensions');
  const pkgDir = join(extDir, 'node_modules', 'cortico-world-demo-calc');
  const dataDir = join(tmp, 'data');
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const entryFile = join(pkgDir, 'world.mjs');
  writeFixtureSubprocessWorld(entryFile, 'demo-calc', 'calc_ping');
  writeFileSync(join(pkgDir, 'describe.json'), JSON.stringify({
    tools: [{ name: 'calc_ping', description: 'Ping calculator' }],
  }), 'utf8');
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'cortico-world-demo-calc',
    version: '0.1.0',
    type: 'module',
    main: './world.mjs',
    cortico: { kind: 'world', api: 6, displayName: 'Demo Calc', describe: 'describe.json' },
  }), 'utf8');
  writeFileSync(join(extDir, 'package.json'), JSON.stringify({
    dependencies: { 'cortico-world-demo-calc': '0.1.0' },
  }), 'utf8');

  const world = createWorld(null, {
    enabled: true,
    repoRoot: tmp,
    dataDir,
    defaultTtlMs: 120_000,
  });

  try {
    await world.start();
    const uiZh = world.webUi('zh');
    const uiEn = world.webUi('en');

    assert.deepEqual(uiZh.panels.map((p) => p.id), ['rules', 'runtime']);
    assert.equal(uiZh.panels[0].title, '规矩与池化');
    assert.equal(uiEn.panels[0].title, 'Rules & Pooling');
    assert.equal(uiZh.panels[1].title, '实时挂载');
    assert.equal(uiEn.panels[1].title, 'Live Runtime');
    assert.deepEqual(uiZh.panels[0].getMethods, ['state']);
    assert.deepEqual(uiZh.panels[1].getMethods, ['status']);

    // 1) Initial scan finds demo-calc unmanaged
    const st0 = await uiZh.invoke('rules', 'state', []);
    assert.equal(st0.discovered.length, 1);
    assert.equal(st0.discovered[0].id, 'demo-calc');
    assert.equal(st0.discovered[0].policy, 'unmanaged');

    // 2) Move demo-calc into dynamic pool with custom 45s TTL
    const st1 = await uiZh.invoke('rules', 'setPolicy', [{
      id: 'demo-calc',
      policy: 'dynamic',
      ttlMs: 45_000,
    }]);
    assert.equal(st1.discovered[0].policy, 'dynamic');
    assert.equal(st1.discovered[0].ttlMs, 45_000);
    assert.equal(st1.stats.dynamicCount, 1);
    assert.equal(st1.stats.pooledToolCount, 1);

    // 3) Mount & inspect via runtime panel
    const rtMounted = await uiZh.invoke('runtime', 'mount', [{ id: 'demo-calc' }]);
    assert.equal(rtMounted.mounted.length, 1);
    assert.equal(rtMounted.mounted[0].id, 'demo-calc');
    assert.equal(rtMounted.mounted[0].ttlMs, 45_000);
    assert.ok(rtMounted.mounted[0].remainingMs > 0 && rtMounted.mounted[0].remainingMs <= 45_000);

    // 4) Switch policy to system -> automatically unmounts from dynamic bridge & adds to protectedIds
    const stSys = await uiZh.invoke('rules', 'setPolicy', [{ id: 'demo-calc', policy: 'system' }]);
    assert.equal(stSys.discovered[0].policy, 'system');
    assert.equal(stSys.protectedIds.includes('demo-calc'), true);
    const rtAfterSys = await uiZh.invoke('runtime', 'status', []);
    assert.equal(rtAfterSys.mounted.length, 0);

    // 5) saveGlobal updates defaultTtlMs
    const stGlobal = await uiZh.invoke('rules', 'saveGlobal', [{ defaultTtlMs: 180_000 }]);
    assert.equal(stGlobal.defaultTtlMs, 180_000);

    // 6) Put back to dynamic, mount with short 20ms TTL, wait, and sweep
    await uiZh.invoke('rules', 'setPolicy', [{ id: 'demo-calc', policy: 'dynamic', ttlMs: 30_000 }]);
    await uiZh.invoke('runtime', 'mount', [{ id: 'demo-calc', ttlMs: 20 }]);
    await new Promise((r) => setTimeout(r, 45));
    const rtSweep = await uiZh.invoke('runtime', 'sweep', []);
    assert.equal(rtSweep.mounted.length, 0);

    // 7) Self protection cannot be removed from system
    await assert.rejects(
      () => uiZh.invoke('rules', 'setPolicy', [{ id: ID, policy: 'unmanaged' }]),
      (err) => err.code === ERR.PROTECTED_WORLD,
    );
  } finally {
    await world.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('dist/webui.js & dist/webui.css satisfy Cortico WebUiClientBundle & manifest/dry-mount contract', async () => {
  const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.cortico.webUiClient, 'dist/webui.js');
  assert.equal(pkg.cortico.webUiStyle, 'dist/webui.css');
  assert.ok(pkg.files.includes('dist'));
  assert.ok(pkg.files.includes('CHANGELOG.md'));

  const jsPath = resolve(PKG_DIR, pkg.cortico.webUiClient);
  const cssPath = resolve(PKG_DIR, pkg.cortico.webUiStyle);
  const changelogPath = resolve(PKG_DIR, 'CHANGELOG.md');
  assert.equal(existsSync(jsPath), true);
  assert.equal(existsSync(cssPath), true);
  assert.equal(existsSync(changelogPath), true);

  const changelogText = readFileSync(changelogPath, 'utf8');
  assert.match(changelogText, /^##\s+0\.2\.0\b/m);
  assert.match(changelogText, /^##\s+0\.1\.1\b/m);

  const jsSource = readFileSync(jsPath, 'utf8');
  assert.equal(jsSource.includes('document.body'), false, 'webui.js must never touch document.body');
  assert.equal(/import\s+.*['"]cortico\//.test(jsSource), false, 'webui.js must not import runtime cortico/* modules');

  const bundleMod = await import(pathToFileURL(jsPath).href);
  const bundle = bundleMod.default;
  assert.ok(bundle && typeof bundle === 'object');
  assert.ok(bundle.panels && typeof bundle.panels === 'object' && !Array.isArray(bundle.panels));
  assert.equal(typeof bundle.panels.rules?.mount, 'function');
  assert.equal(typeof bundle.panels.runtime?.mount, 'function');

  // Simulate Cortico manifest + dry-mount contract checks
  const panelIdRe = /^[a-z0-9-]+$/;
  const tmpScratch = mkdtempSync(join(tmpdir(), 'dynop-drymount-'));
  try {
    const def = worldDef;
    const d = def.defaults();
    assert.equal(d.enabled, false);
    const fakeCtx = {
      id: def.id,
      cfg: structuredClone(d),
      timezone: 'UTC',
      botName: 'fixture-bot',
      botDir: join(tmpScratch, 'deployment'),
      packageDir: PKG_DIR,
      dataDir: join(tmpScratch, 'deployment', 'data'),
      repoRoot: tmpScratch,
      secret: () => '',
      storeSecret: () => {},
      persist: (patch) => Object.assign(d, patch),
      restart: async () => {},
    };
    mkdirSync(fakeCtx.dataDir, { recursive: true });
    def.preflight(fakeCtx);
    const instance = def.create(fakeCtx);
    assert.equal(instance.id, def.id);

    for (const lang of ['zh', 'en']) {
      const decl = instance.webUi(lang);
      assert.ok(Array.isArray(decl.panels) && decl.panels.length === 2);
      assert.equal(typeof decl.invoke, 'function');
      const seenPanels = new Set();
      for (const p of decl.panels) {
        assert.ok(panelIdRe.test(p.id), `Invalid panel id ${p.id}`);
        assert.equal(seenPanels.has(p.id), false);
        seenPanels.add(p.id);
        assert.equal(typeof bundle.panels[p.id]?.mount, 'function', `Client bundle missing mount() for panel "${p.id}"`);
      }
      for (const grp of decl.config ?? []) {
        assert.equal(grp.owner, `world:${def.id}`);
        for (const key of Object.keys(grp.schema.properties ?? {})) {
          assert.ok(key.startsWith(`worlds.${def.id}.`));
          const prop = key.slice(`worlds.${def.id}.`.length);
          assert.notEqual(defaults()[prop], undefined);
        }
      }
    }
  } finally {
    rmSync(tmpScratch, { recursive: true, force: true });
  }
});

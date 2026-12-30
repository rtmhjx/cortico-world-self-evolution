#!/usr/bin/env node
// Run from a neutral output directory. Inputs are read-only checkouts, not installed packages.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { RELEASE, TOOLKIT_BINS, check, checksums, choose, inventory, npm, read, run, save, sha } from './public-install.mjs';

const { values } = parseArgs({ options: {
  worlds: { type: 'string' }, mobile: { type: 'string' }, desktop: { type: 'string' },
  combined: { type: 'string' }, out: { type: 'string' }, baseline: { type: 'string' },
} });
check(values.mobile && values.desktop && values.out,
  'Usage: node scripts/public-build.mjs --mobile DIR --desktop DIR --out DIR [--worlds DIR] [--combined DIR] [--baseline DIR]');
const worldsRoot = resolve(values.worlds ?? join(import.meta.dirname, '..'));
const mobileRoot = resolve(values.mobile);
const desktopRoot = resolve(values.desktop);
const outputRoot = resolve(values.out);
const cortico = join(desktopRoot, 'vendor/cortico');
const scripts = import.meta.dirname;
const checks = join(outputRoot, 'checks');
const artifacts = join(outputRoot, 'artifacts');
const final = join(artifacts, 'public-kit');
const report = join(checks, 'public-run.json');
const bundled = join(worldsRoot, 'packages');
const sources = {
  workspace: join(bundled, 'cortico-world-self-evolution'),
  operator: join(bundled, 'cortico-world-dynamic-operator'),
  peer: join(bundled, 'cortico-world-peer-stream'),
  mobile: mobileRoot,
  desktop: join(desktopRoot, 'packages/cortico-world-fast-cua'),
};

const scopes = { workspace: 'workspace', operator: 'world-operator', peer: 'peer-stream', mobile: read(join(mobileRoot, 'package.json')).name.replace(/^cortico-world-/, ''), desktop: 'fast-cua', combined: 'workspace' };
const common = ['LICENSE', 'LICENSES', 'ENV_PROMPT.md', 'README.md', 'CHANGELOG.md', 'src', 'describe.json'];
const allowed = {
  workspace: ['bin', 'skills', 'operator', 'dist', 'PROFILE_PROMPT.md'],
  operator: ['webui', 'dist', 'experience-cards', 'examples', 'scripts'],
  peer: ['deploy'],
  mobile: ['client/ModelPanel.html', 'client/DevicePanel.html', 'client/Android-Guide.html', 'client/iOS-Guide.html',
    'client/iOS-AltStore-Guide.html', 'THIRD_PARTY_NOTICES.md', 'LICENSING.md', 'licensing.json', 'CLA.md', 'CONTRIBUTING.md'],
  desktop: ['index.mjs', 'scripts'],
};
allowed.combined = [...allowed.workspace, ...allowed.operator, 'operator', 'workspace', 'index.mjs', 'compose.mjs', 'PROFILE_PROMPT.md'];
const invalid = [
  /\/(?:home|Users|mnt)\/[a-zA-Z0-9_.-]+|[a-z]:[\\\/]+Users[\\\/]+[\w.-]+/i,
  /-----BEGIN (?:\w+ )?PRIVATE KEY-----|(?:gh[pousr]_|npm_|sk-)[a-zA-Z0-9_-]{26,}|\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  /data:image\/[a-z+.-]+;base64,[a-z0-9+/]{100}|(?:^|\s)[a-z0-9+/]{2000,}/i,
];

function inspect(label, text) {
  check(!text.includes('\0') && !text.includes('\uFFFD'), `非 UTF-8 文本 ${label}`);
  invalid.forEach((rule, i) => check(!rule.test(text), `公开内容检查未通过，规则 ${i} 文件 ${label}`));
  for (const path of [worldsRoot, mobileRoot, desktopRoot, outputRoot]) check(!text.includes(path), `工作树路径泄漏 ${label}`);
}

function stagePath(source, dest, rel, key) {
  check(key === 'toolkit' || !/(^|\/)(?:\.|node_modules|build\/|__pycache__|coverage|test[s]?\/|seed\/|memory\/)/i.test(rel), `非发行目录 ${rel}`);
  const src = join(source, rel);
  const file = join(dest, rel);
  const stat = lstatSync(src);
  if (stat.isDirectory()) {
    for (const name of readdirSync(src).sort()) stagePath(source, dest, rel + '/' + name, key);
    return;
  }
  check(stat.isFile() && !stat.isSymbolicLink(), `禁止链接 ${rel}`);
  const command = key === 'toolkit' && TOOLKIT_BINS.includes(rel);
  check(command || /(?:^|\/)(?:LICENSE(?:-[A-Z0-9.-]+)?|wse|[\w.-]+\.(?:mjs|js|css|md|html|json|txt|py|cmd|ps1|example|patch))$/i.test(rel), `未批准的资源类型 ${rel}`);
  check(rel === 'examples/experience-cards/browser-session.json' || !/(^|\/)(?:.*[-_])?(?:credentials?|history|secrets?|tokens?|sessions?|passwords?|backup|private[-_]key)\.(json|txt|md)$/i.test(rel), '不支持本地状态文件');
  let text = readFileSync(src, 'utf8');
  // Keep guide routes usable while distributing no embedded imagery or device installers.
  if (key === 'mobile' && rel.endsWith('Guide.html')) {
    text = text.replace(/<img\b[^>]*\bsrc="data:image\/[^"]*"[^>]*>/gi, '[离线文本版省略插图]');
  }
  if (rel === 'README.md' && key !== 'toolkit') {
    text = '> 此文件保留上游项目说明。离线包的安装、组合、依赖与客户端范围请以发行目录 README.md 及 manifest.json 为准。\n\n' + text;
  }
  inspect(rel, text);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: command || (stat.mode & 0o111) ? 0o755 : 0o644 });
}

function pack(source, key, work, kit, home) {
  const dest = join(work, 'stage', key);
  mkdirSync(dest, { recursive: true });
  const pkg = read(join(source, 'package.json'));
  check(pkg.version === RELEASE, key + ' 必须与 Step 4 套件版本 ' + RELEASE + ' 一致');
  check(pkg.cortico?.kind === 'world' && pkg.cortico.api === 6 && pkg.cortico.describe === 'describe.json', `非 API 6 包 ${key}`);
  check(/^cortico-world-[a-z0-9-]+$/.test(pkg.name) && /^[\d.]+(?:-[a-z0-9.-]+)?$/.test(pkg.version), '包名或版本异常');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    check(!Object.keys(pkg[field] ?? {}).length, `${pkg.name} 新增运行依赖，需补充离线依赖闭包`);
  }
  const entries = new Set([...common, ...allowed[key]]);
  for (const rel of entries) if (existsSync(join(source, rel))) stagePath(source, dest, rel, key);
  delete pkg.cortico.icon;
  pkg.files = [...entries].filter(rel => existsSync(join(dest, rel)));
  // Packaging changes are explicit, and accidentally pushing the staged snapshot is disabled.
  pkg.private = true;
  delete pkg.publishConfig;
  save(join(dest, 'package.json'), pkg);
  inspect(pkg.name, readFileSync(join(dest, 'package.json'), 'utf8'));
  const description = read(join(dest, 'describe.json'));
  const tools = description.tools.map(t => t.name);
  check(new Set(tools).size === tools.length && tools.length > 0, '工具名重复或为空');
  const required = ['LICENSE', 'LICENSES', 'ENV_PROMPT.md', pkg.main, pkg.cortico.webUiClient, pkg.cortico.webUiStyle, ...Object.values(pkg.bin ?? {})];
  for (const rel of required.filter(Boolean)) check(existsSync(join(dest, rel)), `${pkg.name} 缺少 ${rel}`);
  const dir = join(kit, 'packages');
  const once = () => JSON.parse(npm(['pack', '--json', '--pack-destination', dir], dest, home))[0];
  const meta = once();
  const actual = meta.files.map(entry => entry.path).sort();
  const staged = inventory(dest);
  const skipped = staged.filter(p => !actual.includes(p));
  check(JSON.stringify(staged) === JSON.stringify(actual), `打包清单不一致 ${key} ${skipped.join(',')}`);
  const file = meta.filename;
  const content = readFileSync(join(dir, file));
  check(once().filename === file && readFileSync(join(dir, file)).equals(content), '相同输入二次打包不一致');
  writeFileSync(join(kit, 'inventory', file + '.sha256'), checksums(dest));
  return { name: pkg.name, version: pkg.version, id: scopes[key], tools, file, files: staged.length, bytes: content.length,
    sha256: sha(content), license: pkg.license, engines: pkg.engines, os: pkg.os ?? null };
}

function combinedSource(work, home) {
  if (values.combined) return resolve(values.combined);
  const builder = join(worldsRoot, 'scripts/pack-workspace.mjs');
  if (existsSync(builder)) {
    const result = JSON.parse(run(process.execPath, [builder, join(work, 'combined')], work, home));
    return result.dir;
  }
  const candidates = readdirSync(bundled).map(d => join(bundled, d)).filter(dir => {
    if (Object.values(sources).includes(dir) || !existsSync(join(dir, 'describe.json'))) return false;
    const names = read(join(dir, 'describe.json')).tools.map(t => t.name);
    return names.includes('world_operator') && names.includes('workspace_read');
  });
  check(candidates.length === 1, '缺少合包或存在多种合包，请指定 --combined');
  return candidates[0];
}

function profiles() {
  return {
    minimal: ['combined'], split: ['workspace', 'operator'],
    workspace: ['workspace'], operator: ['operator'], worker: ['peer'], desktop: ['desktop'], mobile: ['mobile'],
  };
}

// The CLI is copied only on request. Do not add dispatch, a model skill,
// a new World or a background process to the default host.
function stageToolkit(kit) {
  const dir = join(kit, 'toolkit');
  for (const rel of [
    ...TOOLKIT_BINS, 'evo/evo.py', 'evo/evo_trials.py', 'evo/schema.json',
    'kit/kit.py', 'kit/registry.json', 'kit/dispatch-targets.example.json',
    'tests/__init__.py', 'tests/test_disk_audit.py', 'tests/test_kit_and_dispatch.py',
    'tests/test_evo.py', 'tests/test_evo_multi_roots.py', 'tests/test_evo_run_context.py',
    'tests/test_evo_telemetry.py', 'tests/test_failure_codes.py', 'tests/test_observation.py',
    'experience-distiller/distill_experience.mjs', 'README.md', '__init__.py',
  ]) stagePath(join(worldsRoot, 'toolkit'), dir, rel, 'toolkit');
  for (const name of ['LICENSE', 'LICENSES']) stagePath(worldsRoot, dir, name, 'toolkit');
  return { version: RELEASE, files: inventory(dir).length, sha256: sha(checksums(dir)), option: '--toolkit', worldTools: 0 };
}

function build(work) {
  const home = join(work, 'home');
  const kit = join(work, 'public-kit');
  for (const dir of [home, join(kit, 'packages'), join(kit, 'inventory')]) mkdirSync(dir, { recursive: true });
  sources.combined = combinedSource(work, home);
  check(sources.combined, '找不到合包，请提供 --combined DIR');
  const manifest = { format: 1, api: 6, step: 4, version: RELEASE, profiles: profiles(), packages: {} };
  for (const [key, source] of Object.entries(sources)) {
    manifest.packages[key] = pack(source, key, work, kit, home);
  }
  const names = profile => choose(manifest, profile).flatMap(item => item.tools).sort().join('/');
  check(names('minimal') === names('split'), '合包与两个独立包的工具集合不同');
  for (const profile of Object.keys(manifest.profiles)) choose(manifest, profile);
  copyFileSync(join(scripts, 'public-install.mjs'), join(kit, 'install.mjs'));
  copyFileSync(join(worldsRoot, 'scripts/merge-workspace-config.mjs'), join(kit, 'merge-workspace-config.mjs'));
  for (const name of ['LICENSE', 'LICENSES']) stagePath(worldsRoot, kit, name, 'kit');
  manifest.toolkit = stageToolkit(kit);
  save(join(kit, 'manifest.json'), manifest);
  const seal = () => writeFileSync(join(kit, 'SHA256SUMS'), checksums(kit));
  seal();
  const loader = pathToFileURL(join(desktopRoot, 'node_modules/tsx/dist/loader.mjs')).href;
  const data = join(work, 'verification.json');
  run(process.execPath, ['--import', loader, join(scripts, 'public-smoke.mjs'), kit, work, desktopRoot, data], work, home);
  const verification = read(data);
  check(verification.passed && verification.cortico === read(join(cortico, 'package.json')).version, '未验证内核版本');
  // A patched host may keep the upstream version. Identify the recovery code
  // used by this run without copying the framework or its local path into the kit.
  verification.coreSources = Object.fromEntries(['core.ts', 'loop.ts', 'types.ts'].map(name =>
    [name, sha(readFileSync(join(cortico, 'src/core', name)))],
  ));
  const benchmark = values.baseline ? JSON.parse(run(process.execPath, [
    '--import', loader, join(worldsRoot, 'scripts/compare-worlds.mjs'), cortico, resolve(values.baseline), join(work, 'stage/combined'),
  ], work, home)) : null;
  if (benchmark) {
    verification.footprints = benchmark.footprints;
    check(benchmark.footprints.profile.main.toolJsonBytes === verification.profiles.minimal.bots.coo.schemaBytes, '基准与安装结果不一致');
  }
  save(join(kit, 'verification.json'), verification);
  const docs = readFileSync(join(scripts, 'public-readme.md'), 'utf8');
  const rows = Object.entries(manifest.packages).map(([key,p]) => `| ${key} | ${p.name} | ${p.version} | ${p.id} | ${p.tools.join('，')} |`);
  writeFileSync(join(kit, 'README.md'), docs.replaceAll('<!--MOBILE-->', scopes.mobile).replace('<!--PACKAGES-->', rows.join('\n')));
  for (const rel of inventory(kit)) if (!rel.endsWith('.tgz')) inspect(rel, readFileSync(join(kit, rel), 'utf8'));
  const audit = JSON.parse(run('python3', ['-B', join(scripts, 'public-audit.py'), worldsRoot, kit], work, home));
  save(join(kit, 'audit.json'), audit);
  seal();
  run(process.execPath, [join(kit, 'install.mjs'), '--verify'], work, home);
  // Only replace an intact previous kit of ours. Failed builds never discard it.
  const old = join(work, 'previous');
  if (existsSync(final)) {
    check(lstatSync(final).isDirectory() && read(join(final, 'manifest.json')).format === 1 &&
      checksums(final) === readFileSync(join(final, 'SHA256SUMS'), 'utf8'), '既有目录有意外修改，停止替换');
    renameSync(final, old);
  }
  try { renameSync(kit, final); } catch (error) {
    if (existsSync(old)) renameSync(old, final);
    throw error;
  }
  save(report, { ...verification, checksumList: sha(readFileSync(join(final, 'SHA256SUMS'))), audit, benchmark });
  console.log(JSON.stringify({ passed: true, installations: verification.installations, packages: Object.keys(manifest.packages), output: final }));
}

for (const dir of [checks, artifacts]) mkdirSync(dir, { recursive: true });
const work = mkdtempSync(join(checks, 'public-build-'));
try { build(work); } finally { rmSync(work, { recursive: true, force: true }); }

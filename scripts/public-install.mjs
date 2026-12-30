#!/usr/bin/env node
// Shipped verbatim. Only Node built-ins and npm are needed on the destination machine.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const RELEASE = '4.1.0';
export const TOOLKIT_BINS = Object.freeze([
  'bin/evo', 'bin/kit', 'bin/dispatch', 'kit/scripts/dispatch', 'kit/scripts/disk-audit',
]);
export const sha = data => createHash('sha256').update(data).digest('hex');
export const read = file => JSON.parse(readFileSync(file, 'utf8'));
export const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
export function check(ok, message) { if (!ok) throw new Error(message); }

export function inventory(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const key = prefix + entry.name;
    if (entry.isDirectory()) return inventory(join(dir, entry.name), key + '/');
    check(entry.isFile(), `不支持链接或特殊文件 ${key}`);
    return key;
  }).sort();
}

export function checksums(root) {
  return inventory(root).filter(key => key !== 'SHA256SUMS')
    .map(key => sha(readFileSync(join(root, key))) + '  ' + key + '\n').join('');
}

// Both the packer and installer get a fresh HOME. No user npmrc, git config, proxy,
// registry credentials, hooks or scripts. Force npm to use local tarballs only.
export function cleanEnv(home) {
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
    PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', CI: 'true',
    GIT_CONFIG_GLOBAL: join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'init.defaultBranch', GIT_CONFIG_VALUE_0: 'main',
    npm_config_userconfig: join(home, 'npmrc'), npm_config_globalconfig: join(home, 'globalrc'),
    npm_config_cache: join(home, 'npm-cache'), npm_config_offline: 'true',
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
    npm_config_ignore_scripts: 'true', npm_config_workspaces: 'false',
    CORTICO_HOME: join(home, 'deployments'), TSX_DISABLE_CACHE: '1', PYTHONDONTWRITEBYTECODE: '1',
  };
  for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export function run(cmd, args, cwd, home, extraEnv = {}) {
  const result = spawnSync(cmd, args, {
    cwd, env: { ...cleanEnv(home), ...extraEnv }, encoding: 'utf8', timeout: 300000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  check(result.status === 0, `${cmd} 异常退出 (${result.status ?? result.signal})\n${result.stderr.slice(-3000)}`);
  return result.stdout;
}

export function npm(args, cwd, home) {
  // Do not run user-supplied paths through a shell on Windows.
  const flags = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', ...args];
  if (process.platform === 'win32') {
    return run(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...flags], cwd, home);
  }
  return run('npm', flags, cwd, home);
}

export function choose(manifest, profile, extras) {
  check(Object.hasOwn(manifest.profiles, profile), `未知配置 ${profile}`);
  const keys = [...manifest.profiles[profile]];
  if (extras !== undefined) {
    for (const key of extras.split(',')) {
      check(['peer', 'mobile', 'desktop'].includes(key) && !keys.includes(key), `未知或重复附加包 ${key}`);
      keys.push(key);
    }
  }
  const seen = new Set();
  const items = keys.map(key => manifest.packages[key]);
  for (const item of items) {
    check(item && /^[a-z0-9][a-z0-9.-]*$/.test(item.name) && /^[a-z0-9.-]+\.tgz$/.test(item.file), '发行清单格式异常');
    for (const value of [item.name, item.id, ...item.tools]) {
      check(!seen.has(value), `包、World 或工具冲突 ${value}`);
      seen.add(value);
    }
  }
  return items;
}

function install(root, opts) {
  check(Number(process.versions.node.split('.')[0]) >= 24, '需要 Node.js 24 或更新版本');
  check(readFileSync(join(root, 'SHA256SUMS'), 'utf8').replaceAll('\r\n', '\n') === checksums(root), '校验失败，请检查发行目录内容和来源');
  const manifest = read(join(root, 'manifest.json'));
  check(manifest.format === 1 && manifest.api === 6, '仅支持清单格式 1 和 API 6');
  check(manifest.step === 4 && manifest.version === RELEASE && manifest.toolkit.version === RELEASE,
    '安装器与 Step 4 套件版本不一致');
  for (const item of Object.values(manifest.packages)) {
    check(item.version === RELEASE, '离线组件版本不一致');
    check(/^[a-z0-9.-]+\.tgz$/.test(item.file) && sha(readFileSync(join(root, 'packages', item.file))) === item.sha256, '压缩包清单校验失败');
  }
  if (opts.verify) {
    check(Object.keys(opts).length === 1, '--verify 请单独使用');
    console.log(`校验通过，共 ${Object.keys(manifest.packages).length} 个本地包`);
    return;
  }
  check(opts.target && opts.target.trim(), '指定尚不存在的扩展目录 --target DIR 或使用 --verify');
  const items = choose(manifest, opts.profile ?? 'minimal', opts.with);
  const target = resolve(opts.target);
  const parent = realpathSync(dirname(target));
  const nearby = relative(realpathSync(root), parent);
  check(lstatSync(parent).isDirectory() && (isAbsolute(nearby) || nearby === '..' || nearby.startsWith('..' + sep)),
    '目标父目录必须已存在，且目标不能位于发行目录内');
  // mkdir is exclusive. Never run npm or roll back in a pre-existing extensions tree.
  mkdirSync(target, { mode: 0o700 });
  try {
    const deps = {};
    const worlds = {};
    mkdirSync(join(target, 'packages'));
    for (const item of items) {
      const dest = join(target, 'packages', item.file);
      copyFileSync(join(root, 'packages', item.file), dest);
      check(sha(readFileSync(dest)) === item.sha256, `复制校验失败 ${item.name}`);
      deps[item.name] = 'file:packages/' + item.file;
      worlds[item.id] = { enabled: true };
    }
    save(join(target, 'package.json'), { name: 'local-world-extensions', private: true, dependencies: deps });
    const home = mkdtempSync(join(target, '.tmp-'));
    try {
      npm(['install', '--package-lock=false', '--prefix', target], target, home);
      for (const item of items) {
        const path = join(target, 'node_modules', item.name);
        const pkg = read(join(path, 'package.json'));
        check(pkg.name === item.name && pkg.version === item.version && pkg.cortico.api === manifest.api, '安装版本不符');
        check(checksums(path) === readFileSync(join(root, 'inventory', item.file + '.sha256'), 'utf8'), `安装内容校验失败 ${item.name}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    if (opts.toolkit) {
      const cli = join(target, 'toolkit');
      cpSync(join(root, 'toolkit'), cli, { recursive: true });
      check(sha(checksums(cli)) === manifest.toolkit.sha256, '工具链复制不完整');
      if (process.platform !== 'win32') {
        for (const name of TOOLKIT_BINS) chmodSync(join(cli, name), 0o755);
      }
    }
    save(join(target, 'worlds.example.json'), { worlds });
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
  console.log(`安装完成，${items.length} 包，${items.flatMap(item => item.tools).length} 工具。请核对 worlds.example.json 和宿主已注册的 World。未修改宿主设置。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: {
      verify: { type: 'boolean' }, toolkit: { type: 'boolean' }, target: { type: 'string' }, profile: { type: 'string' }, with: { type: 'string' },
    } });
    install(import.meta.dirname, values);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

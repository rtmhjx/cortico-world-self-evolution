#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { diffPreimage, listChanges, resolvePath, restorePreimage } from '../src/io/fsx.mjs';

const COMPANION_STATE_CANDIDATES = [
  ['home', 'companion', 'data', 'wse-state'],
  ['home', 'companion', 'wse-state'],
  ['wse-state'],
];
const CONFIG_CANDIDATES = [
  ['config.json'],
  ['home', 'companion', 'config.json'],
];
const MAX_CONFIG_ASCENT = 5;

function readConfiguredStateDir(cfgPath) {
  let raw;
  try {
    raw = readFileSync(cfgPath, 'utf8');
  } catch (err) {
    return { error: err?.message ?? String(err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    return { error: `invalid JSON in ${cfgPath}: ${err?.message ?? String(err)}` };
  }
  const ws = parsed?.worlds?.workspace;
  const candidate = (typeof ws?.stateDir === 'string' && ws.stateDir.trim())
    ? ws.stateDir.trim()
    : (typeof ws?.jobsDir === 'string' && ws.jobsDir.trim() ? ws.jobsDir.trim() : '');
  if (!candidate) return { stateDir: null };
  return { stateDir: resolvePath(dirname(cfgPath), candidate) };
}

function probeHostBaseDir(baseDir, label) {
  for (const parts of COMPANION_STATE_CANDIDATES) {
    const dir = join(baseDir, ...parts);
    if (existsSync(join(dir, 'preimage'))) return { stateDir: dir, source: label };
  }
  for (const parts of CONFIG_CANDIDATES) {
    const cfgPath = join(baseDir, ...parts);
    if (!existsSync(cfgPath)) continue;
    const { stateDir } = readConfiguredStateDir(cfgPath);
    if (stateDir && existsSync(join(stateDir, 'preimage'))) {
      return { stateDir, source: `config.json (${cfgPath})` };
    }
  }
  return null;
}

function probeAncestorConfigs(cwd) {
  let cur = cwd;
  for (let depth = 0; depth <= MAX_CONFIG_ASCENT; depth++) {
    for (const parts of CONFIG_CANDIDATES) {
      const cfgPath = join(cur, ...parts);
      if (!existsSync(cfgPath)) continue;
      const { stateDir } = readConfiguredStateDir(cfgPath);
      if (stateDir && existsSync(join(stateDir, 'preimage'))) {
        return { stateDir, source: `config.json (${cfgPath})` };
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function defaultStateDirInfo(cwd = process.cwd(), env = process.env) {
  if (env.WSE_STATE_DIR?.trim()) {
    return { stateDir: resolvePath(cwd, env.WSE_STATE_DIR), source: '$WSE_STATE_DIR' };
  }
  if (existsSync(join(cwd, 'preimage'))) return { stateDir: cwd, source: 'cwd' };
  if (existsSync(join(cwd, '.wse-state', 'preimage'))) return { stateDir: join(cwd, '.wse-state'), source: 'cwd/.wse-state' };
  if (existsSync(join(cwd, 'wse-state', 'preimage'))) return { stateDir: join(cwd, 'wse-state'), source: 'cwd/wse-state' };
  for (const envKey of ['CORTICO_COMPANION_DATA', 'CORTICO_HOME']) {
    const raw = env[envKey]?.trim();
    if (!raw) continue;
    const hit = probeHostBaseDir(resolvePath(cwd, raw), `$${envKey}`);
    if (hit) return hit;
  }
  const ancestorHit = probeAncestorConfigs(cwd);
  if (ancestorHit) return ancestorHit;
  return { stateDir: join(homedir(), '.local', 'state', 'wse'), source: 'default' };
}

function resolveStateDirFromConfig(rawConfigPath, cwd = process.cwd()) {
  const cfgPath = resolvePath(cwd, rawConfigPath);
  if (!existsSync(cfgPath)) throw new Error(`Config file not found: ${cfgPath}`);
  const { stateDir, error } = readConfiguredStateDir(cfgPath);
  if (error) throw new Error(`Failed to read --config ${cfgPath}: ${error}`);
  if (!stateDir) throw new Error(`No worlds.workspace.stateDir configured in ${cfgPath}`);
  return { stateDir, source: `--config (${cfgPath})` };
}

function parseCliArgs(argv) {
  let stateDir;
  let configPath;
  let missingStateDir = false;
  let missingConfig = false;
  let unknownOpt = null;
  let limit = 20;
  let force = false;
  let help = false;
  const pos = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { help = true; continue; }
    if (a === '--force') { force = true; continue; }
    if (a === '--state-dir') {
      const next = argv[i + 1];
      if (next === undefined || !next.trim() || next.startsWith('-')) {
        if (next === '-h' || next === '--help') { help = true; continue; }
        missingStateDir = true;
        continue;
      }
      stateDir = next;
      missingStateDir = false;
      i++;
      continue;
    }
    if (a.startsWith('--state-dir=')) {
      const val = a.slice('--state-dir='.length);
      if (!val.trim()) missingStateDir = true;
      else { stateDir = val; missingStateDir = false; }
      continue;
    }
    if (a === '--config') {
      const next = argv[i + 1];
      if (next === undefined || !next.trim() || next.startsWith('-')) {
        if (next === '-h' || next === '--help') { help = true; continue; }
        missingConfig = true;
        continue;
      }
      configPath = next;
      missingConfig = false;
      i++;
      continue;
    }
    if (a.startsWith('--config=')) {
      const val = a.slice('--config='.length);
      if (!val.trim()) missingConfig = true;
      else { configPath = val; missingConfig = false; }
      continue;
    }
    if (a === '--limit' || a === '-n') {
      if (i + 1 >= argv.length) { limit = NaN; continue; }
      limit = Number(argv[++i]);
      continue;
    }
    if (a.startsWith('--limit=')) { limit = Number(a.slice('--limit='.length)); continue; }
    if (a.startsWith('-')) { unknownOpt ??= a; continue; }
    pos.push(a);
  }
  if (help) return { help: true, stateDir: undefined, stateDirSource: undefined, limit, pos };
  if (missingStateDir) throw new Error('Missing value for --state-dir');
  if (missingConfig) throw new Error('Missing value for --config');
  if (unknownOpt) throw new Error(`Unknown option: ${unknownOpt}`);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer');
  if (force && pos[0] !== 'undo') throw new Error('--force is only valid for undo');
  const resolved = stateDir
    ? { stateDir: resolvePath(process.cwd(), stateDir), source: '--state-dir' }
    : (configPath ? resolveStateDirFromConfig(configPath) : defaultStateDirInfo());
  return { help, force, stateDir: resolved.stateDir, stateDirSource: resolved.source, limit, pos };
}

function usage() {
  return [
    'Usage: wse [--state-dir <dir>] [--config <path>] <command>',
    '',
    'Commands:',
    '  changed [--limit N]    List recent preimage journal entries',
    '  diff <path-or-id>      Show unified diff between preimage and current file',
    '  undo <path-or-id> [--force]  Restore preimage (--force overwrites later changes)',
    '',
    'stateDir: --state-dir <dir> > --config <path> > $WSE_STATE_DIR > ./preimage > ./.wse-state > ./wse-state > $CORTICO_COMPANION_DATA / $CORTICO_HOME > ancestor config.json > ~/.local/state/wse',
  ].join('\n');
}

async function main() {
  const { help, force, stateDir, stateDirSource, limit, pos } = parseCliArgs(process.argv.slice(2));
  const [cmd, target] = pos;
  if (help || !cmd) {
    console.log(usage());
    process.exit(help ? 0 : 1);
  }

  if (cmd === 'changed') {
    const items = await listChanges(stateDir, { limit });
    if (!items.length) {
      console.log(`No preimage changes recorded (stateDir: ${stateDir}, source: ${stateDirSource}).`);
      console.log('Hint: --state-dir <dir> | --config <path> | $WSE_STATE_DIR | $CORTICO_COMPANION_DATA | $CORTICO_HOME picks the host wse-state dir when present.');
      return;
    }
    console.error(`stateDir: ${stateDir} (source: ${stateDirSource})`);
    for (const e of items) {
      const sizeStr = `${e.existed ? e.prevSize : 'new'}->${e.newHash ? e.newSize : 'del'}B`;
      console.log(`${e.ts}  ${e.id}  ${e.status}  ${e.op.padEnd(5)}  ${sizeStr.padEnd(12)}  ${e.path}`);
    }
    return;
  }

  if (cmd === 'diff' || cmd === 'undo') {
    if (!target) throw new Error(`Missing <path-or-id> for ${cmd}`);
    if (cmd === 'diff') {
      const out = await diffPreimage(stateDir, target, { allowPending: true });
      process.stdout.write(out ? (out.endsWith('\n') ? out : `${out}\n`) : '(no changes)\n');
      return;
    }
    const res = await restorePreimage(stateDir, target, { force });
    const verb = res.action === 'removed' ? 'Removed' : 'Restored';
    console.log(`${verb} ${res.path} (from ${res.entry.status === 'pending' ? 'verified pending ' : ''}${res.entry.id}; undo id=${res.undoEntry.id})`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch(err => {
  console.error(err?.message ?? String(err));
  process.exit(1);
});

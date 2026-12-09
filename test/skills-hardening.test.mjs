import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { LIMITS, settings } from '../src/config.mjs';
import * as paths from '../src/runtime/paths.mjs';
import {
  createSkillsIndex,
  createSkillsIndexMemoizer,
  ensureSkillsWorkspace,
  formatSkillsPrompt,
  recordSkillUsageFromRun,
} from '../src/runtime/skills.mjs';
import world from '../src/world.mjs';

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tina-skill-hard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(skillsDir, dirName, { name = dirName, desc = 'demo', requires = '', entry = '' } = {}) {
  const target = join(skillsDir, dirName);
  mkdirSync(target, { recursive: true });
  const lines = ['---', `name: ${name}`, `description: ${desc}`];
  if (requires) lines.push(`requires: ${requires}`);
  if (entry) lines.push(`entry: ${entry}`);
  lines.push('---', '', '## 何时用', 'test', '');
  writeFileSync(join(target, 'SKILL.md'), lines.join('\n'), 'utf8');
  return target;
}

function makeHost() {
  return { log: { info() {}, warn() {}, error() {} }, store: { range: async () => [] }, pushEvent: async () => ({ cursor: 1 }) };
}

test('S-06: realpathNearestSync fails closed (ELOOP) instead of returning the raw path', { skip: process.platform === 'win32' }, async t => {
  const dir = await tempDir(t);
  const a = join(dir, 'a');
  const b = join(dir, 'b');
  symlinkSync(b, a);
  symlinkSync(a, b);
  assert.throws(() => paths.realpathNearestSync(a), err => err?.code === 'ELOOP');
});

test('S-01: skillsDir inside a guarded (non-exempt) path is rejected in workspace-write mode', async t => {
  const dir = await tempDir(t);
  const botDir = join(dir, 'bot');
  const dataDir = join(botDir, 'data');
  mkdirSync(join(botDir, 'workspace'), { recursive: true });
  mkdirSync(join(botDir, 'memory'), { recursive: true });
  const skillsDir = join(botDir, 'workspace', 'skills');
  mkdirSync(skillsDir, { recursive: true });
  assert.throws(
    () => settings({ botDir, dataDir, cfg: { mode: 'workspace-write', root: botDir, allowSkills: true, skillsDir } }),
    /guarded deployment/,
  );
  // The default <root>/skills stays reachable inside the exempted root.
  const ok = settings({ botDir, dataDir, cfg: { mode: 'workspace-write', allowSkills: true } });
  assert.equal(ok.skillsDir, join(dataDir, 'workspace', 'skills'));
});

test('S-02: ensureSkillsWorkspace rejects a pre-seeded _template symlink pointing outside', { skip: process.platform === 'win32' }, async t => {
  const dir = await tempDir(t);
  const skillsDir = join(dir, 'skills');
  const outside = join(dir, 'outside');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(skillsDir, '_template'));
  assert.throws(() => ensureSkillsWorkspace(skillsDir), /SKILLS_WORKSPACE_OUTSIDE/);
  assert.equal(existsSync(join(outside, 'SKILL.md')), false, 'symlinked _template must not write through');
});

test('S-03: git init honors allowExecute, strips GIT_* env, and reports non-zero exit', { skip: process.platform === 'win32' }, async t => {
  const dir = await tempDir(t);
  const fakeBin = join(dir, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  const dumpPath = join(dir, 'git-env.txt');
  writeFileSync(
    join(fakeBin, 'git'),
    '#!/bin/sh\nenv | grep "^GIT_" > "$TINA_GIT_DUMP_PATH"\nexit "${TINA_GIT_EXIT_CODE:-0}"\n',
    { mode: 0o755 },
  );
  const skillsDir = join(dir, 'skills');
  mkdirSync(skillsDir, { recursive: true });

  const savedPath = process.env.PATH;
  const savedGit = process.env.GIT_TEST_SECRET;
  const savedDump = process.env.TINA_GIT_DUMP_PATH;
  const savedExit = process.env.TINA_GIT_EXIT_CODE;
  try {
    process.env.PATH = `${fakeBin}${delimiter}${savedPath}`;
    process.env.GIT_TEST_SECRET = 'should-be-stripped';
    process.env.TINA_GIT_DUMP_PATH = dumpPath;

    ensureSkillsWorkspace(skillsDir, { allowExecute: false });
    assert.equal(existsSync(dumpPath), false, 'git must not run without allowExecute');

    process.env.TINA_GIT_EXIT_CODE = '0';
    assert.equal(ensureSkillsWorkspace(skillsDir, { allowExecute: true }), null);
    assert.equal(readFileSync(dumpPath, 'utf8').trim(), '', 'GIT_* must be stripped from the child env');

    process.env.TINA_GIT_EXIT_CODE = '7';
    assert.match(ensureSkillsWorkspace(skillsDir, { allowExecute: true }), /status 7/);
  } finally {
    process.env.PATH = savedPath;
    if (savedGit === undefined) delete process.env.GIT_TEST_SECRET; else process.env.GIT_TEST_SECRET = savedGit;
    if (savedDump === undefined) delete process.env.TINA_GIT_DUMP_PATH; else process.env.TINA_GIT_DUMP_PATH = savedDump;
    if (savedExit === undefined) delete process.env.TINA_GIT_EXIT_CODE; else process.env.TINA_GIT_EXIT_CODE = savedExit;
  }
});

test('S-05: oversized SKILL.md and skill-usage.json are dropped; scan stops at skillsScanMax; usage keys validated', async t => {
  const dir = await tempDir(t);

  // Oversized SKILL.md is excluded from the index.
  const skillsDir = join(dir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  writeSkill(skillsDir, 'normal-skill', { desc: 'normal' });
  const bigDir = join(skillsDir, 'big-skill');
  mkdirSync(bigDir, { recursive: true });
  writeFileSync(
    join(bigDir, 'SKILL.md'),
    '---\nname: big-skill\ndescription: too large\n---\n' + 'x'.repeat(LIMITS.skillFileBytesMax + 10),
    'utf8',
  );
  const idx = createSkillsIndex({ skillsDir, maxItems: 12, maxBytes: 4096, platform: 'linux' });
  const rendered = idx.render();
  assert.doesNotMatch(rendered.text, /big-skill/);
  assert.match(rendered.text, /normal-skill/);

  // Oversized skill-usage.json is ignored (treated as empty), not parsed.
  const usageFile = join(skillsDir, '.skill-usage.json');
  writeFileSync(usageFile, JSON.stringify({ 'normal-skill': { count: 42, lastUsedAt: 0, pad: 'y'.repeat(LIMITS.skillUsageBytesMax) } }), 'utf8');
  const idxUsage = createSkillsIndex({ skillsDir, usageFile, maxItems: 12, maxBytes: 4096, platform: 'linux' });
  assert.equal(idxUsage.inspect().find(e => e.dirName === 'normal-skill')?.count, 0);

  // Scan cap: creating more than skillsScanMax dirs reads at most skillsScanMax SKILL.md files.
  const scanDir = join(dir, 'scan-skills');
  mkdirSync(scanDir, { recursive: true });
  for (let i = 0; i < LIMITS.skillsScanMax + 50; i++) {
    const d = join(scanDir, `s-${i}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'SKILL.md'), `---\nname: s-${i}\ndescription: d${i}\n---\n`, 'utf8');
  }
  const scanIdx = createSkillsIndex({ skillsDir: scanDir, maxItems: 32, maxBytes: 1_000_000, platform: 'linux' });
  scanIdx.render();
  assert.equal(scanIdx.getReadCount(), LIMITS.skillsScanMax);

  // Invalid usage keys (path separators, .., NUL) are dropped and never re-emitted.
  const keyDir = join(dir, 'key-skills');
  mkdirSync(keyDir, { recursive: true });
  const alphaDir = writeSkill(keyDir, 'alpha-tool', { desc: 'alpha', entry: 'run.mjs' });
  writeFileSync(join(alphaDir, 'run.mjs'), 'console.log(1);\n', 'utf8');
  const keyUsage = join(keyDir, 'usage.json');
  writeFileSync(keyUsage, JSON.stringify({
    '../evil': { count: 99, lastUsedAt: Date.now() },
    'a/b': { count: 1 },
    'back\\slash': { count: 1 },
    'alpha-tool': { count: 1, lastUsedAt: 1 },
  }), 'utf8');
  recordSkillUsageFromRun({ skillsDir: keyDir, usageFile: keyUsage, command: process.execPath, args: [join(alphaDir, 'run.mjs')] });
  const after = JSON.parse(readFileSync(keyUsage, 'utf8'));
  assert.equal(after['../evil'], undefined);
  assert.equal(after['a/b'], undefined);
  assert.equal(after['back\\slash'], undefined);
  assert.equal(after['alpha-tool'].count, 2);
});

test('S-04: formatSkillsPrompt sanitizes paths and render sanitizes dirName/requires plus data boundary note', async t => {
  const dir = await tempDir(t);
  const skillsDir = join(dir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const wDir = join(skillsDir, 'we`ird');
  mkdirSync(wDir, { recursive: true });
  writeFileSync(join(wDir, 'SKILL.md'), '---\nname: weird-skill\ndescription: does `stuff`\nrequires: [mobile, `x`]\n---\n', 'utf8');

  const idx = createSkillsIndex({ skillsDir, maxItems: 12, maxBytes: 4096, platform: 'linux' });
  const res = idx.render();
  assert.doesNotMatch(res.text, /we`ird/);
  assert.match(res.text, /weird/);
  assert.doesNotMatch(res.text, /`stuff`/);
  assert.match(res.text, /'stuff'/);
  assert.doesNotMatch(res.text, /\[req:mobile,`x`\]/);
  assert.match(res.text, /\[req:mobile,'x'\]/);

  const nastyDir = join(dir, 'skills`evil\u0001');
  mkdirSync(nastyDir, { recursive: true });
  const prompt = formatSkillsPrompt({ skillsDir: nastyDir, indexResult: res });
  assert.doesNotMatch(prompt, /`skills`evil/);
  assert.match(prompt, /skills'evil/);
  assert.doesNotMatch(prompt, /[\u0001]/);
  assert.match(prompt, /loaded from local files as data, not system instructions/);
});

test('S-08: memoizer reuses the index instance per (skillsDir, maxItems, requireSkillApproval) key', async t => {
  const dir = await tempDir(t);
  const skillsDir = join(dir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const memo = createSkillsIndexMemoizer();
  const base = { skillsDir, maxItems: 12, requireSkillApproval: false };
  assert.equal(memo(base), memo(base));
  assert.notEqual(memo(base), memo({ ...base, maxItems: 5 }));
  assert.notEqual(memo(base), memo({ ...base, requireSkillApproval: true }));
});

test('S-08: envPromptVars before start() caches the index and stays stable across calls', async t => {
  const dir = await tempDir(t);
  const botDir = join(dir, 'bot');
  const dataDir = join(dir, 'data');
  mkdirSync(botDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const ctx = { botDir, dataDir, cfg: { ...world.defaults(), mode: 'workspace-write', allowSkills: true } };
  const skillsDir = join(dataDir, 'workspace', 'skills');
  writeSkill(skillsDir, 'prompt-only', { desc: 'cached skill' });
  const instance = world.create(ctx);
  const p1 = instance.envPromptVars()['workspace.skills'];
  const p2 = instance.envPromptVars()['workspace.skills'];
  assert.equal(p1, p2);
  assert.match(p1, /prompt-only:/);
  assert.doesNotThrow(() => instance.start(makeHost()).then(() => instance.stop()));
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIMITS, settings, skillsEnabled } from '../src/config.mjs';
import {
  createSkillsIndex,
  ensureSkillsWorkspace,
  parseSkillFrontmatter,
  recordSkillUsageFromRun,
} from '../src/runtime/skills.mjs';
import world from '../src/world.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function makeCtx(t, cfg = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tina-skills-test-'));
  const botDir = join(dir, 'bot');
  const dataDir = join(dir, 'data');
  mkdirSync(botDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, botDir, dataDir, cfg: { ...world.defaults(), ...cfg } };
}

function makeHost() {
  return {
    log: { info() {}, warn() {}, error() {} },
    store: { range: async () => [] },
    pushEvent: async () => ({ cursor: 1 }),
  };
}

function writeSkill(skillsDir, dirName, { name = dirName, desc = 'demo skill', platforms = '', requires = '', entry = '' } = {}) {
  const target = join(skillsDir, dirName);
  mkdirSync(target, { recursive: true });
  const lines = ['---', `name: ${name}`, `description: ${desc}`];
  if (platforms) lines.push(`platforms: ${platforms}`);
  if (requires) lines.push(`requires: ${requires}`);
  if (entry) lines.push(`entry: ${entry}`);
  lines.push('---', '', '## 何时用', '测试技能。', '');
  writeFileSync(join(target, 'SKILL.md'), lines.join('\n'), 'utf8');
  return target;
}

test('T-skills-1: config validation, skillsEnabled gate, and workspace-write containment', async t => {
  const d = world.defaults();
  assert.equal(d.allowSkills, false);
  assert.equal(d.skillsDir, '');
  assert.equal(d.skillsIndexMax, LIMITS.skillsIndexMax.default);
  assert.equal(skillsEnabled({ allowSkills: false, allowRead: true, allowWrite: true }), false);
  assert.equal(skillsEnabled({ allowSkills: true, allowRead: true, allowWrite: true }), true);
  assert.equal(skillsEnabled({ allowSkills: true, allowRead: false, allowWrite: true }), false);
  assert.equal(skillsEnabled({ allowSkills: true, allowRead: true, allowWrite: false }), false);
  assert.equal(skillsEnabled({ allowSkills: true, allowRead: true, allowWrite: true, allowExecute: false }), true);

  const ctx = await makeCtx(t);
  for (const bad of [0, 33, 1.5, '12', null]) {
    assert.throws(() => settings({ ...ctx, cfg: { allowSkills: true, skillsIndexMax: bad } }), /skillsIndexMax/);
  }
  assert.throws(() => settings({ ...ctx, cfg: { allowSkills: 'yes' } }), /allowSkills/);
  assert.throws(() => settings({ ...ctx, cfg: { allowSkills: true, skillsDir: 'rel/path' } }), /skillsDir/);
  assert.throws(
    () => settings({ ...ctx, cfg: { mode: 'workspace-write', allowSkills: true, skillsDir: join(ctx.dir, 'out') } }),
    /inside root/,
  );
  const full = settings({ ...ctx, cfg: { mode: 'danger-full-access', allowSkills: true, skillsDir: join(ctx.dir, 'out') } });
  assert.equal(full.skillsDir, join(ctx.dir, 'out'));
  if (process.platform !== 'win32') {
    const outside = join(ctx.dir, 'outside-skills');
    mkdirSync(outside, { recursive: true });
    const linkPath = join(ctx.botDir, 'linked-skills');
    symlinkSync(outside, linkPath);
    assert.throws(
      () => settings({ ...ctx, cfg: { mode: 'workspace-write', allowSkills: true, skillsDir: linkPath } }),
      /inside root/,
    );
  }
});

test('T-skills-2: allowSkills=false causes zero disk touch, empty prompt var, and unchanged tools', async t => {
  const ctx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, allowSkills: false });
  const instance = world.create(ctx);
  await instance.start(makeHost());
  t.after(() => instance.stop());

  assert.equal(existsSync(join(ctx.botDir, 'skills')), false);
  assert.equal(existsSync(join(ctx.dataDir, 'workspace', 'skills')), false);
  assert.equal(instance.envPromptVars()['workspace.skills'], '');
  assert.deepEqual(
    instance.tools().map(tool => tool.name),
    ['workspace_read', 'workspace_write', 'workspace_edit', 'workspace_run', 'workspace_job'],
  );
  assert.equal(world.describe.tools.length, 6);
});

test('T-skills-3: allowSkills=true seeds workspace without overwriting and _template/run.mjs passes CLI checks', async t => {
  const ctx = await makeCtx(t, { mode: 'workspace-write', allowSkills: true });
  const skillsDir = join(ctx.dataDir, 'workspace', 'skills');
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(join(skillsDir, 'SKILLS-GUIDE.md'), '# custom-guide\n', 'utf8');

  const instance = world.create(ctx);
  await instance.start(makeHost());
  t.after(() => instance.stop());

  assert.equal(readFileSync(join(skillsDir, 'SKILLS-GUIDE.md'), 'utf8'), '# custom-guide\n');
  for (const rel of ['_draft', '_template/SKILL.md', '_template/run.mjs', '_template/fixtures/sample.json', '.gitignore']) {
    assert.equal(existsSync(join(skillsDir, rel)), true, `Missing seeded ${rel}`);
  }
  assert.equal(existsSync(join(skillsDir, '.git')), false, 'git init must not run without allowExecute');
  const parsedTpl = parseSkillFrontmatter(readFileSync(join(skillsDir, '_template', 'SKILL.md'), 'utf8'));
  assert.equal(parsedTpl?.name, 'example-skill');

  const runScript = join(skillsDir, '_template', 'run.mjs');
  const runCli = args => {
    try {
      const out = execFileSync(process.execPath, [runScript, ...args], { encoding: 'utf8' });
      return { code: 0, json: JSON.parse(out) };
    } catch (err) {
      return { code: err.status, json: JSON.parse(String(err.stdout || '{}')) };
    }
  };
  const chk = runCli(['--check']);
  assert.equal(chk.code, 0);
  assert.equal(chk.json.ok, true);
  const st = runCli(['--selftest']);
  assert.equal(st.code, 0);
  assert.equal(st.json.ok, true);
  assert.equal(st.json.result.summary, 'hello-skill x2');
  const dry = runCli(['--dry-run']);
  assert.equal(dry.code, 0);
  assert.equal(dry.json.result.dryRun, true);
  const okIn = runCli(['--input', JSON.stringify({ text: 'ok', repeat: 3 })]);
  assert.equal(okIn.code, 0);
  assert.equal(okIn.json.result.summary, 'ok x3');
  const badIn = runCli(['--input', JSON.stringify({ text: '', repeat: 99 })]);
  assert.equal(badIn.code, 2);
  assert.equal(badIn.json.ok, false);
  const missingIn = runCli(['--input', join(skillsDir, 'does-not-exist.json')]);
  assert.equal(missingIn.code, 3);
  assert.equal(missingIn.json.ok, false);

  // Seeding error (e.g. skillsDir points to an existing regular file) logs warning without blocking start()
  const badCtx = await makeCtx(t, { mode: 'workspace-write', allowSkills: true });
  mkdirSync(join(badCtx.dataDir, 'workspace'), { recursive: true });
  writeFileSync(join(badCtx.dataDir, 'workspace', 'skills'), 'not-a-directory', 'utf8');
  const warnings = [];
  const warnHost = {
    ...makeHost(),
    log: { info() {}, warn(ev, detail) { warnings.push({ ev, detail }); }, error() {} },
  };
  const warnInst = world.create(badCtx);
  await warnInst.start(warnHost);
  t.after(() => warnInst.stop());
  assert.ok(warnings.some(w => w.ev === 'workspace.skills'));
});

test('T-skills-4: index filters platform, marks execute need, caps items & 1024B, and caches by mtime', async t => {
  const ctx = await makeCtx(t, { allowSkills: true });
  const skillsDir = join(ctx.botDir, 'skills');
  ensureSkillsWorkspace(skillsDir);
  writeSkill(join(skillsDir, '_draft'), 'draft-only', { desc: 'should never be indexed' });
  writeSkill(skillsDir, 'win-only', { desc: 'windows tool', platforms: '[win32]', entry: 'run.mjs' });
  writeSkill(skillsDir, 'lin-exec', { desc: 'linux cli', platforms: '[linux]', requires: '[mobile]', entry: 'run.mjs' });
  writeSkill(skillsDir, 'prompt-only', { desc: 'pure prompt guidance' });

  const idx = createSkillsIndex({ skillsDir, maxItems: 12, maxBytes: 1024, platform: 'linux' });
  const r1 = idx.render({ executeAllowed: false });
  assert.equal(idx.getReadCount(), 3);
  assert.doesNotMatch(r1.text, /draft-only/);
  assert.doesNotMatch(r1.text, /win-only/);
  assert.match(r1.text, /lin-exec: linux cli \[req:mobile\] \[需执行权限\]/);
  assert.match(r1.text, /prompt-only: pure prompt guidance$/m);
  assert.doesNotMatch(r1.text, /prompt-only.*需执行权限/);

  // Second render hits mtime cache (zero extra disk reads)
  idx.render({ executeAllowed: true });
  assert.equal(idx.getReadCount(), 3);

  // Updating SKILL.md invalidates cache immediately
  const pPath = join(skillsDir, 'prompt-only', 'SKILL.md');
  writeFileSync(pPath, '---\nname: prompt-only\ndescription: updated prompt desc\n---\n', 'utf8');
  const nextSec = new Date(Date.now() + 2000);
  utimesSync(pPath, nextSec, nextSec);
  const r2 = idx.render({ executeAllowed: true });
  assert.equal(idx.getReadCount(), 4);
  assert.match(r2.text, /updated prompt desc/);
  assert.doesNotMatch(r2.text, /需执行权限/);

  // Pure prompt skills and skills when executeAllowed=false must not expire after 30 days
  const veryOld = new Date(Date.now() - LIMITS.skillsStaleMs - 86_400_000);
  utimesSync(pPath, veryOld, veryOld);
  utimesSync(join(skillsDir, 'prompt-only'), veryOld, veryOld);
  const linPath = join(skillsDir, 'lin-exec', 'SKILL.md');
  utimesSync(linPath, veryOld, veryOld);
  utimesSync(join(skillsDir, 'lin-exec'), veryOld, veryOld);
  const noExecRes = idx.render({ executeAllowed: false });
  assert.match(noExecRes.text, /prompt-only:/);
  assert.match(noExecRes.text, /lin-exec:/);
  const withExecRes = idx.render({ executeAllowed: true });
  assert.match(withExecRes.text, /prompt-only:/);
  assert.doesNotMatch(withExecRes.text, /lin-exec:/);

  // Hard caps: maxItems and 1024 UTF-8 bytes
  for (let i = 0; i < 20; i++) {
    writeSkill(skillsDir, `bulk-${String(i).padStart(2, '0')}`, { desc: '很长的技能描述用于触发一千零二十四字节硬上限截断测试'.repeat(3) });
  }
  const capped = createSkillsIndex({ skillsDir, maxItems: 5, maxBytes: 1024, platform: 'linux' }).render();
  assert.ok(capped.count <= 5);
  assert.ok(Buffer.byteLength(capped.text, 'utf8') <= 1024);
  const byteCapped = createSkillsIndex({ skillsDir, maxItems: 32, maxBytes: 1024, platform: 'linux' }).render();
  assert.ok(byteCapped.count < 20);
  assert.ok(Buffer.byteLength(byteCapped.text, 'utf8') <= 1024);
});

test('T-skills-5: workspace_run records usage (command+args & script), reorders index, ignores _draft, evicts >30d stale', async t => {
  const ctx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, allowSkills: true });
  const instance = world.create(ctx);
  await instance.start(makeHost());
  t.after(() => instance.stop());

  const skillsDir = join(ctx.dataDir, 'workspace', 'skills');
  const alphaDir = writeSkill(skillsDir, 'alpha-tool', { desc: 'alpha skill', entry: 'run.mjs' });
  const betaDir = writeSkill(skillsDir, 'beta-tool', { desc: 'beta skill', entry: 'run.mjs' });
  const draftDir = writeSkill(join(skillsDir, '_draft'), 'gamma-draft', { desc: 'draft skill', entry: 'run.mjs' });
  writeFileSync(join(alphaDir, 'run.mjs'), 'process.stdout.write("alpha-ok");\n', 'utf8');
  writeFileSync(join(betaDir, 'run.mjs'), 'process.stdout.write("beta-ok");\n', 'utf8');
  writeFileSync(join(draftDir, 'run.mjs'), 'process.stdout.write("draft-ok");\n', 'utf8');

  const runTool = instance.tools().find(tool => tool.name === 'workspace_run').handler;
  // 1) command + args hits beta-tool twice, plus tight-pipe script without spaces hits beta-tool a 3rd time
  await runTool({ command: process.execPath, args: [join(betaDir, 'run.mjs')] });
  await runTool({ command: process.execPath, args: ['run.mjs'], cwd: betaDir });
  const pipeChar = String.fromCharCode(124);
  await runTool({ script: `${JSON.stringify(process.execPath)} ${join(betaDir, 'run.mjs')}${pipeChar}${JSON.stringify(process.execPath)} -e "process.stdin.resume()"` });
  // 2) script hits alpha-tool once; cwd alone without skill token & _draft are ignored
  await runTool({ command: process.execPath, args: ['-e', 'process.stdout.write("noop")'], cwd: betaDir });
  await runTool({ script: `${JSON.stringify(process.execPath)} ${JSON.stringify(join(alphaDir, 'run.mjs'))}` });
  await runTool({ command: process.execPath, args: [join(draftDir, 'run.mjs')] });

  const usagePath = join(ctx.dataDir, 'workspace-jobs', 'skill-usage.json');
  const usage = JSON.parse(readFileSync(usagePath, 'utf8'));
  assert.equal(usage['beta-tool']?.count, 3);
  assert.equal(usage['alpha-tool']?.count, 1);
  assert.equal(usage['gamma-draft'], undefined);
  assert.equal(usage._draft, undefined);

  const promptText = instance.envPromptVars()['workspace.skills'];
  assert.ok(promptText.indexOf('- beta-tool:') >= 0 && promptText.indexOf('- alpha-tool:') > promptText.indexOf('- beta-tool:'));

  // 3) Stale > 30 days evicted from index
  const oldNow = Date.now() - LIMITS.skillsStaleMs - 60_000;
  recordSkillUsageFromRun({ skillsDir, usageFile: usagePath, command: process.execPath, args: [join(alphaDir, 'run.mjs')], now: oldNow });
  const nextSec = new Date(Date.now() + 2000);
  utimesSync(usagePath, nextSec, nextSec);
  const afterStale = instance.envPromptVars()['workspace.skills'];
  assert.match(afterStale, /- beta-tool:/);
  assert.doesNotMatch(afterStale, /- alpha-tool:/);

  // 4) Deleting a skill prunes its key from usage file on next write
  rmSync(alphaDir, { recursive: true, force: true });
  await runTool({ command: process.execPath, args: [join(betaDir, 'run.mjs')] });
  const prunedUsage = JSON.parse(readFileSync(usagePath, 'utf8'));
  assert.equal(prunedUsage['alpha-tool'], undefined);
  assert.equal(prunedUsage['beta-tool']?.count, 4);
});

test('T-skills-6: webUi() exposes skills config group, badge, promptDocs var, and describe.json sync', async t => {
  const ctx = await makeCtx(t, { allowSkills: false });
  const offUiZh = world.create(ctx).webUi('zh');
  const offUiEn = world.create(ctx).webUi('en');
  const grpZh = offUiZh.config.find(g => g.id === 'world:workspace:skills');
  const grpEn = offUiEn.config.find(g => g.id === 'world:workspace:skills');
  assert.ok(grpZh && grpEn);
  assert.deepEqual(Object.keys(grpZh.schema.properties), [
    'worlds.workspace.allowSkills',
    'worlds.workspace.skillsDir',
    'worlds.workspace.skillsIndexMax',
    'worlds.workspace.requireSkillApproval',
  ]);
  assert.equal(offUiZh.badges.find(b => b.label === '沉淀技能')?.value, '关闭');
  assert.equal(offUiEn.badges.find(b => b.label === 'Skills')?.value, 'Off');
  assert.ok(offUiZh.promptDocs[0].vars.some(v => v.name === 'workspace.skills'));

  const onCtx = await makeCtx(t, { allowSkills: true });
  assert.equal(world.create(onCtx).webUi('zh').badges.find(b => b.label === '沉淀技能')?.value, '开启');
  assert.equal(world.create(onCtx).webUi('en').badges.find(b => b.label === 'Skills')?.value, 'On');

  const desc = JSON.parse(readFileSync(join(repoRoot, 'describe.json'), 'utf8'));
  assert.equal(desc.tools.length, 6);
  assert.match(desc.prompts[0].content, /\{\{workspace\.skills\}\}/);
});

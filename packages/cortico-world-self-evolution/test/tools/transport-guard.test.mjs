import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseConfig, defaults } from '../../src/config.mjs';
import { GUARDED_EXTS, REWRITE_SENTINEL, countRewriteSentinel, isGuardedExt } from '../../src/io/transport-guard.mjs';
import { JobManager } from '../../src/io/jobs.mjs';
import { workspaceEdit, workspaceWrite } from '../../src/tools/edit.mjs';
import { workspaceRun } from '../../src/tools/run.mjs';

async function makeCtx(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wse-tguard-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const rootDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  await mkdir(rootDir, { recursive: true });
  return { rootDir, stateDir };
}

test('transport guard: sentinel is assembled at runtime and extension table matches the brief', () => {
  assert.equal(REWRITE_SENTINEL, '[' + 'invalid URL' + ']');
  assert.equal(countRewriteSentinel(`a ${REWRITE_SENTINEL} b ${REWRITE_SENTINEL}`), 2);
  assert.equal(countRewriteSentinel('nothing here'), 0);
  assert.equal(countRewriteSentinel(undefined), 0);
  assert.equal(isGuardedExt('src/app.mjs'), true);
  assert.equal(isGuardedExt('C:\\work\\deploy.ps1'), true);
  assert.equal(isGuardedExt('notes/README.md'), false);
  assert.equal(isGuardedExt('out/summary.json'), true);
  for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.py', '.sh', '.bash', '.ps1', '.json', '.yaml', '.yml', '.toml']) {
    assert.equal(GUARDED_EXTS.has(ext), true, `missing guarded ext ${ext}`);
  }
  assert.equal(GUARDED_EXTS.has('.md'), false);
  assert.equal(GUARDED_EXTS.has('.txt'), false);
});

test('config exposes invalidUrlGuard (default true) as the escape hatch', () => {
  assert.equal(defaults().invalidUrlGuard, true);
  const cfg = parseConfig({ rootDir: '/tmp/wse-x', stateDir: '/tmp/wse-s', envDir: '/tmp/wse-e' });
  assert.equal(cfg.invalidUrlGuard, true);
  assert.equal(parseConfig({ rootDir: '/tmp/wse-x', stateDir: '/tmp/wse-s', envDir: '/tmp/wse-e', invalidUrlGuard: false }).invalidUrlGuard, false);
});

test('workspaceRun fail-fasts on script/steps sentinel and never starts a child process', async t => {
  const ctx = await makeCtx(t);
  let started = 0;
  const jobManager = { runWithWait: async () => { started++; throw new Error('child process must not start'); } };
  const bad = `node -e "console.log('${REWRITE_SENTINEL}')"`;
  await assert.rejects(
    workspaceRun({ script: bad }, { ...ctx, jobManager }),
    (err) => err.code === 'WORKSPACE_INPUT_REWRITTEN' && /WORKSPACE_INPUT_REWRITTEN/.test(err.message) && /script/.test(err.message),
  );
  await assert.rejects(
    workspaceRun({ steps: [{ label: 'ok', script: 'echo ok' }, { label: 'bad', script: bad }] }, { ...ctx, jobManager }),
    (err) => err.code === 'WORKSPACE_INPUT_REWRITTEN' && /steps\[1\]\.script/.test(err.message),
  );
  assert.equal(started, 0);
});

test('workspaceRun still runs clean scripts; invalidUrlGuard:false is the explicit escape hatch', async t => {
  const ctx = await makeCtx(t);
  const jm = new JobManager({ stateDir: ctx.stateDir });
  t.after(() => jm.dispose());
  const ok = await workspaceRun({ script: 'echo clean-run' }, { ...ctx, jobManager: jm, useScope: false });
  assert.match(ok.split('\n')[0], /^RUN exit=0/);
  assert.match(ok, /clean-run/);
  const escaped = await workspaceRun({ script: `echo '${REWRITE_SENTINEL}'` }, { ...ctx, jobManager: jm, useScope: false, invalidUrlGuard: false });
  assert.match(escaped.split('\n')[0], /^RUN exit=0/);
});

test('workspace_write fails fast on .mjs/.py payloads without touching disk', async t => {
  const ctx = await makeCtx(t);
  await assert.rejects(
    workspaceWrite({ path: 'app.mjs', text: `export const u = '${REWRITE_SENTINEL}';\n` }, ctx),
    (err) => err.code === 'WORKSPACE_INPUT_REWRITTEN' && /workspace_write\.text/.test(err.message),
  );
  assert.equal(existsSync(join(ctx.rootDir, 'app.mjs')), false);
  await assert.rejects(workspaceWrite({ path: 'tools/run.py', text: `URL = '${REWRITE_SENTINEL}'\n` }, ctx), /WORKSPACE_INPUT_REWRITTEN/);
  assert.equal(existsSync(join(ctx.rootDir, 'tools/run.py')), false);
  // escape hatch lets the payload through (explicit opt-out only)
  const out = await workspaceWrite({ path: 'app.mjs', text: `export const u = '${REWRITE_SENTINEL}';\n` }, { ...ctx, invalidUrlGuard: false });
  assert.match(out.split('\n')[0], /^WRITE app\.mjs/);
});

test('workspace_edit fails fast on guarded extensions and leaves the original file intact', async t => {
  const ctx = await makeCtx(t);
  const p = join(ctx.rootDir, 'calc.py');
  await writeFile(p, 'def add(a, b):\n    return a + b\n');
  await assert.rejects(
    workspaceEdit({ path: 'calc.py', old: 'return a + b', new: `return '${REWRITE_SENTINEL}'` }, ctx),
    (err) => err.code === 'WORKSPACE_INPUT_REWRITTEN' && /workspace_edit\.edits\[0\]\.new/.test(err.message),
  );
  assert.equal(await readFile(p, 'utf8'), 'def add(a, b):\n    return a + b\n');
  await assert.rejects(
    workspaceEdit({ path: 'calc.py', edits: [{ old: 'a + b', new: `x = '${REWRITE_SENTINEL}'` }] }, ctx),
    /WORKSPACE_INPUT_REWRITTEN/,
  );
  assert.equal(await readFile(p, 'utf8'), 'def add(a, b):\n    return a + b\n');
});

test('workspace_write / workspace_edit let docs (.md/.txt) quote the sentinel through untouched', async t => {
  const ctx = await makeCtx(t);
  const md = await workspaceWrite({ path: 'notes/report.md', text: `audit: upstream rewrote args to ${REWRITE_SENTINEL} (${REWRITE_SENTINEL})\n` }, ctx);
  assert.match(md.split('\n')[0], /^WRITE notes\/report\.md/);
  assert.equal(await readFile(join(ctx.rootDir, 'notes/report.md'), 'utf8'), `audit: upstream rewrote args to ${REWRITE_SENTINEL} (${REWRITE_SENTINEL})\n`);
  const txt = await workspaceWrite({ path: 'notes/log.txt', text: `line ${REWRITE_SENTINEL}\n` }, ctx);
  assert.match(txt.split('\n')[0], /^WRITE notes\/log\.txt/);
  const ed = await workspaceEdit({ path: 'notes/report.md', old: 'audit:', new: `audit ${REWRITE_SENTINEL}:` }, ctx);
  assert.match(ed.split('\n')[0], /^EDIT notes\/report\.md/);
  assert.match(await readFile(join(ctx.rootDir, 'notes/report.md'), 'utf8'), new RegExp(REWRITE_SENTINEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

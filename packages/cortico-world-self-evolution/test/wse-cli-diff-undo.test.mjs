import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicReplace } from '../src/io/fsx.mjs';

const CLI = fileURLToPath(new URL('../bin/wse.mjs', import.meta.url));

function runWse(args, { cwd, env = {} } = {}) {
  const merged = { ...process.env, ...env };
  delete merged.WSE_STATE_DIR;
  delete merged.CORTICO_COMPANION_DATA;
  delete merged.CORTICO_HOME;
  if (env.WSE_STATE_DIR) merged.WSE_STATE_DIR = env.WSE_STATE_DIR;
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env: merged, encoding: 'utf8' });
}

test('wse diff supports <path> and <id>, reports no changes when matched, and errors on unknown target', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wse-cli-diff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const file = join(root, 'sample.txt');

  await writeFile(file, 'alpha\nbeta\n', 'utf8');
  const { preimage } = await atomicReplace(file, 'alpha\ngamma\n', { stateDir, op: 'edit' });
  assert.ok(preimage?.id);

  const byPath = runWse(['--state-dir', stateDir, 'diff', file], { cwd: root });
  assert.equal(byPath.status, 0, byPath.stderr);
  assert.match(byPath.stdout, new RegExp(`--- preimage/${preimage.id}`));
  assert.match(byPath.stdout, /\+\+\+ current\/sample\.txt/);
  assert.match(byPath.stdout, /^-beta$/m);
  assert.match(byPath.stdout, /^\+gamma$/m);

  const byId = runWse(['diff', preimage.id], { cwd: root, env: { WSE_STATE_DIR: stateDir } });
  assert.equal(byId.status, 0, byId.stderr);
  assert.equal(byId.stdout, byPath.stdout);

  // Matching preimage content yields explicit (no changes) marker.
  await writeFile(file, 'alpha\nbeta\n', 'utf8');
  const noDiff = runWse(['--state-dir', stateDir, 'diff', preimage.id], { cwd: root });
  assert.equal(noDiff.status, 0, noDiff.stderr);
  assert.equal(noDiff.stdout, '(no changes)\n');

  const missing = runWse(['--state-dir', stateDir, 'diff', 'nonexistent-entry-id'], { cwd: root });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /WSE_PREIMAGE_NOT_FOUND/);
});

test('wse undo restores modified files by path and removes newly created files by id', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wse-cli-undo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');

  // 1. Existing file edit -> undo by path restores original content and records reversible undo entry.
  const existing = join(root, 'notes.txt');
  await writeFile(existing, 'v1-original\n', 'utf8');
  const { preimage: editEntry } = await atomicReplace(existing, 'v2-edited\n', { stateDir, op: 'edit' });
  assert.equal(await readFile(existing, 'utf8'), 'v2-edited\n');

  const undoRes = runWse(['--state-dir', stateDir, 'undo', existing], { cwd: root });
  assert.equal(undoRes.status, 0, undoRes.stderr);
  assert.match(undoRes.stdout, new RegExp(`^Restored .*notes\\.txt \\(from ${editEntry.id}; undo id=[^)]+\\)`));
  assert.equal(await readFile(existing, 'utf8'), 'v1-original\n');

  const changed = runWse(['--state-dir', stateDir, 'changed', '--limit', '5'], { cwd: root });
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /\bundo\b/);

  // 2. Newly created file -> undo by id removes file from disk.
  const created = join(root, 'created.txt');
  const { preimage: createEntry } = await atomicReplace(created, 'fresh-content\n', { stateDir, op: 'write' });
  assert.equal(existsSync(created), true);

  const removeRes = runWse(['--state-dir', stateDir, 'undo', createEntry.id], { cwd: root });
  assert.equal(removeRes.status, 0, removeRes.stderr);
  assert.match(removeRes.stdout, new RegExp(`^Removed .*created\\.txt \\(from ${createEntry.id}; undo id=[^)]+\\)`));
  assert.equal(existsSync(created), false);
});

test('wse undo blocks overwriting subsequent edits without --force and overwrites with --force', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wse-cli-force-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const target = join(root, 'guarded.txt');

  await writeFile(target, 'baseline-v1\n', 'utf8');
  const { preimage } = await atomicReplace(target, 'managed-v2\n', { stateDir, op: 'edit' });
  // External later modification invalidates expected newHash.
  await writeFile(target, 'external-v3\n', 'utf8');

  const blocked = runWse(['--state-dir', stateDir, 'undo', target], { cwd: root });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /WORKSPACE_CONFLICT/);
  assert.match(blocked.stderr, /--force/);
  assert.equal(await readFile(target, 'utf8'), 'external-v3\n');

  const forced = runWse(['--state-dir', stateDir, 'undo', preimage.id, '--force'], { cwd: root });
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, new RegExp(`^Restored .*guarded\\.txt \\(from ${preimage.id}; undo id=[^)]+\\)`));
  assert.equal(await readFile(target, 'utf8'), 'baseline-v1\n');
});

test('wse CLI validates missing targets, --force scope, unknown options/commands, and --help', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wse-cli-args-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');

  const helpRes = runWse(['--help'], { cwd: root });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /diff <path-or-id>/);
  assert.match(helpRes.stdout, /undo <path-or-id> \[--force\]/);

  const noCmd = runWse([], { cwd: root });
  assert.equal(noCmd.status, 1);
  assert.match(noCmd.stdout, /Usage: wse/);

  const diffNoArg = runWse(['--state-dir', stateDir, 'diff'], { cwd: root });
  assert.equal(diffNoArg.status, 1);
  assert.match(diffNoArg.stderr, /Missing <path-or-id> for diff/);

  const undoNoArg = runWse(['--state-dir', stateDir, 'undo'], { cwd: root });
  assert.equal(undoNoArg.status, 1);
  assert.match(undoNoArg.stderr, /Missing <path-or-id> for undo/);

  const forceOnDiff = runWse(['--state-dir', stateDir, 'diff', 'any-id', '--force'], { cwd: root });
  assert.equal(forceOnDiff.status, 1);
  assert.match(forceOnDiff.stderr, /--force is only valid for undo/);

  const unknownOpt = runWse(['--bogus-flag'], { cwd: root });
  assert.equal(unknownOpt.status, 1);
  assert.match(unknownOpt.stderr, /Unknown option: --bogus-flag/);

  const unknownCmd = runWse(['--state-dir', stateDir, 'bogus'], { cwd: root });
  assert.equal(unknownCmd.status, 1);
  assert.match(unknownCmd.stderr, /Unknown command: bogus/);
});

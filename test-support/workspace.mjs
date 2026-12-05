import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspace } from '../src/runtime/index.mjs';

export function tempArea(t) {
  const root = mkdtempSync(join(tmpdir(), 'workspace-test-'));
  const closers = [];
  t.after(async () => {
    try { for (const close of closers.reverse()) await close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return { root, after: close => closers.push(close) };
}

export async function makeWorkspace(t, { durable, ...options } = {}) {
  const area = tempArea(t);
  const ws = await openWorkspace({ root: area.root, jobsDir: durable ? join(area.root, 'jobs') : undefined, ...options });
  area.after(() => ws.dispose());
  const invoke = async (name, args, context) => JSON.parse(await ws.handlers.get(name)(args, context));
  return { ...area, ws, invoke, run: (args, ctx) => invoke('workspace_run', args, ctx), job: args => invoke('workspace_job', args) };
}

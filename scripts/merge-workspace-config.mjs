#!/usr/bin/env node
// Streaming through stdin/stdout keeps the user's source file and the running
// process untouched. No paths, credentials or section contents appear in errors.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const section = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function mergeWorkspaceConfig(input) {
  if (!section(input?.worlds)) throw new Error('Expected a configuration object with a worlds section');
  const { workspace, 'world-operator': bridge, ...others } = input.worlds;
  if (bridge === undefined) {
    if (workspace === undefined) return input;
    if (!section(workspace)) throw new Error('Expected a workspace object');
    if (workspace.operator !== undefined) {
      if (!section(workspace.operator)) throw new Error('Expected an operator object');
      return input;
    }
    // New combined installations opt into both tools. A migration from a
    // standalone workspace must preserve the old capability set.
    return { ...input, worlds: { ...others, workspace: { ...workspace, operator: { enabled: false } } } };
  }
  if (!section(bridge) || !section(workspace)) throw new Error('Expected both workspace and world-operator sections');
  if (workspace.operator !== undefined && !isDeepStrictEqual(workspace.operator, bridge)) {
    throw new Error('Conflicting workspace.operator and world-operator settings');
  }
  if (workspace.enabled !== true && bridge.enabled === true) {
    throw new Error('Workspace is disabled. Keep the standalone operator or explicitly choose operator-only mode.');
  }
  // A missing enabled flag on a previously independent operator is not
  // consent to enable the new component.
  const operator = { enabled: false, ...bridge };
  return { ...input, worlds: { ...others, workspace: { ...workspace, operator } } };
}

/** Match Cortico's deployment > Bot package > World template precedence.
 * Report presence only. Never read or rewrite a user's custom prompt. */
export function promptOverrides(roots) {
  const found = [];
  for (const kind of ['deployment', 'bot']) {
    const root = roots[kind];
    if (root === undefined) continue;
    let directory = false;
    try { directory = statSync(root).isDirectory(); } catch {}
    if (!directory) throw new Error('Invalid prompt root for ' + kind);
    for (const component of ['workspace', 'world-operator']) {
      if (existsSync(join(root, 'worlds', component, 'ENV_PROMPT.md'))) found.push({ kind, component });
    }
  }
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { deployment: { type: 'string' }, bot: { type: 'string' } } });
  const review = promptOverrides(values);
  if (review.length) console.error(JSON.stringify({ review }));
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); }
  catch { throw new Error('Expected JSON configuration on stdin'); }
  process.stdout.write(JSON.stringify(mergeWorkspaceConfig(input), null, 2) + '\n');
}

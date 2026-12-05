import { AGENTS, DEFAULT_WAIT_LIMIT, defaultWait, MAX_TIMEOUT_MS, PERMS, subagentEnabled } from './config.mjs';

const str = { type: 'string' };
const obj = (properties, required = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export function getWorkspaceSpecs({
  unrestricted = true,
  shell = 'the host shell',
  maxWaitMs = DEFAULT_WAIT_LIMIT,
  defaultWaitMs = defaultWait(maxWaitMs),
  permissions = PERMS,
  allowSubagent = false,
  skillPath,
} = {}) {
  const perms = permissions instanceof Set ? permissions : new Set(permissions);
  const scope = unrestricted ? 'anywhere the OS account can access' : 'inside the workspace root';
  const specs = [];
  if (perms.has('read')) specs.push({
    name: 'workspace_read', tags: ['read'],
    description: `Read a UTF-8 file in 64 KiB pages, or list a directory, ${scope}. Relative paths start at the workspace root. ` +
      `For the next page pass offset=nextOffset.` + (skillPath ? ` Before your first edit or command, read ${skillPath}.` : ''),
    parameters: obj({ path: str, offset: { type: 'integer', minimum: 0 },
      version: { type: 'string', description: 'Optional. Fail if the file no longer has this version.' } }, ['path']),
  });
  if (perms.has('write')) specs.push({
    name: 'workspace_write', tags: ['write'],
    description: `Write a whole UTF-8 file ${scope}. Without version: create it (fails if it exists; creates parent folders). ` +
      `With version from workspace_read: replace the file atomically.`,
    parameters: obj({ path: str, text: str, version: str }, ['path', 'text']),
  }, {
    name: 'workspace_edit', tags: ['write'],
    description: `Replace exact text in a file ${scope}. Each oldString must occur exactly once in the version you read. All edits apply atomically or none do.`,
    parameters: obj({ path: str, version: str, edits: { type: 'array', minItems: 1,
      items: obj({ oldString: { type: 'string', minLength: 1 }, newString: str }, ['oldString', 'newString']) } },
    ['path', 'version', 'edits']),
  });
  if (perms.has('execute')) specs.push({
    name: 'workspace_run', tags: ['act'], interruptible: true,
    description: `Run a command with the OS account's full rights (NOT sandboxed; default cwd is the workspace root). ` +
      `Use script (${shell}) for pipes, or command + args to avoid quoting. Waits up to waitMs (default ${defaultWaitMs}); ` +
      `if still running it returns a job id and wakes this session when done. End the turn instead of polling.`,
    parameters: obj({ script: str, command: str, args: { type: 'array', items: str }, cwd: str,
      waitMs: { type: 'integer', minimum: 0, maximum: maxWaitMs }, timeoutMs: { type: 'integer', minimum: 100 } }),
  }, {
    name: 'workspace_job', tags: ['act'],
    description: 'List, read or cancel background jobs started by workspace_run. Reading a running job shows its latest output.',
    parameters: obj({ action: { type: 'string', enum: ['list', 'read', 'cancel'] }, id: str }, ['action']),
  });
  if (subagentEnabled({ allowSubagent, permissions: perms })) specs.push({
    name: 'workspace_subagent', tags: ['act'],
    description: 'Detect coding CLIs or spawn a background task (agent, prompt). End the turn and await workspace.subagent. ' +
      'Use id to read its handoff, cancel or clean up a finished worktree. Isolation defaults on in Git.',
    parameters: obj({ action: { type: 'string', enum: ['detect', 'spawn', 'list', 'read', 'cancel', 'cleanup'] },
      agent: { type: 'string', enum: AGENTS }, prompt: str, cwd: str, isolateWorktree: { type: 'boolean' },
      timeoutMs: { type: 'integer', minimum: 100, maximum: MAX_TIMEOUT_MS }, id: str,
      offset: { type: 'integer', minimum: 0, description: 'list only. Continue at nextOffset.' } }, ['action']),
  });
  return specs;
}

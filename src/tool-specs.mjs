import { AGENTS, DEFAULT_WAIT_LIMIT, defaultWait, LIMITS, PERMS, permits, subagentEnabled } from './config.mjs';

const str = { type: 'string' };
const obj = (properties, required = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export function getWorkspaceSpecs(cfg = {}) {
  const { unrestricted = false, shell = 'the host shell', maxWaitMs = DEFAULT_WAIT_LIMIT,
    defaultWaitMs = defaultWait(maxWaitMs), skillPath } = cfg;
  const perms = new Set(PERMS.filter(p => permits(cfg, p)));
  const scope = unrestricted ? 'anywhere the OS account can access' : 'inside the workspace root';
  const specs = [];
  if (perms.has('read')) specs.push({
    name: 'workspace_read', tags: ['read'],
    description: `Read a UTF-8 file in 64 KiB pages, or list a directory, ${scope}. Relative paths start at the workspace root. ` +
      `Pass offset=nextOffset while complete is false.` + (skillPath ? ` Read ${skillPath} before your first edit or command.` : ''),
    parameters: obj({ path: str, offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: LIMITS.readBytes.min, maximum: LIMITS.readBytes.max },
      version: { type: 'string', description: 'Optional. Fail if the file no longer has this version.' } }, ['path']),
  });
  if (perms.has('write')) specs.push({
    name: 'workspace_write', tags: ['write'],
    description: `Create a UTF-8 file ${scope} (creates parent folders; fails if it exists), or pass version from workspace_read to replace atomically.`,
    parameters: obj({ path: str, text: str, version: str }, ['path', 'text']),
  }, {
    name: 'workspace_edit', tags: ['write'],
    description: `Atomically replace exact text in a file ${scope}. Each oldString must match once in the read version; all edits apply or none do.`,
    parameters: obj({ path: str, version: str, edits: { type: 'array', minItems: 1,
      items: obj({ oldString: { type: 'string', minLength: 1 }, newString: str }, ['oldString', 'newString']) } },
    ['path', 'version', 'edits']),
  });
  if (perms.has('execute')) specs.push({
    name: 'workspace_run', tags: ['act'], interruptible: true,
    description: `Run a host command with full OS account rights (NOT sandboxed; default cwd is workspace root). ` +
      `Use script (${shell}) for pipes, or command + args to avoid quoting. Waits up to waitMs (default ${defaultWaitMs}); ` +
      `longer tasks return a job id and wake on workspace.job. End the turn instead of polling.`,
    parameters: obj({ script: str, command: str, args: { type: 'array', items: str }, cwd: str,
      waitMs: { type: 'integer', minimum: LIMITS.waitMs.min, maximum: maxWaitMs },
      timeoutMs: { type: 'integer', minimum: LIMITS.timeoutMs.min, maximum: LIMITS.timeoutMs.max } }),
  }, {
    name: 'workspace_job', tags: ['act'],
    description: 'List, read live or final output, cancel background jobs, or status/cancel/discard sandbox lanes (laneId).',
    parameters: obj({
      action: { type: 'string', enum: ['list', 'read', 'status', 'cancel', 'discard'] },
      id: str,
      laneId: str,
    }, ['action']),
  });
  if (subagentEnabled(cfg)) specs.push({
    name: 'workspace_subagent', tags: ['act'],
    description: 'Delegate coding tasks to local CLIs or sandbox lanes (detect, spawn, list, read, cancel, cleanup). ' +
      'Spawn takes prompt (+ agent or sandbox:true); wait for workspace.subagent, then read (id=subagentId) and cleanup.',
    parameters: obj({ action: { type: 'string', enum: ['detect', 'spawn', 'list', 'read', 'cancel', 'cleanup'] },
      agent: { type: 'string', enum: AGENTS }, prompt: str, cwd: str, isolateWorktree: { type: 'boolean' },
      sandbox: { type: 'boolean' }, sandboxNetwork: { type: 'string', enum: ['none'] }, tests: str,
      timeoutMs: { type: 'integer', minimum: LIMITS.timeoutMs.min, maximum: LIMITS.timeoutMs.max }, id: str,
      offset: { type: 'integer', minimum: 0, description: 'list only. Continue at nextOffset.' } }, ['action']),
  });
  return specs;
}

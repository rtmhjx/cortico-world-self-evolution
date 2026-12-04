const str = { type: 'string' };
const obj = (properties, required = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export function getWorkspaceSpecs({
  unrestricted = true,
  shell = 'the host shell',
  maxWaitMs = 600000,
  defaultWaitMs = Math.min(60000, maxWaitMs),
  permissions = new Set(['read', 'write', 'execute']),
  skillPath,
} = {}) {
  const perms = permissions instanceof Set ? permissions : new Set(permissions);
  const scope = unrestricted ? 'anywhere the OS account can access' : 'inside the workspace root';
  const specs = [];
  if (perms.has('read')) specs.push({
    name: 'workspace_read', tags: ['read'],
    description: `Read a UTF-8 file in 64 KiB pages, or list a directory, ${scope}. Relative paths start at the workspace root. ` +
      `offset, limit and nextOffset count UTF-8 bytes. Seek at a character boundary without version, or reuse version for consistent pages.` + (skillPath ? ` For examples and troubleshooting, see ${skillPath}.` : ''),
    parameters: obj({ path: str, limit: { type: 'integer', minimum: 4, maximum: 262144 }, offset: { type: 'integer', minimum: 0 },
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
    description: `Run with full OS account rights and no sandbox. cwd defaults to the workspace root. ` +
      `Use script (${shell}) for pipes or command + args to avoid quoting. timeoutMs limits runtime. ` +
      `After waitMs (default ${defaultWaitMs}, 0 for background), a running command returns a job id. ` +
      `See notifyOnCompletion on the job receipt. Independent work can continue.`,
    parameters: obj({ script: str, command: str, args: { type: 'array', items: str }, cwd: str,
      waitMs: { type: 'integer', minimum: 0, maximum: maxWaitMs }, timeoutMs: { type: 'integer', minimum: 100 } }),
  }, {
    name: 'workspace_job', tags: ['act'],
    description: 'List, read or cancel background jobs started by workspace_run. Reading a running job shows its latest output.',
    parameters: obj({ action: { type: 'string', enum: ['list', 'read', 'cancel'] }, id: str,
      sinceOutputBytes: { type: 'integer', minimum: 0, description: 'On read, pass prior outputBytes for newOutputBytes. Running tail is empty if unchanged.' } }, ['action']),
  });
  return specs;
}

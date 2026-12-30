import { DEFAULT_JOB_WAIT_SEC, DEFAULT_WAIT_SEC, MAX_WAIT_SEC, PERMS } from './config.mjs';

const str = { type: 'string' };
const neStr = { type: 'string', minLength: 1 };
const bool = { type: 'boolean' };
const obj = (properties, required = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export const TOOL_SUMMARIES = Object.freeze({
  workspace_read: { zh: '读取宿主文件、范围、符号或列目录。', en: 'Read host files, ranges or symbols, or list directories.' },
  workspace_edit: { zh: '用行哈希锚或旧文本原子改宿主文件，附新锚与语法检查。', en: 'Atomically edit a host file via line-hash anchors or old text.' },
  workspace_write: { zh: '新建、覆写或追加宿主文件（POSIX +x），附语法检查。', en: 'Create, replace, or append a host file (POSIX +x) with syntax check.' },
  workspace_search: { zh: '搜索宿主文件或按时间列出文件。', en: 'Search host files or list newest files.' },
  workspace_run: { zh: '运行宿主脚本、多步巡检或持久会话（shell/python/node）。', en: 'Run host scripts, multi-step checks, or persistent shell/python/node REPLs.' },
  workspace_job: { zh: '跟踪宿主后台作业/会话：wait（until/600s）、tail、input、cancel、list。', en: 'Follow host background jobs/sessions: wait (until & 600s cap), tail, input, cancel, list.' },
});

export const WORKSPACE_EVENTS = Object.freeze([{
  type: 'workspace.job',
  trigger: 'flush',
  description: { zh: '后台命令已结束，携带作业 ID、状态与退出码。', en: 'A background command ended; includes job ID, status, and exit code.' },
}]);

const TOOL_PERM = Object.freeze({
  workspace_read: 'read', workspace_write: 'write', workspace_edit: 'write',
  workspace_search: 'read', workspace_run: 'execute', workspace_job: 'execute',
});

/** Single source of truth for the 6 self-evolution workspace tool schemas. */
export function getWorkspaceSpecs(cfg = {}) {
  const perms = cfg.permissions instanceof Set ? cfg.permissions : new Set(PERMS);
  const waitDef = Number.isFinite(cfg.defaultWaitSec) ? cfg.defaultWaitSec : DEFAULT_WAIT_SEC;

  const timeout = cfg.defaultTimeoutSec ? `${cfg.defaultTimeoutSec}s` : 'none';
  const line = cfg.withHash === false ? 'N|' : 'N:hh|';
  const allSpecs = [
    {
      name: 'workspace_read', tags: ['read'], maxResultChars: 42_000,
      description: `List directories or read files in the host project (${line}text). Ranges: file:120-220, file:300-, log:-80. Symbols: file#fn, file#Class.method. Large files may include a #symbol outline.`,
      parameters: obj({
        paths: { type: 'array', minItems: 1, maxItems: 8, items: neStr },
        budget: { type: 'integer', minimum: 1, maximum: 40_960, description: 'Max UTF-8 bytes.' },
      }, ['paths']),
    },
    {
      name: 'workspace_edit', tags: ['write'],
      description: 'Atomically apply edits to one host file. Each new replaces a line anchor (at) or matching text (old). Empty new deletes.',
      parameters: obj({
        path: neStr,
        version: { ...neStr, description: 'Reject changed versions.' },
        edits: {
          type: 'array', minItems: 1,
          items: obj({
            at: { ...str, description: 'N:hh, N:hh-M:hh or N:hh+ (insert after).' },
            old: { ...str, description: 'Unique text or anchor check.' },
            new: str,
          }, ['new']),
        },
      }, ['path', 'edits']),
    },
    {
      name: 'workspace_write', tags: ['write'],
      description: 'Write a host file. mode=append adds text at the end. mode=replace (default) overwrites all content. exec sets POSIX +x.',
      parameters: obj({
        path: neStr, text: str, mode: { type: 'string', enum: ['append', 'replace'] }, append: bool, exec: bool,
      }, ['path', 'text']),
    },
    {
      name: 'workspace_search', tags: ['read'],
      description: `Regex or literal search of host files (${line}text). Omit pattern for newest files. all includes hidden and ignored files.${perms.has('execute') ? ' Long searches may return a job ID after up to ' + waitDef + 's.' : ''}`,
      parameters: obj({
        pattern: neStr, path: neStr, glob: neStr, literal: bool,
        context: { type: 'integer', minimum: 0, maximum: 20 },
        max: { type: 'integer', minimum: 1, maximum: 500, description: 'Hits or files (default 60).' },
        filesOnly: bool, all: bool,
      }),
    },
    {
      name: 'workspace_run', tags: ['act'],
      description: 'Run a host script or independent steps. Nonzero exits allow later steps. Backgrounding or timeout stops scheduling. A job ID indicates pending work.',
      parameters: obj({
        script: neStr, stdin: str,
        session: { ...neStr, description: 'Persistent shell, python, node or <lang>:<name>.' },
        steps: { type: 'array', minItems: 1, maxItems: 12, items: obj({ label: neStr, script: neStr, command: neStr, args: { type: 'array', items: str }, stdin: str }) },
        cwd: neStr, env: { type: 'object', additionalProperties: str },
        wait: { type: 'number', minimum: 0, maximum: MAX_WAIT_SEC, description: `Foreground seconds. Values above ${waitDef} are capped at this deployment limit. Use 0 to background immediately.` },
        timeout: { type: 'number', minimum: 0, description: `Hard limit in seconds (0 disables, default ${timeout}).` },
      }),
    },
    {
      name: 'workspace_job', tags: ['act'],
      description: 'Track host jobs and sessions by id (optional for list). wait ends on exit, until regex or time limit. tail reads recent output. cancel stops a job or session.',
      parameters: obj({
        action: { type: 'string', enum: ['wait', 'tail', 'cancel', 'list', 'input'] },
        id: neStr,
        input: { ...str, description: 'stdin line for input.' },
        wait: { type: 'number', minimum: 0, maximum: MAX_WAIT_SEC, description: `Seconds (default ${DEFAULT_JOB_WAIT_SEC}).` },
        until: { type: 'string', minLength: 1, maxLength: 256 },
        lines: { type: 'integer', minimum: 1, description: 'Tail lines (default 80).' },
      }, ['action']),
    },
  ];
  return allSpecs.filter(s => perms.has(TOOL_PERM[s.name]));
}

/** Build static describe.tools entries for Cortico extension catalog. */
export function describeWorkspaceTools() {
  return getWorkspaceSpecs().map(({ name, description, parameters, tags, maxResultChars }) => ({
    name, description, parameters, tags,
    ...(maxResultChars !== undefined && { maxResultChars }),
    summary: TOOL_SUMMARIES[name],
  }));
}

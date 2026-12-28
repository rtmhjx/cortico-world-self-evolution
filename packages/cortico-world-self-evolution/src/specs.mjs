import { DEFAULT_JOB_WAIT_SEC, DEFAULT_WAIT_SEC, MAX_WAIT_SEC, PERMS } from './config.mjs';

const str = { type: 'string' };
const neStr = { type: 'string', minLength: 1 };
const bool = { type: 'boolean' };
const obj = (properties, required = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export const TOOL_SUMMARIES = Object.freeze({
  workspace_read: { zh: '读取宿主文件（非记忆笔记；支持范围/#符号）或列目录。', en: 'Read host files (not memory; ranges/#symbol/outline) or list host dirs.' },
  workspace_edit: { zh: '用行哈希锚或旧文本原子改宿主文件，附新锚与语法检查。', en: 'Atomically edit a host file via line-hash anchors or old text.' },
  workspace_write: { zh: '新建、覆写或追加宿主文件（POSIX +x），附语法检查。', en: 'Create, replace, or append a host file (POSIX +x) with syntax check.' },
  workspace_search: { zh: 'ripgrep 搜宿主代码（返回 N:hh| 锚）或按时间列文件。', en: 'ripgrep host codebase (N:hh| anchors) or list newest files.' },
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

  const allSpecs = [
    {
      name: 'workspace_read', tags: ['read'], maxResultChars: 42_000,
      description: 'Read host files or list a host dir (not memory notes; use instead of head/sed/cat). Lines return tagged `N:hh|text` edit anchors. Supports ranges or symbols: `a.mjs:120-220`, `a.mjs:300-`, `app.log:-80`, `a.mjs#fn`, `a.mjs#Class.method`. Oversized files return head + outline; follow up with a range or `#symbol`.',
      parameters: obj({
        paths: { type: 'array', minItems: 1, maxItems: 8, items: neStr },
        budget: { type: 'integer', minimum: 1, maximum: 40_960, description: 'Optional max UTF-8 result bytes.' },
      }, ['paths']),
    },
    {
      name: 'workspace_edit', tags: ['write'],
      description: 'Atomically edit a host file (not memory notes; all edits apply or none). Each edit is anchored: {at:"120:a3-134:9f", new} replaces lines, {at:"88:1c+", new} inserts after 88, new:"" deletes; or textual: {old, new} occurring once (whitespace drift tolerated). Returns fresh `N:hh|` tags + code syntax check.',
      parameters: obj({
        path: neStr,
        version: { ...neStr, description: 'Optional version from workspace_read. Rejects a changed file.' },
        edits: {
          type: 'array', minItems: 1,
          items: obj({
            at: { ...str, description: 'Anchor N:hh, N:hh-M:hh, or N:hh+ (omit if using old).' },
            old: { ...str, description: 'Unique text to replace (omit if using at).' },
            new: str,
          }, ['new']),
        },
      }, ['path', 'edits']),
    },
    {
      name: 'workspace_write', tags: ['write'],
      description: 'Create or replace a host file (not memory notes; creates parent dirs). append:true appends; exec:true sets +x. For partial edits use workspace_edit. Returns syntax check for code files.',
      parameters: obj({ path: neStr, text: str, append: bool, exec: bool }, ['path', 'text']),
    },
    {
      name: 'workspace_search', tags: ['read'],
      description: 'ripgrep host codebase (not memory notes; use instead of grep/rg/find). With pattern: grouped `N:hh|line` edit anchors. Without pattern: newest files first. Skips .git, node_modules, hidden/ignored files unless all:true (reports skipped count). Searches >10s background and auto-wake on exit.',
      parameters: obj({
        pattern: neStr, path: neStr, glob: neStr, literal: bool,
        context: { type: 'integer', minimum: 0, maximum: 10 },
        max: { type: 'integer', minimum: 1, maximum: 500, description: 'Max hits or listed files (default 60).' },
        filesOnly: bool, all: bool,
      }),
    },
    {
      name: 'workspace_run', tags: ['act'],
      description: 'Run host commands/scripts (Linux/macOS bash, Windows PowerShell); for reading/searching files use workspace_read/search. Pass script or independent steps (script or command + args; continue on failure) + optional stdin. Runs >wait background (workspace_job); truncated output gives log path. Default hard timeout is 30m (1800s) even without timeout; background jobs exit when the host instance stops on Windows/macOS (only Linux systemd useScope survives reload)—use systemd or Windows Task Scheduler (schtasks) for independent daemons.',
      parameters: obj({
        script: neStr, stdin: str,
        session: { ...neStr, description: 'Persistent shell, python, node or <lang>:<name>. On Windows shell/bash/sh use PowerShell (powershell/pwsh).' },
        steps: { type: 'array', minItems: 1, maxItems: 12, items: obj({ label: neStr, script: neStr, command: neStr, args: { type: 'array', items: str }, stdin: str }) },
        cwd: neStr, env: { type: 'object', additionalProperties: str },
        wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC, description: `Foreground limit ${waitDef}s. A shorter wait returns sooner. Larger values are capped. Use workspace_job to wait for completion.` },
        timeout: { type: 'integer', minimum: 1, description: 'Hard timeout in seconds (default none).' },
      }),
    },
    {
      name: 'workspace_job', tags: ['act'],
      description: 'Follow a host background job or session. wait: block until exit, `until` regex matches new output, or `wait` seconds pass. tail: last `lines` now. input: write `input` to stdin of a running job/session. cancel: kill job or close session. list: all jobs and active sessions.',
      parameters: obj({
        action: { type: 'string', enum: ['wait', 'tail', 'cancel', 'list', 'input'] },
        id: neStr,
        input: { ...str, description: 'Text to write to stdin for action:"input" (newline appended automatically if missing).' },
        wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC, description: `Seconds to wait (default ${DEFAULT_JOB_WAIT_SEC}, max ${MAX_WAIT_SEC}).` },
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

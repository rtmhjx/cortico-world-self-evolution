import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaults, ID, legacyConfigKeys, parseConfig } from './config.mjs';
import { composeWorkspace, renderPromptWithVars } from './compose.mjs';
import operator from '../operator/src/world.mjs';
import { JobManager } from './io/jobs.mjs';
import { posixShell, privateMode, windows } from './io/platform.mjs';
import { readLogView } from './io/proc.mjs';
import { collectEnvSecretValues, redactSecrets } from './io/redact.mjs';
import { SessionManager } from './io/sessions.mjs';
import { describeWorkspaceTools, getWorkspaceSpecs, WORKSPACE_EVENTS } from './specs.mjs';
import { workspaceJob } from './tools/job.mjs';
import { workspaceRun } from './tools/run.mjs';
const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const ENV_PROMPT_TEMPLATE = readFileSync(ENV_PROMPT_PATH, 'utf8');
const TOOL_CAMEL = Object.freeze({
  workspace_read: 'workspaceRead', workspace_write: 'workspaceWrite', workspace_edit: 'workspaceEdit',
  workspace_search: 'workspaceSearch', workspace_run: 'workspaceRun', workspace_job: 'workspaceJob',
});

async function loadDefaultImpl(name) {
  if (name === 'workspace_read') return (await import('./tools/read.mjs')).workspaceRead;
  if (name === 'workspace_write') return (await import('./tools/edit.mjs')).workspaceWrite;
  if (name === 'workspace_edit') return (await import('./tools/edit.mjs')).workspaceEdit;
  if (name === 'workspace_search') return (await import('./tools/search.mjs')).workspaceSearch;
  if (name === 'workspace_run') return workspaceRun;
  if (name === 'workspace_job') return workspaceJob;
  throw new Error(`WORKSPACE_UNKNOWN_TOOL: ${name}`);
}

const fmtDur = ms => (ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`);
const fmtSize = b => (b < 1024 ? `${b}B` : b < 1048576 ? `${(b / 1024).toFixed(1).replace(/\.0$/, '')}KB` : `${(b / 1048576).toFixed(1).replace(/\.0$/, '')}MB`);

// Describe the actual mount, including least-privilege installations. The
// provider name does not tell us which bytes survived transport.
function promptVars(config, shell) {
  const { permissions: grants, withHash, defaultWaitSec, useScope } = config;
  if (!grants.size) return null;
  const syntaxHint = grants.has('write') ? '写入回执的 syntax 表示语法诊断。' : '';
  const capabilities = [
    grants.has('read') && `读取和搜索按 ${withHash ? 'N:hh|' : 'N|'} 标行。`,
    syntaxHint,
    grants.has('execute') && `脚本使用 ${shell}，前台最多等待 ${defaultWaitSec}s，超时转后台。` +
      (process.platform === 'linux' && useScope
        ? '仅 systemd 托管的作业可跨重载。'
        : '后台作业随主实例退出。'),
  ].filter(Boolean).join('');
  return {
    'workspace.root': config.rootDir,
    'workspace.capabilities': capabilities,
    // Existing user-edited prompt documents may still reference these keys.
    'workspace.shell': grants.has('execute') ? shell : '',
    'workspace.syntaxHint': syntaxHint,
  };
}

// 'done' only describes the job lifecycle. Never infer success from output
// strings or recover a missing exit status by assuming zero.
function completionStatus(rec) {
  if (rec.reason === 'lost_after_restart') return { phase: 'unknown', outcome: 'unknown' };
  if (rec.status === 'done' && rec.code === 0 && !rec.reason && !rec.signal) {
    return { phase: 'completed', outcome: 'succeeded' };
  }
  if (rec.status === 'cancelled' || rec.reason || rec.signal || Number.isInteger(rec.code)) {
    return { phase: 'failed', outcome: 'failed' };
  }
  return { phase: 'unknown', outcome: 'unknown' };
}

async function deliverCompletion(host, rec, secretValues) {
  if (typeof host?.pushEvent !== 'function') return;
  const exitLabel = rec.code ?? rec.signal ?? 'null';
  const sessPart = rec.session ? `session=${rec.session} ` : '';
  const extras = [
    Number.isFinite(rec.durationMs) ? fmtDur(rec.durationMs) : null,
    Number.isFinite(rec.logBytes) ? fmtSize(rec.logBytes) : null,
    rec.reason,
  ].filter(Boolean).join(', ');
  const head = `JOB ${rec.id} ${sessPart}${rec.status} exit=${exitLabel}${extras ? ` (${extras})` : ''}`;
  const view = rec.logPath ? await readLogView(rec.logPath, 2048, { headRatio: 0.2 }).catch(() => null) : null;
  const body = view?.text ? view.text.replace(/\r?\n$/, '') : '';
  const text = redactSecrets([head, rec.logPath ? `log: ${rec.logPath}` : '', body].filter(Boolean).join('\n'), secretValues);
  return Promise.resolve(host.pushEvent({
    source: ID, type: 'workspace.job', senderKey: `workspace.job:${rec.id}`, origin: 'external',
    ts: new Date(rec.endedAt ?? Date.now()).toISOString(), text,
    meta: { jobId: rec.id, state: rec.status, ...completionStatus(rec), ...(Number.isInteger(rec.code) && { code: rec.code }), ...(rec.session && { session: rec.session }) },
  }, { trigger: 'flush' })).catch(() => {});
}

const warnedWithoutFlag = new Set();

async function warnMigration(stateDir, keys) {
  await mkdir(stateDir, { recursive: true }).catch(() => {});
  try {
    await writeFile(join(stateDir, 'v3-migration-warned.flag'), '', { flag: 'wx', mode: privateMode });
    if (warnedWithoutFlag.delete(stateDir)) return;
  } catch (err) {
    if (err.code === 'EEXIST' || warnedWithoutFlag.has(stateDir)) return;
    warnedWithoutFlag.add(stateDir);
  }
  const shared = keys.includes('allowWrite') ? '，allowWrite 仍有效' : '';
  console.warn(`[workspace] 检测到 2.x 配置键 ${keys.join(', ')}。3.x 顺手优先，默认开放宿主机工作区与命令执行${shared}。2.x 默认沙箱版已迁至 cortico-world-super-agent。`);
}

/** Create a lightweight World instance: startup-only config/secrets, tool handlers, single-point redaction. */
function createFilesWorld(ctx = {}, deps = {}) {
  const config = parseConfig(ctx);
  const shell = windows ? 'PowerShell' : basename(posixShell);
  const legacyKeys = legacyConfigKeys(ctx);
  const secretValues = config.permissions.size ? collectEnvSecretValues({
    ...(config.envDir && { botDir: config.envDir }),
    ...(config.dataDir && { dataDir: config.dataDir }),
  }) : [];
  const overrides = deps?.toolImpls ?? ctx?.toolImpls ?? {};
  const implCache = new Map();
  const pending = new Set();
  let hostRef = null;
  let jobManager = null;
  let sessionManager = null;
  let shutdown = new AbortController();

  const ensureJobs = () => {
    if (!jobManager || jobManager.closed) {
      jobManager = new JobManager({ stateDir: config.stateDir, onEvent: rec => deliverCompletion(hostRef, rec, secretValues) });
    }
    return jobManager;
  };
  const ensureSessions = () => {
    if (!sessionManager || sessionManager.closed) {
      sessionManager = new SessionManager({ stateDir: config.stateDir, onEvent: rec => deliverCompletion(hostRef, rec, secretValues) });
    }
    return sessionManager;
  };
  async function resolveImpl(name) {
    if (implCache.has(name)) return implCache.get(name);
    const impl = overrides[name] ?? overrides[TOOL_CAMEL[name]] ?? await loadDefaultImpl(name);
    if (typeof impl !== 'function') throw new Error(`WORKSPACE_TOOL_UNAVAILABLE: ${name}`);
    implCache.set(name, impl);
    return impl;
  }

  const specs = getWorkspaceSpecs(config);
  const handlers = new Map(specs.map(spec => [spec.name, async (args = {}, context = {}) => {
    if (shutdown.signal.aborted) throw new Error('WORKSPACE_CLOSED');
    const signal = context?.signal ? AbortSignal.any([shutdown.signal, context.signal]) : shutdown.signal;
    signal.throwIfAborted();
    const impl = await resolveImpl(spec.name);
    const toolCtx = {
      rootDir: config.rootDir, stateDir: config.stateDir, withHash: config.withHash, strictCritical: config.strictCritical, invalidUrlGuard: config.invalidUrlGuard,
      deploymentDir: ctx.deploymentDir ?? ctx.botDir, criticalPaths: ctx.criticalPaths,
      maxLogBytes: config.maxLogBytes, defaultWaitSec: config.defaultWaitSec, defaultTimeoutSec: config.defaultTimeoutSec,
      loginShell: config.loginShell, useScope: config.useScope,
      ...(config.permissions.has('execute') && { jobManager: ensureJobs(), sessionManager: ensureSessions() }), signal,
      ...(context?.integrity !== undefined && { integrity: context.integrity }),
    };
    const op = impl(args, toolCtx);
    pending.add(op);
    try {
      const out = await op;
      if (out && typeof out === 'object' && typeof out.text === 'string') {
        return { ...out, text: redactSecrets(out.text, secretValues) };
      }
      return redactSecrets(typeof out === 'string' ? out : String(out ?? ''), secretValues);
    } catch (err) {
      const rawMsg = err?.message ?? String(err);
      const safeMsg = redactSecrets(rawMsg, secretValues);
      if (safeMsg === rawMsg) throw err;
      throw new Error(safeMsg);
    } finally {
      pending.delete(op);
    }
  }]));

  return {
    id: ID,
    config,
    envPromptVars() { return promptVars(config, shell); },
    renderEnvPrompt() {
      const vars = this.envPromptVars();
      return vars ? renderPromptWithVars(ENV_PROMPT_TEMPLATE, vars) : '';
    },
    tools() { return specs.map(spec => ({ ...spec, handler: handlers.get(spec.name) })); },
    handlers,
    webUi(language = 'zh') {
      const zh = language === 'zh' || language === 'zh-Hant';
      return {
        label: zh ? '自我进化 · 工具' : 'Self Evolution · Tools',
        lamps: [{ label: zh ? '工作区' : 'Workspace', state: shutdown.signal.aborted ? 'offline' : 'online', hint: `${specs.length} tools` }],
        promptDocs: [{
          key: 'worlds.workspace.envPrompt', role: 'envPrompt', path: ENV_PROMPT_PATH,
          title: zh ? '自我进化 · 工具 · 环境提示词' : 'Self Evolution · Tools · Environment Prompt',
          description: zh ? '当前工作区的默认目录和可用能力。' : 'Default directory and enabled workspace capabilities.',
          vars: [
            { name: 'workspace.root', description: zh ? '默认工作区根目录。' : 'Default workspace root directory.' },
            { name: 'workspace.shell', description: zh ? '脚本解释器。' : 'Script interpreter.' },
            { name: 'workspace.syntaxHint', description: zh ? '写入诊断提示。' : 'Write diagnostics.' },
            { name: 'workspace.capabilities', description: zh ? '当前配置提供的能力。' : 'Enabled capabilities.' },
          ],
        }],
      };
    },
    async start(host) {
      if (config.permissions.size && config.dataDir && config.rootDir === join(config.dataDir, 'workspace')) {
        await mkdir(config.rootDir, { recursive: true });
      }
      hostRef = host ?? null;
      if (shutdown.signal.aborted) shutdown = new AbortController();
      if (config.permissions.has('execute')) { ensureJobs(); ensureSessions(); }
      if (config.permissions.size && legacyKeys.length) {
        const notice = warnMigration(config.stateDir, legacyKeys).catch(() => {});
        pending.add(notice);
        notice.finally(() => pending.delete(notice));
      }
    },
    async stop(opts) {
      shutdown.abort();
      hostRef = null;
      const jm = jobManager;
      const sm = sessionManager;
      jobManager = null;
      sessionManager = null;
      await Promise.allSettled([
        jm?.dispose(opts?.cancelAll ? { cancelAll: true } : undefined),
        sm?.dispose(),
        ...pending,
      ]);
    },
  };
}

const files = {
  id: ID, label: '自我进化 · 工具', defaults,
  preflight(ctx) { parseConfig(ctx); },
  create: createFilesWorld,
  describe: { tools: describeWorkspaceTools(), events: WORKSPACE_EVENTS },
};

// Both distributions compose the unwrapped definition exactly once.
const combinedPrompt = fileURLToPath(new URL('../PROFILE_PROMPT.md', import.meta.url));
const workspace = composeWorkspace(files, operator, combinedPrompt, { enabledByDefault: false });
export const createWorld = workspace.create;
export default workspace;
export const createCombinedProfile = () => composeWorkspace(files, operator, combinedPrompt);

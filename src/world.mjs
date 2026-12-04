import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkspaceShell } from './runtime/shell.mjs';
import { getWorkspaceSpecs } from './tool-specs.mjs';

const ID = 'workspace';
const skillPath = fileURLToPath(new URL('../skills/workspace/SKILL.md', import.meta.url));
const envPromptPath = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const PERMS = ['read', 'write', 'execute'];
const LEGACY_PERMS = ['network'];

function defaults() {
  return {
    enabled: false, mode: 'danger-full-access', root: '', jobsDir: '', maxWaitMs: 600000,
    permissions: ['read', 'write', 'execute'], protectedPaths: [], unconfinedExecute: false,
    loginShell: true, envDenylist: [],
  };
}

function settings(ctx) {
  const cfg = { ...defaults(), ...ctx?.cfg };
  if (!['danger-full-access', 'workspace-write'].includes(cfg.mode)) throw new Error('Unsupported workspace mode');
  if (!Number.isSafeInteger(cfg.maxWaitMs) || cfg.maxWaitMs < 0 || cfg.maxWaitMs > 3600000) {
    throw new Error('maxWaitMs must be an integer from 0 to 3600000');
  }
  for (const key of ['root', 'jobsDir']) {
    if (typeof cfg[key] !== 'string' || (cfg[key] && !isAbsolute(cfg[key]))) {
      throw new Error(`${key} must be empty or an absolute path on the World host`);
    }
  }
  if (!Array.isArray(cfg.permissions) || cfg.permissions.some(p => !PERMS.includes(p) && !LEGACY_PERMS.includes(p))) {
    throw new Error('permissions must be a subset of read, write, execute');
  }
  if (typeof cfg.unconfinedExecute !== 'boolean') throw new Error('unconfinedExecute must be a boolean');
  const permissions = new Set(cfg.permissions.filter(p => PERMS.includes(p)));
  const unrestricted = cfg.mode === 'danger-full-access';
  if (!unrestricted && permissions.has('execute') && cfg.unconfinedExecute !== true) {
    throw new Error(
      'workspace-write mode does not sandbox workspace_run: commands run with the full rights of the OS account. ' +
      'Remove "execute" from permissions, or set unconfinedExecute: true to accept this.',
    );
  }
  if (!Array.isArray(cfg.protectedPaths) || cfg.protectedPaths.some(p => typeof p !== 'string' || !isAbsolute(p))) {
    throw new Error('protectedPaths must be absolute paths');
  }
  if (typeof cfg.loginShell !== 'boolean') throw new Error('loginShell must be a boolean');
  if (cfg.isolateScope !== undefined && typeof cfg.isolateScope !== 'boolean') throw new Error('isolateScope must be a boolean');
  if (!Array.isArray(cfg.envDenylist) || cfg.envDenylist.some(k => typeof k !== 'string' || !k)) {
    throw new Error('envDenylist must be an array of non-empty variable names');
  }
  const deprecated = [
    cfg.search === true && 'search',
    cfg.download?.enabled === true && 'download',
    cfg.permissions.includes('network') && 'permissions.network',
  ].filter(Boolean);
  return {
    ...cfg, unrestricted, permissions, deprecated,
    root: cfg.root || ctx.botDir, jobsDir: cfg.jobsDir || join(ctx.dataDir, 'workspace-jobs'),
  };
}

function declaredTools(cfg) {
  return getWorkspaceSpecs({
    unrestricted: cfg.unrestricted, shell: basename(resolveWorkspaceShell()), maxWaitMs: cfg.maxWaitMs,
    permissions: cfg.permissions, skillPath: cfg.unrestricted && cfg.permissions.has('read') ? skillPath : undefined,
  });
}

async function deliverCompletion(host, job, { retry = false } = {}) {
  const senderKey = `workspace.job:${job.id}`;
  if (retry) {
    const records = await host.store.range({ source: ID, senderKey, limit: 1 });
    if (records.some(record => record.type === 'workspace.job')) return;
  }
  const codeSuffix = Number.isInteger(job.code) ? ` (code ${job.code})` : '';
  const previewSuffix = job.preview ? `: ${job.preview}` : '';
  const event = await host.pushEvent({
    source: ID, type: 'workspace.job', senderKey, origin: 'external',
    ts: new Date(job.endedAt ?? Date.now()).toISOString(),
    text: `Workspace job ${job.id} ${job.state}${codeSuffix}${previewSuffix}. Read its result with workspace_job.`,
    meta: { jobId: job.id, state: job.state, ...(Number.isInteger(job.code) ? { code: job.code } : {}) },
  }, { trigger: 'flush' });
  if (!Number.isSafeInteger(event?.cursor)) throw new Error('Workspace job event has no host receipt');
}

function create(ctx) {
  const cfg = settings(ctx);
  const specs = declaredTools(cfg);
  let owner;
  let active;
  let lifecycle = Promise.resolve();

  function enqueue(work) {
    const result = lifecycle.then(work);
    lifecycle = result.catch(() => {});
    return result;
  }
  async function disposeActive() {
    const previous = active;
    active = undefined;
    if (previous) await previous.runtime.dispose();
  }

  const shellName = basename(resolveWorkspaceShell());

  return {
    id: ID,
    envPromptVars() {
      return {
        'workspace.mode': cfg.mode,
        'workspace.root': cfg.root,
        'workspace.shell': shellName,
        'workspace.skillPath': skillPath,
      };
    },
    webUi(language = 'zh') {
      const zh = language === 'zh' || language === 'zh-Hant';
      return {
        label: zh ? '自我进化' : 'Self Evolution',
        badges: [
          { label: zh ? '模式' : 'Mode', value: cfg.mode, tone: cfg.unrestricted ? 'on' : 'plain' },
          { label: zh ? '工具' : 'Tools', value: String(specs.length), tone: 'plain' },
        ],
        promptDocs: [{
          key: 'worlds.workspace.envPrompt',
          title: zh ? '自我进化环境提示词' : 'Self Evolution Environment Prompt',
          description: zh
            ? '注入系统提示词，向模型说明「自我进化」底座的 5 个工作区工具与内置 SKILL.md 路径。'
            : 'Injected into the system prompt to describe the 5 workspace tools and built-in SKILL.md path.',
          path: envPromptPath,
          role: 'envPrompt',
        }],
      };
    },
    tools() {
      const snapshot = active;
      return specs.map(spec => ({
        ...spec,
        async handler(args, context) {
          const current = snapshot ?? active;
          if (!current || current.owner !== owner) throw new Error('WORKSPACE_UNAVAILABLE');
          return current.handlers.get(spec.name)(args, context);
        },
      }));
    },
    start(host) {
      if (owner && owner.host === host) return owner.ready;
      const lease = { host };
      owner = lease;
      lease.ready = enqueue(async () => {
        try {
          await disposeActive();
          if (owner !== lease) return;
          if (cfg.deprecated.length) host?.log?.warn('workspace.config', { deprecated: cfg.deprecated });
          const { openWorkspace } = await import('./runtime/index.mjs');
          if (owner !== lease) return;
          const runtime = await openWorkspace({
            root: cfg.root, jobsDir: cfg.jobsDir, maxWaitMs: cfg.maxWaitMs, unrestricted: cfg.unrestricted,
            permissions: cfg.permissions, protectedPaths: cfg.protectedPaths, loginShell: cfg.loginShell,
            isolateScope: cfg.isolateScope, envDenylist: cfg.envDenylist, isCurrent: () => owner === lease,
            onJobComplete: (job, attempt) => owner === lease ? deliverCompletion(host, job, attempt) : false,
            onJobError: error => host?.log?.warn('workspace.job', { error: String(error) }),
          });
          if (owner !== lease) { await runtime.dispose(); return; }
          const missing = specs.find(spec => !runtime.handlers.has(spec.name));
          if (missing) {
            await runtime.dispose();
            throw new Error(`Workspace runtime did not provide ${missing.name}`);
          }
          active = { runtime, handlers: runtime.handlers, owner: lease };
        } catch (error) {
          if (owner === lease) owner = undefined;
          throw error;
        }
      });
      return lease.ready;
    },
    stop() {
      owner = undefined;
      return enqueue(disposeActive);
    },
  };
}

export default {
  id: ID, label: 'Self Evolution', defaults, create,
  preflight(ctx) { settings(ctx); },
  describe: {
    tools: getWorkspaceSpecs().map(({ name, description, parameters, tags }) =>
      ({ name, description, parameters, tags })),
    events: [{
      type: 'workspace.job', trigger: 'flush',
      description: { zh: '后台命令已结束，按作业 ID 读取结果。', en: 'A background command ended. Read its result by job ID.' },
    }],
  },
};

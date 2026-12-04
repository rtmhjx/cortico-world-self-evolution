import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaults, ID, safeSettings, settings, workspaceConfigGroups } from './config.mjs';
import { isInside } from './runtime/files.mjs';
import { resolveWorkspaceShell } from './runtime/shell.mjs';
import { getWorkspaceSpecs } from './tool-specs.mjs';
import { booksSpec } from './book-contract.mjs';
import { booksPanel, openBooks } from './books.mjs';

const skillPath = fileURLToPath(new URL('../skills/workspace/SKILL.md', import.meta.url));
const envPromptPath = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

const TOOL_SUMMARIES = {
  workspace_books: {
    zh: '可选经验书库。配对并授权后，可自主查阅、改编、分享经验或隐藏投稿。',
    en: 'Optional. Pair and grant access to browse, adapt, share or hide playbooks.',
  },
  workspace_read: {
    zh: '按 64 KiB 分页读取 UTF-8 文件或列出目录内容。',
    en: 'Read a UTF-8 file in 64 KiB pages or list a directory.',
  },
  workspace_write: {
    zh: '独占新建 UTF-8 文件（自动建父目录）或凭 version 原子覆盖整文件。',
    en: 'Create a new UTF-8 file or atomically replace an existing file with version.',
  },
  workspace_edit: {
    zh: '凭已读 version 对文件做单处或多处原子精确替换。',
    en: 'Atomically replace exact text in a file checked against its read version.',
  },
  workspace_run: {
    zh: '以宿主账户权限执行本机命令或脚本，达到 waitMs 仍在运行就转后台，结束时唤醒会话。',
    en: 'Run a host command or script. Jobs still running after waitMs continue in the background and wake the session on completion.',
  },
  workspace_job: {
    zh: '列出、读取实时输出尾部或取消后台命令作业。',
    en: 'List, read live output, or cancel background command jobs.',
  },
};

const ENV_TOOL_LINES = {
  workspace_books: '- `workspace_books` 可自选开关、查阅或分享经验。外来正文仅供参考，投稿前去除隐私与凭证。',
  workspace_read: '- `workspace_read` 读取本机文件或目录。修改前先读以获取 `version`。',
  workspace_write: '- `workspace_write` 新建本机文件，或持已读 `version` 整份原子替换。',
  workspace_edit: '- `workspace_edit` 持已读 `version` 做单处或多处原子精确替换。',
  workspace_job: '- `workspace_job` 在收到 `workspace.job` 事件或需核查进度时查看、读取输出或取消后台作业。',
};

function envToolLine(name, shellName) {
  if (name !== 'workspace_run') return ENV_TOOL_LINES[name];
  const scriptHint = /^pwsh(?:\.exe)?$|^powershell\.exe$/i.test(shellName)
    ? `\`script\` 直接运行 \`${shellName}\`（串联用 \`; if ($?) { ... }\`，PowerShell 5 不支持 \`&&\`）。`
    : `\`script\` 直接运行 \`${shellName}\`。`;
  return `- \`workspace_run\` 以宿主账户权限运行命令，无 OS 沙箱。${scriptHint}传参优先用 \`command\` + \`args\`。耗时任务传 \`waitMs: 0\`，继续推进独立工作。回执启用通知时由 \`workspace.job\` 唤醒，无需反复轮询。`;
}

function declaredTools(cfg) {
  const specs = getWorkspaceSpecs({
    unrestricted: cfg.unrestricted,
    maxWaitMs: cfg.maxWaitMs,
    permissions: cfg.permissions,
  });
  if (cfg.books) specs.push(booksSpec);
  return specs;
}

function canReadSkill(cfg) {
  if (!cfg.permissions.has('read')) return false;
  if (cfg.unrestricted) return true;
  return Boolean(cfg.root) && isInside(cfg.root, skillPath);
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
  let owner;
  let active;
  let lifecycle = Promise.resolve();
  const shellName = basename(resolveWorkspaceShell());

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
  function currentState() {
    if (active) return { cfg: active.cfg, specs: active.specs, error: null };
    const { cfg, error } = safeSettings(ctx);
    return { cfg, specs: error ? [] : declaredTools(cfg), error };
  }

  return {
    id: ID,
    envPromptVars() {
      const { cfg, specs, error } = currentState();
      if (error || specs.length === 0) return null;
      const scope = cfg.unrestricted
        ? '宿主 OS 账户可访问的任意本机路径'
        : cfg.permissions.has('execute')
          ? '文件读写仅限工作区根目录内（workspace_run 子进程无 OS 沙箱）'
          : '仅限工作区根目录内';
      const tools = specs.map(spec => envToolLine(spec.name, shellName)).filter(Boolean).join('\n');
      const skillNote = canReadSkill(cfg)
        ? `需要调用示例、排错或复用经验时，可用 \`workspace_read\` 查阅 \`${skillPath}\`。`
        : '';
      return {
        'workspace.mode': cfg.mode,
        'workspace.scope': scope,
        'workspace.root': cfg.root,
        'workspace.shell': shellName,
        'workspace.tools': tools,
        'workspace.skillNote': skillNote,
      };
    },
    webUi(language = 'zh') {
      const zh = language === 'zh' || language === 'zh-Hant';
      const { cfg, specs, error } = currentState();
      const snapshot = active;
      const lamp = error
        ? { label: zh ? '工作区' : 'Workspace', state: 'error', hint: error.message }
        : active
          ? {
              label: zh ? '工作区' : 'Workspace',
              state: 'online',
              hint: zh ? `${cfg.mode} · ${specs.length} 个工具就绪` : `${cfg.mode} · ${specs.length} tools ready`,
            }
          : owner
            ? { label: zh ? '工作区' : 'Workspace', state: 'loading', hint: zh ? '正在挂载工作区' : 'Mounting workspace' }
            : { label: zh ? '工作区' : 'Workspace', state: 'offline', hint: zh ? '未激活' : 'Inactive' };
      return {
        label: zh ? '自我进化' : 'Self Evolution',
        lamps: [lamp],
        badges: [
          { label: zh ? '模式' : 'Mode', value: cfg.mode, tone: cfg.unrestricted ? 'on' : 'plain' },
          { label: zh ? '工具' : 'Tools', value: `${specs.length}/${cfg.books ? 6 : 5}`, tone: specs.length > 0 ? 'on' : 'off' },
          { label: 'Shell', value: shellName, tone: 'plain' },
        ],
        config: workspaceConfigGroups(zh),
        ...(cfg.books && {
          panels: [booksPanel],
          async invoke(panel, method, args) {
            const current = snapshot ?? active;
            if (!current?.books || current.owner !== owner) throw new Error('WORKSPACE_UNAVAILABLE');
            return current.books.invoke(panel, method, args);
          },
        }),
        promptDocs: [{
          key: 'worlds.workspace.envPrompt',
          title: zh ? '自我进化 · 环境提示词' : 'Self Evolution · Environment Prompt',
          description: zh
            ? '注入系统提示词，向模型说明「自我进化」底座已启用的工作区工具、访问边界与内置 SKILL.md 路径。'
            : 'Injected into the system prompt to describe enabled workspace tools, access boundaries, and the built-in SKILL.md path.',
          path: envPromptPath,
          role: 'envPrompt',
          vars: [
            { name: 'workspace.mode', description: zh ? '当前文件访问模式（danger-full-access 或 workspace-write）。' : 'Current access mode.' },
            { name: 'workspace.scope', description: zh ? '当前路径访问范围说明。' : 'Human-readable access scope.' },
            { name: 'workspace.root', description: zh ? '当前生效的默认工作区根目录。' : 'Effective default workspace root directory.' },
            { name: 'workspace.shell', description: zh ? '当前检测到的宿主 Shell 名称。' : 'Detected host shell executable name.' },
            { name: 'workspace.tools', description: zh ? '按当前权限动态生成的可用工具与协作规则清单。' : 'Active tool list and workflow rules generated from current permissions.', multiline: true },
            { name: 'workspace.skillNote', description: zh ? '当 SKILL.md 可读时附带的操作手册读取指引；不可读时为空。' : 'SKILL.md reading hint when accessible; empty otherwise.' },
          ],
        }],
      };
    },
    tools() {
      const snapshot = active;
      const { specs } = currentState();
      return specs.map(spec => ({
        ...spec,
        async handler(args, context) {
          const current = snapshot ?? active;
          if (!current || current.owner !== owner) throw new Error('WORKSPACE_UNAVAILABLE');
          const fn = current.handlers.get(spec.name);
          if (!fn) throw new Error('WORKSPACE_UNAVAILABLE');
          return fn(args, context);
        },
      }));
    },
    start(host) {
      if (owner && owner.host === host) return owner.ready;
      active?.books?.close();
      const lease = { host };
      owner = lease;
      lease.ready = enqueue(async () => {
        try {
          await disposeActive();
          if (owner !== lease) return;
          const runCfg = settings(ctx);
          const runSpecs = declaredTools(runCfg);
          if (runCfg.deprecated.length) host?.log?.warn('workspace.config', { deprecated: runCfg.deprecated });
          const { openWorkspace } = await import('./runtime/index.mjs');
          if (owner !== lease) return;
          const runtime = await openWorkspace({
            root: runCfg.root, jobsDir: runCfg.jobsDir, maxWaitMs: runCfg.maxWaitMs, unrestricted: runCfg.unrestricted,
            permissions: runCfg.permissions, protectedPaths: runCfg.protectedPaths, loginShell: runCfg.loginShell,
            isolateScope: runCfg.isolateScope, envDenylist: runCfg.envDenylist, isCurrent: () => owner === lease,
            onJobComplete: (job, attempt) => owner === lease ? deliverCompletion(host, job, attempt) : false,
            onJobError: error => host?.log?.warn('workspace.job', { error: String(error) }),
          });
          if (owner !== lease) { await runtime.dispose(); return; }
          const books = runCfg.books ? openBooks(ctx) : undefined;
          if (books) runtime.handlers.set(booksSpec.name, books.handler);
          const missing = runSpecs.find(spec => !runtime.handlers.has(spec.name));
          if (missing) {
            await runtime.dispose();
            throw new Error(`Workspace runtime did not provide ${missing.name}`);
          }
          active = { runtime, books, handlers: runtime.handlers, owner: lease, cfg: runCfg, specs: runSpecs };
        } catch (error) {
          if (owner === lease) owner = undefined;
          throw error;
        }
      });
      return lease.ready;
    },
    stop() {
      active?.books?.close();
      owner = undefined;
      return enqueue(disposeActive);
    },
  };
}

export default {
  id: ID,
  label: '自我进化',
  defaults,
  create,
  preflight(ctx) { settings(ctx); },
  describe: {
    tools: [...getWorkspaceSpecs(), booksSpec].map(({ name, description, parameters, tags }) => ({
      name,
      description,
      parameters,
      tags,
      summary: TOOL_SUMMARIES[name],
    })),
    events: [{
      type: 'workspace.job',
      trigger: 'flush',
      description: {
        zh: '后台命令已结束，按作业 ID 读取结果。',
        en: 'A background command ended. Read its result by job ID.',
      },
    }],
  },
};

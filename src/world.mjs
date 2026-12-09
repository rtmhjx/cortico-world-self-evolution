import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaults, ID, permits, settings, skillsEnabled, subagentEnabled } from './config.mjs';
import { isInside } from './runtime/paths.mjs';
import { collectEnvSecretValues, redactSecrets } from './runtime/redact.mjs';
import { resolveWorkspaceShell } from './runtime/shell.mjs';
import { createSkillsIndexMemoizer, ensureSkillsWorkspace, formatSkillsPrompt, resolveSkillApprovalFile, resolveSkillUsageFile } from './runtime/skills.mjs';
import { getWorkspaceSpecs } from './tool-specs.mjs';
import { workspaceWebUi } from './web-ui.mjs';

const skillPath = fileURLToPath(new URL('../skills/workspace/SKILL.md', import.meta.url));

const TOOL_PERMISSION = {
  workspace_read: 'read',
  workspace_write: 'write',
  workspace_edit: 'write',
  workspace_run: 'execute',
  workspace_job: 'execute',
  workspace_subagent: 'execute',
};

const TOOL_SUMMARIES = {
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
    zh: '以宿主账户权限执行本机命令或脚本，超时或 waitMs=0 自动转后台作业并完工唤醒。',
    en: 'Run a host command or script; backgrounds on waitMs/timeout and wakes on completion.',
  },
  workspace_job: {
    zh: '列出、读取实时输出尾部、取消后台作业，或查看/取消/丢弃沙箱支线。',
    en: 'List, read live output, cancel background jobs, or check/cancel/discard sandbox lanes.',
  },
  workspace_subagent: {
    zh: '显式开启后，异步派发编码任务或沙箱支线（sandbox:true），验收交接并安全清理。',
    en: 'When enabled, delegate coding tasks or sandbox lanes (sandbox:true), review handoffs and clean up.',
  },
};

const ENV_TOOL_LINES = {
  workspace_read: '- `workspace_read`：读本机文件或目录；改已有文件前先读以拿 `version`。',
  workspace_write: '- `workspace_write`：新建文件，或持已读 `version` 整份原子替换（勿用 Shell 重定向写代码）。',
  workspace_edit: '- `workspace_edit`：持已读 `version` 做单处或多处原子精确替换（勿用 `sed`）。',
  workspace_job: '- `workspace_job`：收到 `workspace.job` 或查进度时列出、读输出、取消后台作业，或对 `laneId` 执行 `status`/`cancel`/`discard`。',
  workspace_subagent: '- `workspace_subagent`：先 `detect`，再 `spawn` 派编码任务或加 `sandbox: true` 跑隔离沙箱支线（仅返回 `bundleHash` 与人工 `cortico-wse lane apply` 指引，绝不自动合入宿主），拿 ID 即结束本轮等 `workspace.subagent` 唤醒；醒后 `read` 验收，不再需要时 `cleanup`，勿轮询。',
};

function envToolLine(name, shellName) {
  if (name !== 'workspace_run') return ENV_TOOL_LINES[name];
  const scriptHint = /^pwsh(?:\.exe)?$|^powershell\.exe$/i.test(shellName)
    ? `\`script\` 直接运行 \`${shellName}\`（串联用 \`; if ($?) { ... }\`，PowerShell 5 不支持 \`&&\`）；`
    : `\`script\` 直接运行 \`${shellName}\`；`;
  return `- \`workspace_run\`：以宿主账户权限跑本机命令或外部 CLI（${scriptHint}无管道或含引号中文参数优先用 \`command\` + \`args\`）；耗时任务传 \`waitMs: 0\` 后结束本轮等 \`workspace.job\` 唤醒，勿轮询。`;
}

async function deliverCompletion(host, job, { retry = false } = {}, toolEnabled, secretValues = []) {
  const type = job.subagent ? 'workspace.subagent' : 'workspace.job';
  const senderKey = `${type}:${job.id}`;
  if (retry) {
    const records = await host.store.range({ source: ID, senderKey, limit: 1 });
    if (records.some(record => record.type === type)) return;
  }
  const codeSuffix = Number.isInteger(job.code) ? ` (code ${job.code})` : '';
  const previewSuffix = job.preview ? `: ${job.preview}` : '';
  const hint = toolEnabled() ? (job.subagent ? ' Read its handoff with workspace_subagent.' : ' Read its result with workspace_job.') : '';
  const event = await host.pushEvent({
    source: ID, type, senderKey, origin: 'external',
    ts: new Date(job.endedAt ?? Date.now()).toISOString(),
    text: redactSecrets((job.subagent ? `Coding agent ${job.subagent.agent} (${job.id}) ${job.state}${codeSuffix}.` :
      `Workspace job ${job.id} ${job.state}${codeSuffix}${previewSuffix}.`) + hint, secretValues),
    meta: { jobId: job.id, state: job.state, ...(job.subagent && { subagentId: job.id, agent: job.subagent.agent }),
      ...(job.subagent?.sandbox && {
        laneId: job.subagent.laneId ?? job.id,
        tier: job.subagent.tier,
        isolation: job.subagent.isolation,
        ...(job.subagent.bundleHash && { bundleHash: job.subagent.bundleHash }),
      }),
      ...(Number.isInteger(job.code) ? { code: job.code } : {}) },
  }, { trigger: 'flush' });
  if (!Number.isSafeInteger(event?.cursor)) throw new Error('Workspace job event has no host receipt');
}

async function deliverStall(host, job, toolEnabled, secretValues = []) {
  if (typeof host?.pushEvent !== 'function') return;
  const type = job.subagent ? 'workspace.subagent' : 'workspace.job';
  const senderKey = `${type}:${job.id}:stalled:${job.stalledCount}`;
  const idleSec = job.idleMs >= 10_000 ? Math.round(job.idleMs / 1000) : Number((job.idleMs / 1000).toFixed(1));
  const previewSuffix = job.preview ? ` (${job.preview})` : '';
  const hint = toolEnabled()
    ? (job.subagent ? ' Check workspace_subagent if needed.' : ' Check workspace_job if needed.')
    : '';
  await host.pushEvent({
    source: ID,
    type,
    senderKey,
    origin: 'external',
    ts: new Date().toISOString(),
    text: redactSecrets((job.subagent
      ? `Coding agent ${job.subagent.agent} (${job.id}) is still running with no new output for ${idleSec}s.`
      : `Workspace job ${job.id} is still running with no new output for ${idleSec}s${previewSuffix}.`) + hint, secretValues),
    meta: {
      jobId: job.id,
      state: 'running',
      stalled: true,
      idleMs: job.idleMs,
      ...(job.subagent && { subagentId: job.id, agent: job.subagent.agent }),
    },
  }, { trigger: 'flush' });
}

function create(ctx) {
  let owner;
  let active;
  let lifecycle = Promise.resolve();
  const shellName = basename(resolveWorkspaceShell());
  const memoizeSkillsIndex = createSkillsIndexMemoizer();

  // Re-read the live config and policy on every call: tightening mode,
  // unconfinedExecute, or profile boundaries after start must take effect
  // immediately, and an unparseable/invalid config fails closed.
  const executeGate = () => {
    try {
      const current = settings(ctx);
      return current.policy.check('execute', '', current).allowed;
    } catch { return false; }
  };
  const subagentGate = () => subagentEnabled(ctx?.cfg) && executeGate();
  const skillsGate = () => skillsEnabled(ctx?.cfg);
  const specsFor = cfg => getWorkspaceSpecs({
    ...cfg,
    skillPath: cfg.unrestricted || (cfg.root && isInside(cfg.root, skillPath)) ? skillPath : undefined,
  });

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
    if (active) {
      const permissions = new Set([...active.cfg.permissions].filter(p => permits(ctx?.cfg, p)));
      if (!executeGate()) permissions.delete('execute');
      const cfg = {
        ...active.cfg,
        permissions,
        allowSubagent: active.cfg.allowSubagent && subagentGate(),
        allowSkills: active.cfg.allowSkills && skillsGate(),
      };
      return { cfg, specs: specsFor(cfg) };
    }
    try {
      const cfg = settings(ctx);
      const permissions = new Set([...cfg.permissions]);
      if (!cfg.policy.check('execute', '', cfg).allowed) permissions.delete('execute');
      const effectiveCfg = {
        ...cfg,
        permissions,
        allowSubagent: cfg.allowSubagent && permissions.has('execute'),
      };
      return { cfg: effectiveCfg, specs: specsFor(effectiveCfg) };
    } catch (error) {
      const unrestricted = ctx?.cfg?.mode === 'danger-full-access';
      return { cfg: { mode: unrestricted ? 'danger-full-access' : 'workspace-write', unrestricted }, specs: [], error };
    }
  }

  return {
    id: ID,
    envPromptVars() {
      const { cfg, specs, error } = currentState();
      if (error || specs.length === 0) return null;
      const scope = cfg.unrestricted
        ? '宿主 OS 账户可访问的任意本机路径'
        : cfg.permissions.has('execute')
          ? '文件读写仅限工作区根目录内（注意：workspace_run 子进程无 OS 沙箱）'
          : '仅限工作区根目录内';
      const tools = specs.map(spec => envToolLine(spec.name, shellName)).filter(Boolean).join('\n');
      const skillNote = cfg.permissions.has('read') && (cfg.unrestricted || (cfg.root && isInside(cfg.root, skillPath)))
        ? `首次读写本机文件或执行复杂/跨平台命令前，先用 \`workspace_read\` 读取内置实战手册 \`${skillPath}\`。`
        : '';
      let skillsPrompt = '';
      if (skillsEnabled(cfg) && cfg.skillsDir) {
        const idx = active?.runtime?.skillsIndex
          ?? memoizeSkillsIndex({
            skillsDir: cfg.skillsDir,
            maxItems: cfg.skillsIndexMax,
            usageFile: resolveSkillUsageFile(cfg.skillsDir, cfg.jobsDir),
            approvalFile: resolveSkillApprovalFile(cfg.skillsDir, cfg.jobsDir),
            requireSkillApproval: cfg.requireSkillApproval,
          });
        skillsPrompt = formatSkillsPrompt({
          skillsDir: cfg.skillsDir,
          indexResult: idx.render({ executeAllowed: cfg.permissions.has('execute') }),
          requireSkillApproval: cfg.requireSkillApproval,
        });
      }
      return {
        'workspace.mode': cfg.mode,
        'workspace.scope': scope,
        'workspace.root': cfg.root,
        'workspace.shell': shellName,
        'workspace.subagent': specs.some(s => s.name === 'workspace_subagent') ? '已开启' : '已关闭',
        'workspace.tools': tools,
        'workspace.skillNote': skillNote,
        'workspace.skills': skillsPrompt,
      };
    },
    webUi(language = 'zh') {
      const snapshot = currentState();
      const lampState = snapshot.error ? 'error' : active ? 'online' : owner ? 'loading' : 'offline';
      return workspaceWebUi(language, snapshot, lampState, shellName);
    },
    tools() {
      const snapshot = active;
      const { specs } = currentState();
      return specs.map(spec => ({
        ...spec,
        async handler(args, context) {
          const perm = TOOL_PERMISSION[spec.name];
          const current = snapshot ?? active;
          if (!current || current.owner !== owner) {
            if (spec.name === 'workspace_subagent' && !subagentGate()) throw new Error('WORKSPACE_SUBAGENT_DISABLED');
            throw new Error('WORKSPACE_UNAVAILABLE');
          }
          if (spec.name === 'workspace_subagent' && !(current.cfg.allowSubagent && subagentGate())) {
            throw new Error('WORKSPACE_SUBAGENT_DISABLED');
          }
          if (!perm || !current.cfg.permissions.has(perm) || !permits(ctx?.cfg, perm)) {
            throw new Error('WORKSPACE_PERMISSION_DENIED');
          }
          const fn = current.runtime.handlers.get(spec.name);
          if (!fn) throw new Error('WORKSPACE_UNAVAILABLE');
          return fn(args, context);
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
          const runCfg = settings(ctx);
          if (runCfg.deprecated.length) host?.log?.warn('workspace.config', { deprecated: runCfg.deprecated });
          if (runCfg.unrestricted) {
            host?.log?.warn('workspace.security', {
              mode: 'danger-full-access',
              profile: runCfg.profile,
              warning: 'danger-full-access disables workspace root containment and allows host-wide file access; verify this is intentional.',
            });
          }
          if (skillsEnabled(runCfg) && runCfg.skillsDir) {
            try {
              const gitError = ensureSkillsWorkspace(runCfg.skillsDir, { allowExecute: runCfg.permissions.has('execute') });
              if (gitError) host?.log?.warn('workspace.skills', { gitInitError: gitError });
            } catch (err) {
              host?.log?.warn('workspace.skills', { error: String(err) });
            }
          }
          const secretValues = collectEnvSecretValues({ botDir: ctx?.botDir, dataDir: ctx?.dataDir });
          const { openWorkspace } = await import('./runtime/index.mjs');
          if (owner !== lease) return;
          const runtime = await openWorkspace({
            ...runCfg, createRoot: runCfg.rootIsDefault, isCurrent: () => owner === lease, subagentGate, executeGate,
            secretValues,
            ...(ctx?.processEnv && { processEnv: ctx.processEnv }),
            ...(ctx?.detectSandboxEngines && { detectSandboxEngines: ctx.detectSandboxEngines }),
            ...(ctx?.allowWeakFallback !== undefined && { allowWeakFallback: ctx.allowWeakFallback }),
            ...(ctx?.onLaneAudit && { onLaneAudit: ctx.onLaneAudit }),
            onJobComplete: (job, attempt) => owner === lease ?
              deliverCompletion(host, job, attempt, () => owner === lease &&
                (job.subagent ? runCfg.allowSubagent && subagentGate() : executeGate()), secretValues) : false,
            onJobStall: job => owner === lease ?
              deliverStall(host, job, () => owner === lease &&
                (job.subagent ? runCfg.allowSubagent && subagentGate() : executeGate()), secretValues) : false,
            onJobError: error => host?.log?.warn('workspace.job', { error: String(error) }),
          });
          if (owner !== lease) { await runtime.dispose(); return; }
          active = { runtime, owner: lease, cfg: runCfg };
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
  id: ID,
  label: '超级智能体？',
  defaults,
  create,
  preflight(ctx) { settings(ctx); },
  describe: {
    // Cortico checks every reachable tool name against this static catalog.
    tools: getWorkspaceSpecs({ unrestricted: false, allowSubagent: true }).map(({ name, description, parameters, tags }) => ({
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
        zh: '后台命令已结束（或静默无输出提醒仍在运行），按作业 ID 读取状态或结果。',
        en: 'A background command ended (or sent a silent still-running check-in). Read its state or result by job ID.',
      },
    }, {
      type: 'workspace.subagent', trigger: 'flush',
      description: {
        zh: '编码子代理或沙箱支线任务已结束（或静默无输出提醒仍在运行），携带作业 ID、适配器、状态与可用的退出码/支线元数据。',
        en: 'A coding agent or sandbox lane ended (or sent a silent still-running check-in). Includes the job ID, adapter, state and available exit code/lane metadata.',
      },
    }],
  },
};

export {
  detectSandboxEngines,
  inspectLaneBundle,
  LaneManager,
  verifyAndApplyBundle,
} from './sandbox/index.mjs';

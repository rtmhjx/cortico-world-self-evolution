import { fileURLToPath } from 'node:url';
import { AGENTS, ID, LIMITS, SANDBOX_ENGINES, skillsEnabled } from './config.mjs';

const envPromptPath = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const owner = `world:${ID}`;
const field = (type, title, description, options) => ({ type, title, description, 'x-hot': false, ...options });
const group = (id, title, description, properties) => ({ id, owner, schema: { type: 'object', title, description, properties } });

function workspaceConfigGroups(zh) {
  return [
    group(owner, zh ? '模式与工具权限' : 'Mode & Tool Permissions',
      zh
        ? '默认以自身工作区（workspace-write）安全起步且默认关闭命令执行；如需开启完整工作区或本机命令，请手动切换以下选项后点击底部「重启」生效。'
        : 'Starts safely in workspace-write with command execution off by default. Manually switch these options and restart this World to unlock the full workspace or host commands.', {
      'worlds.workspace.mode': field('string', zh ? '访问模式' : 'Access Mode',
        zh
          ? '默认 workspace-write（仅限当前 bot 自身工作区根目录内读写）；如需开启完整工作区并访问宿主任意路径，请手动切换为 danger-full-access。'
          : 'Defaults to workspace-write (confines file tools and default cwd inside this bot’s own workspace root). Manually switch to danger-full-access to unlock the full host workspace.', { enum: ['danger-full-access', 'workspace-write'], 'x-warning': true }),
      'worlds.workspace.allowRead': field('boolean', zh ? '允许读取与列目录（workspace_read）' : 'Allow Read & List (workspace_read)',
        zh
          ? '启用分页读取 UTF-8 文件与列出目录内容（受 permissions 数组上限约束）。'
          : 'Expose workspace_read for paged UTF-8 file reads and directory listings (bounded by permissions array).'),
      'worlds.workspace.allowWrite': field('boolean', zh ? '允许写入与批改（workspace_write / workspace_edit）' : 'Allow Write & Edit (workspace_write / workspace_edit)',
        zh
          ? '启用独占新建文件、带 version 原子覆盖与精确文本替换。'
          : 'Expose workspace_write and workspace_edit for atomic file creation, replacement, and exact edits.'),
      'worlds.workspace.allowExecute': field('boolean', zh ? '允许运行本机命令（workspace_run / workspace_job）' : 'Allow Command Execution (workspace_run / workspace_job)',
        zh
          ? '默认关闭。手动开启后启用宿主 Shell 脚本、命令执行与后台异步作业管理（子进程拥有宿主 OS 账户完整权限，无沙箱隔离；在 workspace-write 下还需勾选下方 unconfinedExecute）。'
          : 'Off by default. Manually enable to expose workspace_run and workspace_job (commands run with full host OS account rights without an OS sandbox; in workspace-write mode, also check unconfinedExecute below).', { 'x-warning': true }),
      'worlds.workspace.unconfinedExecute': field('boolean', zh ? '确认受限目录下仍允许无沙箱命令执行' : 'Confirm Unsandboxed Execute in workspace-write',
        zh
          ? '仅在 workspace-write 模式下同时手动开启「允许运行本机命令」时必填：确认知晓 workspace_run 子进程不受目录沙箱限制。'
          : 'Required only when mode is workspace-write and command execution is enabled: acknowledge that workspace_run is not OS-sandboxed.', { 'x-warning': true }),
      'worlds.workspace.allowDeploymentAccess': field('boolean', zh ? '允许访问部署与记忆目录' : 'Allow Deployment & Memory Access',
        zh
          ? '默认关闭：文件工具与默认命令 cwd 无法读写 Memory、.env、config.json、providers、会话数据与扩展代码。仅在确需时手动开启；护栏在启动时定格，修改后重启 World 生效。'
          : 'Off by default: file tools and the default command cwd cannot read or write Memory, .env, config.json, providers, session data, or extension code. Manually enable only when needed; the guard is fixed at startup, so restart the World to apply.', { 'x-warning': true }),
      'worlds.workspace.protectedPaths': field('array', zh ? '受保护路径（禁止写入）' : 'Protected Paths (Write-Blocked)',
        zh
          ? '宿主绝对路径列表：workspace_write / workspace_edit 与沙箱 Apply Gate 均禁止写入这些路径；在 public 模式下无法通过 TINA_ALLOW_PROTECTED_WRITES 绕过。'
          : 'Host absolute paths blocked from workspace_write, workspace_edit, and sandbox Apply Gate writes; cannot be bypassed via TINA_ALLOW_PROTECTED_WRITES in public profile.',
        { items: { type: 'string' } }),
    }),
    group(`${owner}:subagents`, zh ? '异步编码子代理' : 'Background Coding Agents',
      zh ? '默认关闭；手动开启后可将编码任务异步交给本机 CLI 处理，保存后重启 World 生效。' :
        'Off by default. Manually enable to delegate coding tasks asynchronously to installed local CLIs, then restart this World.', {
      'worlds.workspace.allowSubagent': field('boolean', zh ? '允许编码子代理' : 'Allow coding agents',
        zh ? '默认关闭，需手动开启；同时还需手动启用上方「允许运行本机命令」（及 danger-full-access 或 unconfinedExecute）后方可使用。' : 'Off by default; manually enable along with command execution above (and danger-full-access or unconfinedExecute) to expose workspace_subagent.', { 'x-warning': true }),
      'worlds.workspace.subagentAllowedAgents': field('string', zh ? '允许的适配器' : 'Allowed adapters',
        zh ? `用逗号分隔适配器名称（可选：${AGENTS.join(', ')}）；留空则禁止全部。` :
          `Comma-separated adapter names from ${AGENTS.join(', ')}; leave blank to allow none.`),
      'worlds.workspace.subagentMaxConcurrent': field('integer', zh ? '并发任务上限' : 'Maximum concurrent tasks',
        zh ? `每个作业目录最多同时运行 ${LIMITS.subagentConcurrent.min} 至 ${LIMITS.subagentConcurrent.max} 个子代理，默认 ${LIMITS.subagentConcurrent.default} 个。` :
          `Allow ${LIMITS.subagentConcurrent.min} to ${LIMITS.subagentConcurrent.max} simultaneous agent jobs per job directory (default ${LIMITS.subagentConcurrent.default}).`,
        { minimum: LIMITS.subagentConcurrent.min, maximum: LIMITS.subagentConcurrent.max }),
      'worlds.workspace.subagentDefaultTimeoutMs': field('integer', zh ? '默认超时（毫秒）' : 'Default timeout (ms)',
        zh ? `默认 ${LIMITS.timeoutMs.defaultSubagent} 毫秒（30 分钟，范围 ${LIMITS.timeoutMs.min}–${LIMITS.timeoutMs.max}）；超时将终止整棵子进程树。` :
          `Defaults to ${LIMITS.timeoutMs.defaultSubagent} ms (30 minutes, range ${LIMITS.timeoutMs.min}–${LIMITS.timeoutMs.max}); expiry terminates the process tree.`,
        { minimum: LIMITS.timeoutMs.min, maximum: LIMITS.timeoutMs.max }),
      'worlds.workspace.subagentCustomCommand': field('string', zh ? '自定义命令与参数' : 'Custom executable and arguments',
        zh ? '输入 JSON 数组文本（如 ["node","/path/to/agent.mjs"]），首项为程序，其余为独立参数；任务默认通过 stdin 传入，原生程序也可用单独一项 "{prompt}" 接收；留空停用 custom。' :
          'Enter a JSON array of executable and arguments (e.g. ["node","/path/to/agent.mjs"]). Tasks arrive on stdin, or as a standalone "{prompt}" argument for native executables; leave blank to disable custom.'),
    }),
    group(`${owner}:sandbox`, zh ? '沙箱支线（Sandbox Lanes）' : 'Sandbox Lanes',
      zh
        ? '配置 workspace_subagent { sandbox: true } 的隔离引擎、弱隔离降级确认与支线 TTL；补丁合入（Apply）仅限人类 CLI/WebUI 按 bundleHash 审批，绝不暴露给 LLM。'
        : 'Configure isolation engine, explicit weak-fallback opt-in, and TTL for workspace_subagent { sandbox: true }; bundle apply stays human-only (CLI/WebUI bound to bundleHash).', {
      'worlds.workspace.sandboxEngine': field('string', zh ? '沙箱引擎偏好' : 'Sandbox Engine Preference',
        zh
          ? 'auto 按 Tier A（Podman/Docker）→ Tier B（Linux bwrap / Windows WSL2+bwrap）自动探测；无强沙箱时默认拒绝。'
          : 'auto probes Tier A (Podman/Docker) then Tier B (bwrap / WSL2+bwrap); refuses weak execution unless opted in below.',
        { enum: SANDBOX_ENGINES }),
      'worlds.workspace.allowWeakSandbox': field('boolean', zh ? '允许弱隔离降级（weak-node-permission）' : 'Allow Weak Sandbox Fallback (weak-node-permission)',
        zh
          ? '默认关闭。当宿主机无 Podman/Docker/bwrap 时，仅允许 Node --permission 文件范围限制（无网络隔离、非真沙箱，标记 isolation: "weak"）。'
          : 'Off by default. Permits Node --permission fallback without child_process when OS containers/bwrap are unavailable (not a true sandbox; labeled isolation: "weak").',
        { 'x-warning': true }),
      'worlds.workspace.laneTtlMs': field('integer', zh ? '支线过期回收 TTL（毫秒）' : 'Sandbox Lane TTL (ms)',
        zh
          ? `支线快照与产物保留时长（${LIMITS.laneTtlMs.min}–${LIMITS.laneTtlMs.max} 毫秒，默认 ${LIMITS.laneTtlMs.default} / 1 小时），到期或孤儿进程启动时自动回收。`
          : `Retention TTL before automatic teardown (${LIMITS.laneTtlMs.min}–${LIMITS.laneTtlMs.max} ms, default ${LIMITS.laneTtlMs.default} / 1 hour).`,
        { minimum: LIMITS.laneTtlMs.min, maximum: LIMITS.laneTtlMs.max }),
    }),
    group(`${owner}:skills`, zh ? '本地沉淀技能' : 'Local Skills',
      zh
        ? '默认关闭；开启后在技能目录自动初始化模板与 Git 仓库，按平台与使用频率向提示词注入精简技能索引，保存后重启 World 生效。'
        : 'Off by default. Enables local skill workspace seeding, Git versioning, and a compact platform-filtered index in the system prompt; restart this World to apply.', {
      'worlds.workspace.allowSkills': field('boolean', zh ? '启用本地沉淀技能' : 'Enable Local Skills',
        zh
          ? '默认关闭。需同时具备读取与写入权限（allowRead + allowWrite）；纯自然语言技能无需开启命令执行。'
          : 'Off by default. Requires read and write permissions; pure prompt skills work without command execution.'),
      'worlds.workspace.skillsDir': field('string', zh ? '技能目录' : 'Skills Directory',
        zh
          ? '本机绝对路径；留空默认使用 <root>/skills。在 workspace-write 模式下必须位于工作区根目录内。'
          : 'Absolute path on the host; leave blank for <root>/skills. Must stay inside root in workspace-write mode.',
        { 'x-path': { kind: 'directory' } }),
      'worlds.workspace.skillsIndexMax': field('integer', zh ? '索引条目上限' : 'Max Indexed Skills',
        zh
          ? `注入环境提示词的技能条目上限（${LIMITS.skillsIndexMax.min}–${LIMITS.skillsIndexMax.max}，默认 ${LIMITS.skillsIndexMax.default}，索引列表严格不超过 1 KB）。`
          : `Maximum skills injected into the environment prompt (${LIMITS.skillsIndexMax.min}–${LIMITS.skillsIndexMax.max}, default ${LIMITS.skillsIndexMax.default}, index list capped at 1 KB).`,
        { minimum: LIMITS.skillsIndexMax.min, maximum: LIMITS.skillsIndexMax.max }),
      'worlds.workspace.requireSkillApproval': field('boolean', zh ? '开启技能人工审批（公开部署推荐开启）' : 'Require Skill Approval (Recommended for Public Deployments)',
        zh
          ? '默认关闭（兼容无审批本地测试）；公开部署推荐开启。开启后仅 approved-skills.json 中 sha256 校验一致的技能进入提示词索引，未审批（pending_review）或被篡改（tampered）的技能将被拦截。'
          : 'Off by default for local compatibility; recommended for public deployments. When enabled, only skills whose SKILL.md sha256 matches approved-skills.json enter the prompt index; pending_review or tampered skills are blocked.', { 'x-warning': true }),
    }),
    group(`${owner}:runtime`, zh ? '目录与执行参数' : 'Directories & Execution',
      zh
        ? '配置默认工作目录、后台作业持久化目录（请使用本地磁盘，勿放 NFS/SMB）、单次等待上限与后台防卡死参数。'
        : 'Configure the default workspace root, durable job directory (local disk only, avoid NFS/SMB), synchronous wait limit, and stall-guard parameters.', {
      'worlds.workspace.root': field('string', zh ? '工作区根目录' : 'Workspace Root',
        zh
          ? '本机绝对路径；留空时默认使用 <dataDir>/workspace（无 dataDir 时为部署目录 botDir），并在启动时自动创建。相对路径与默认命令 cwd 均以此为起点。'
          : 'Absolute path on the host; leave blank to use <dataDir>/workspace (botDir when there is no dataDir), created at startup. Relative paths and the default command cwd start here.', { 'x-path': { kind: 'directory' } }),
      'worlds.workspace.jobsDir': field('string', zh ? '后台作业目录' : 'Background Jobs Directory',
        zh
          ? '本机绝对路径；留空时默认使用 <dataDir>/workspace-jobs。依赖 SQLite 锁，请勿置于网络盘。'
          : 'Absolute path on a local disk; leave blank to use <dataDir>/workspace-jobs.', { 'x-path': { kind: 'directory' } }),
      'worlds.workspace.maxWaitMs': field('integer', zh ? '单次等待上限' : 'Max Synchronous Wait',
        zh
          ? `workspace_run 转入后台前的最大同步等待秒数（0–${LIMITS.waitMs.max / 1000} 秒，默认 ${LIMITS.waitMs.defaultMax / 1000} 秒）。`
          : `Maximum synchronous wait before workspace_run backgrounds a command (0–${LIMITS.waitMs.max / 1000} s, default ${LIMITS.waitMs.defaultMax / 1000} s).`,
        { minimum: LIMITS.waitMs.min, maximum: LIMITS.waitMs.max, multipleOf: 1000, 'x-scale': 1000, 'x-suffix': 's' }),
      'worlds.workspace.defaultTimeoutMs': field('integer', zh ? '命令默认硬超时（毫秒）' : 'Command Default Hard Timeout (ms)',
        zh
          ? `workspace_run 未传 timeoutMs 时的默认硬超时；默认 ${LIMITS.timeoutMs.defaultCommand} 毫秒（30 分钟），填 0 关闭，非零范围 ${LIMITS.timeoutMs.min}–${LIMITS.timeoutMs.max}；到期强杀进程树并推送 timed-out 事件。`
          : `Default hard timeout when workspace_run omits timeoutMs; defaults to ${LIMITS.timeoutMs.defaultCommand} ms (30 minutes), 0 disables, non-zero range ${LIMITS.timeoutMs.min}–${LIMITS.timeoutMs.max}. Expiry kills the process tree and emits timed-out.`,
        { minimum: 0, maximum: LIMITS.timeoutMs.max }),
      'worlds.workspace.idleAlertMs': field('integer', zh ? '后台静默无输出提醒阈值（毫秒）' : 'Background Idle Alert Threshold (ms)',
        zh
          ? `后台命令与编码子代理持续无新输出达到该阈值时发送一次中性运行中提醒（默认 ${LIMITS.idleAlertMs.default} 毫秒 / 10 分钟，填 0 关闭，非零范围 ${LIMITS.idleAlertMs.min}–${LIMITS.idleAlertMs.max}）；绝不因静默强杀进程。`
          : `Emit one neutral still-running reminder when a background command or coding agent has no new output for this duration (defaults to ${LIMITS.idleAlertMs.default} ms / 10 minutes, 0 disables, non-zero range ${LIMITS.idleAlertMs.min}–${LIMITS.idleAlertMs.max}); never kills processes on silence.`,
        { minimum: 0, maximum: LIMITS.idleAlertMs.max }),
      'worlds.workspace.loginShell': field('boolean', zh ? '使用登录 Shell（loginShell）' : 'Use Login Shell',
        zh
          ? 'Linux 下执行 script 时是否使用 -lc 加载登录态 PATH 环境（关闭则使用 -c）。'
          : 'Run POSIX scripts with -lc so login PATH/profile settings are loaded (off uses -c).'),
    }),
  ];
}

export function workspaceWebUi(language, snapshot, lampState, shellName) {
  const { cfg, specs, error } = snapshot;
  const zh = language === 'zh' || language === 'zh-Hant';
  const hasSubagent = specs.some(spec => spec.name === 'workspace_subagent');
  const hasSkills = skillsEnabled(cfg);
  const hint = {
    online: zh ? `${cfg.mode} · ${specs.length} 个工具就绪` : `${cfg.mode} · ${specs.length} tools ready`,
    loading: zh ? '正在挂载工作区' : 'Mounting workspace',
    offline: zh ? '未激活' : 'Inactive',
    error: error?.message,
  }[lampState];
  return {
    label: zh ? '超级智能体？' : 'Super Agent?',
    lamps: [{ label: zh ? '工作区' : 'Workspace', state: lampState, hint }],
    badges: [
      { label: zh ? '模式' : 'Mode', value: cfg.mode, tone: cfg.unrestricted ? 'on' : 'plain' },
      { label: zh ? '工具' : 'Tools', value: `${specs.length}/6`, tone: specs.length > 0 ? 'on' : 'off' },
      { label: zh ? '子代理' : 'Coding agents', value: hasSubagent ? (zh ? '开启' : 'On') : (zh ? '关闭' : 'Off'), tone: hasSubagent ? 'on' : 'off' },
      { label: zh ? '沙箱引擎' : 'Sandbox', value: cfg.sandboxEngine ?? 'auto', tone: cfg.allowWeakSandbox ? 'plain' : 'on' },
      { label: zh ? '沉淀技能' : 'Skills', value: hasSkills ? (zh ? '开启' : 'On') : (zh ? '关闭' : 'Off'), tone: hasSkills ? 'on' : 'off' },
      { label: 'Shell', value: shellName, tone: 'plain' },
    ],
    config: workspaceConfigGroups(zh),
    promptDocs: [{
      key: 'worlds.workspace.envPrompt',
      title: zh ? '超级智能体？ · 环境提示词' : 'Super Agent? · Environment Prompt',
      description: zh
        ? '注入系统提示词，向模型说明「超级智能体？」（Super Agent?）底座已启用的工作区工具、访问边界与内置 SKILL.md 路径。'
        : 'Injected into the system prompt to describe enabled Super Agent? workspace tools, access boundaries, and the built-in SKILL.md path.',
      path: envPromptPath,
      role: 'envPrompt',
      vars: [
        { name: 'workspace.mode', description: zh ? '当前文件访问模式（danger-full-access 或 workspace-write）。' : 'Current access mode.' },
        { name: 'workspace.scope', description: zh ? '当前路径访问范围说明。' : 'Human-readable access scope.' },
        { name: 'workspace.root', description: zh ? '当前生效的默认工作区根目录。' : 'Effective default workspace root directory.' },
        { name: 'workspace.shell', description: zh ? '当前检测到的宿主 Shell 名称。' : 'Detected host shell executable name.' },
        { name: 'workspace.subagent', description: zh ? '子代理开关与执行权限共同决定的状态。' : 'Effective coding agent state after checking execute permission.' },
        { name: 'workspace.tools', description: zh ? '按当前权限动态生成的可用工具与协作规则清单。' : 'Active tool list and workflow rules generated from current permissions.', multiline: true },
        { name: 'workspace.skillNote', description: zh ? '当 SKILL.md 可读时附带的操作手册读取指引；不可读时为空。' : 'SKILL.md reading hint when accessible; empty otherwise.' },
        { name: 'workspace.skills', description: zh ? '开启本地沉淀技能时注入的操作纪律与已过滤技能索引；关闭时为空。' : 'Local skills guidance and filtered index when allowSkills is enabled; empty otherwise.', multiline: true },
      ],
    }],
  };
}

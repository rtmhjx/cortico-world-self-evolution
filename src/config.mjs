import { isAbsolute, join } from 'node:path';

export const ID = 'workspace';
export const PERMS = ['read', 'write', 'execute'];
export const LEGACY_PERMS = ['network'];

export function defaults() {
  return {
    enabled: false,
    mode: 'danger-full-access',
    root: '',
    jobsDir: '',
    maxWaitMs: 600000,
    allowRead: true,
    allowWrite: true,
    allowExecute: true,
    books: false,
    permissions: ['read', 'write', 'execute'],
    protectedPaths: [],
    unconfinedExecute: false,
    loginShell: true,
    envDenylist: [],
  };
}

export function settings(ctx) {
  const cfg = { ...defaults(), ...ctx?.cfg };
  if (!['danger-full-access', 'workspace-write'].includes(cfg.mode)) {
    throw new Error('Unsupported workspace mode');
  }
  if (!Number.isSafeInteger(cfg.maxWaitMs) || cfg.maxWaitMs < 0 || cfg.maxWaitMs > 3600000) {
    throw new Error('maxWaitMs must be an integer from 0 to 3600000');
  }
  for (const key of ['root', 'jobsDir']) {
    if (typeof cfg[key] !== 'string') {
      throw new Error(`${key} must be empty or an absolute path on the World host`);
    }
    const trimmed = cfg[key].trim();
    if (trimmed && !isAbsolute(trimmed)) {
      throw new Error(`${key} must be empty or an absolute path on the World host`);
    }
    cfg[key] = trimmed;
  }
  for (const key of ['allowRead', 'allowWrite', 'allowExecute', 'books']) {
    if (typeof cfg[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
  }
  if (!Array.isArray(cfg.permissions) || cfg.permissions.some(p => !PERMS.includes(p) && !LEGACY_PERMS.includes(p))) {
    throw new Error('permissions must be a subset of read, write, execute');
  }
  if (typeof cfg.unconfinedExecute !== 'boolean') throw new Error('unconfinedExecute must be a boolean');
  const toggleAllowed = new Set([
    cfg.allowRead && 'read',
    cfg.allowWrite && 'write',
    cfg.allowExecute && 'execute',
  ].filter(Boolean));
  const permissions = new Set(cfg.permissions.filter(p => PERMS.includes(p) && toggleAllowed.has(p)));
  const unrestricted = cfg.mode === 'danger-full-access';
  if (!unrestricted && permissions.has('execute') && cfg.unconfinedExecute !== true) {
    throw new Error(
      'workspace-write mode does not sandbox workspace_run: commands run with the full rights of the OS account. ' +
      'Disable allowExecute (or remove "execute" from permissions), or set unconfinedExecute: true to accept this.',
    );
  }
  if (!Array.isArray(cfg.protectedPaths) || cfg.protectedPaths.some(p => typeof p !== 'string' || !isAbsolute(p))) {
    throw new Error('protectedPaths must be absolute paths');
  }
  if (typeof cfg.loginShell !== 'boolean') throw new Error('loginShell must be a boolean');
  if (cfg.isolateScope !== undefined && typeof cfg.isolateScope !== 'boolean') {
    throw new Error('isolateScope must be a boolean');
  }
  if (!Array.isArray(cfg.envDenylist) || cfg.envDenylist.some(k => typeof k !== 'string' || !k)) {
    throw new Error('envDenylist must be an array of non-empty variable names');
  }
  const deprecated = [
    cfg.search === true && 'search',
    cfg.download?.enabled === true && 'download',
    cfg.permissions.includes('network') && 'permissions.network',
  ].filter(Boolean);
  const botDir = ctx?.botDir || '';
  const dataDir = ctx?.dataDir || '';
  return {
    ...cfg,
    unrestricted,
    permissions,
    deprecated,
    root: cfg.root || botDir,
    jobsDir: cfg.jobsDir || (dataDir ? join(dataDir, 'workspace-jobs') : ''),
  };
}

export function safeSettings(ctx) {
  try {
    return { cfg: settings(ctx), error: null };
  } catch (err) {
    const base = defaults();
    const raw = ctx?.cfg && typeof ctx.cfg === 'object' ? ctx.cfg : {};
    const mode = raw.mode === 'workspace-write' ? 'workspace-write' : base.mode;
    const rootRaw = typeof raw.root === 'string' ? raw.root.trim() : '';
    const jobsRaw = typeof raw.jobsDir === 'string' ? raw.jobsDir.trim() : '';
    return {
      cfg: {
        ...base,
        mode,
        unrestricted: mode === 'danger-full-access',
        permissions: new Set(),
        deprecated: [],
        root: (rootRaw && isAbsolute(rootRaw)) ? rootRaw : (ctx?.botDir || ''),
        jobsDir: (jobsRaw && isAbsolute(jobsRaw)) ? jobsRaw : (ctx?.dataDir ? join(ctx.dataDir, 'workspace-jobs') : ''),
      },
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

export function workspaceConfigGroups(zh) {
  const owner = `world:${ID}`;
  return [
    {
      id: owner,
      owner,
      schema: {
        type: 'object',
        title: zh ? '模式与工具权限' : 'Mode & Tool Permissions',
        description: zh
          ? '控制文件工具的路径访问范围与暴露给模型的工具子集。修改后点击底部「重启」按钮即可生效并同步刷新系统提示词。'
          : 'Control file path boundaries and which workspace tools are exposed to the model. Restart this World after changes to refresh the runtime and system prefix.',
        properties: {
          'worlds.workspace.mode': {
            type: 'string',
            enum: ['danger-full-access', 'workspace-write'],
            title: zh ? '访问模式' : 'Access Mode',
            'x-hot': false,
            'x-warning': true,
            description: zh
              ? 'danger-full-access：宿主 OS 账户可访问的任意路径；workspace-write：限制文件读写与默认 cwd 位于工作区根目录内。'
              : 'danger-full-access: anywhere the host OS account can access; workspace-write: confine file tools and cwd inside the workspace root.',
          },
          'worlds.workspace.books': {
            type: 'boolean',
            title: zh ? '启用老活指南工具与面板' : 'Enable playbooks tool and panel',
            'x-hot': false,
            description: zh
              ? '默认关闭。启用并重启后，在面板配对 FFA bot 并授权查阅或投稿。停用会隐藏工具，已保存的授权仍有效。'
              : 'Off by default. Restart, then pair a bot and grant access in the panel. Disabling hides the tool and keeps saved grants.',
          },
          'worlds.workspace.allowRead': {
            type: 'boolean',
            title: zh ? '允许读取与列目录（workspace_read）' : 'Allow Read & List (workspace_read)',
            'x-hot': false,
            description: zh
              ? '启用分页读取 UTF-8 文件与列出目录内容（受 permissions 数组上限约束）。'
              : 'Expose workspace_read for paged UTF-8 file reads and directory listings (bounded by permissions array).',
          },
          'worlds.workspace.allowWrite': {
            type: 'boolean',
            title: zh ? '允许写入与批改（workspace_write / workspace_edit）' : 'Allow Write & Edit (workspace_write / workspace_edit)',
            'x-hot': false,
            description: zh
              ? '启用独占新建文件、带 version 原子覆盖与精确文本替换。'
              : 'Expose workspace_write and workspace_edit for atomic file creation, replacement, and exact edits.',
          },
          'worlds.workspace.allowExecute': {
            type: 'boolean',
            title: zh ? '允许运行本机命令（workspace_run / workspace_job）' : 'Allow Command Execution (workspace_run / workspace_job)',
            'x-hot': false,
            'x-warning': true,
            description: zh
              ? '启用宿主 Shell 脚本、命令执行与后台异步作业管理（子进程拥有宿主 OS 账户完整权限，无沙箱隔离）。'
              : 'Expose workspace_run and workspace_job. Commands run with the full rights of the host OS account (no OS sandbox).',
          },
          'worlds.workspace.unconfinedExecute': {
            type: 'boolean',
            title: zh ? '确认受限目录下仍允许无沙箱命令执行' : 'Confirm Unsandboxed Execute in workspace-write',
            'x-hot': false,
            'x-warning': true,
            description: zh
              ? '仅在 workspace-write 模式下同时开启「允许运行本机命令」时必填：确认知晓 workspace_run 子进程不受目录沙箱限制。'
              : 'Required only when mode is workspace-write and command execution is enabled: acknowledge that workspace_run is not OS-sandboxed.',
          },
        },
      },
    },
    {
      id: `${owner}:runtime`,
      owner,
      schema: {
        type: 'object',
        title: zh ? '目录与执行参数' : 'Directories & Execution',
        description: zh
          ? '配置默认工作目录、后台作业持久化目录（请使用本地磁盘，勿放 NFS/SMB）与单次等待时长上限。'
          : 'Configure the default workspace root, durable job directory (local disk only, avoid NFS/SMB), and synchronous wait limit.',
        properties: {
          'worlds.workspace.root': {
            type: 'string',
            title: zh ? '工作区根目录' : 'Workspace Root',
            'x-hot': false,
            'x-path': { kind: 'directory' },
            description: zh
              ? '本机绝对路径；留空时默认使用当前部署目录（botDir）。相对路径与默认命令 cwd 均以此为起点。'
              : 'Absolute path on the host; leave blank to use the deployment directory (botDir).',
          },
          'worlds.workspace.jobsDir': {
            type: 'string',
            title: zh ? '后台作业目录' : 'Background Jobs Directory',
            'x-hot': false,
            'x-path': { kind: 'directory' },
            description: zh
              ? '本机绝对路径；留空时默认使用 <dataDir>/workspace-jobs。依赖 SQLite 锁，请勿置于网络盘。'
              : 'Absolute path on a local disk; leave blank to use <dataDir>/workspace-jobs.',
          },
          'worlds.workspace.maxWaitMs': {
            type: 'integer',
            title: zh ? '单次等待上限' : 'Max Synchronous Wait',
            minimum: 0,
            maximum: 3600000,
            multipleOf: 1000,
            'x-scale': 1000,
            'x-suffix': 's',
            'x-hot': false,
            description: zh
              ? 'workspace_run 转入后台前的最大同步等待秒数（0–3600 秒，默认 600 秒）。'
              : 'Maximum synchronous wait before workspace_run backgrounds a command (0–3600 s, default 600 s).',
          },
          'worlds.workspace.loginShell': {
            type: 'boolean',
            title: zh ? '使用登录 Shell（loginShell）' : 'Use Login Shell',
            'x-hot': false,
            description: zh
              ? 'Linux 下执行 script 时是否使用 -lc 加载登录态 PATH 环境（关闭则使用 -c）。'
              : 'Run POSIX scripts with -lc so login PATH/profile settings are loaded (off uses -c).',
          },
        },
      },
    },
  ];
}

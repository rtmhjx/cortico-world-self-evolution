# 超级智能体？ · Super Agent? (`cortico-world-self-evolution`)

> **为什么叫「超级智能体？」**
>
> 市面上不缺自称「通用超级智能体」的营销标题。这个项目刻意多带了一个**问号**——用一点轻松的幽默感提醒自己，也提醒所有部署者：**AI 能不能成为靠谱的生产力伙伴，不取决于口号有多响，而取决于底座给没给对权限、隔离到不到位、人工审批闸门严不严。**
>
> **一句话定位**：面向 **Cortico / Coopanion**（World API 6）以及 **AstrBot `>= 4.30.0`** 等标准 stdio MCP 宿主的**零第三方依赖**工作区、命令与 OS 沙箱支线底座（Node.js `24+`，Linux & Windows，AGPL-3.0-or-later）。默认以受限工作区安全起步，按需逐级解锁命令执行、异步编码子代理、无网 OS 沙箱支线（含纯人工 SHA-256 Apply Gate）与本地沉淀技能。
>
> **100% 平滑升级承诺**：v2.6.0 仅将对外展示名统一为 **`超级智能体？`**（中文）/ **`Super Agent?`**（英文）；底层 npm 包名 `cortico-world-self-evolution`、CLI 命令 `cortico-wse`、World ID `workspace` 及全部配置键与工具名**完全保持不变**，v2.5.0 老用户可无痛升级。

---

## English Overview

**Super Agent?** (`cortico-world-self-evolution` v2.6.0) is a **zero-dependency** Node.js `24+` workspace, shell, and OS-sandbox execution substrate for **Cortico / Coopanion** (World API 6) and any **stdio MCP host** (such as **AstrBot `>= 4.30.0`**).

The trailing question mark (`Super Agent?`) is intentional: instead of hype, it ships a strict defense-in-depth runtime that starts small and only widens privileges when an operator explicitly opts in:

- **1-Minute Setup**: Install from the Cortico / Coopanion extension marketplace (`Super Agent?` / `cortico-world-self-evolution`), run `npx -y cortico-world-self-evolution mcp` as a standalone JSON-RPC 2.0 stdio server, or pair with the companion AstrBot admin plugin `astrbot_plugin_self_evolution_bridge` (`/wse register`).
- **Safe-by-Default Tiers**: Supports `read-only` (MCP), `workspace-write` (default in both Cortico World and MCP — confines file tools to `root`, guards `.env`/Memory/deployment files, rejects multi-hardlinks with `WORKSPACE_HARDLINK_DENIED`, and locks public builds at compile time with `MAX_PROFILE = 'public'`), and opt-in `danger-full-access` (Cortico WebUI/config only; intentionally unavailable in MCP).
- **Zero-Credential OS Sandbox Lanes + Human-Only Apply Gate**: Delegates isolated code/test runs to Tier A (`podman` / `docker` with `--network none`) or Tier B (`bwrap` on Linux / `wsl-bwrap` on Windows, with built-in `prlimit`/`ulimit` resource limits and out-of-band `CORTICO_WSE_BWRAP_PATH` for AppArmor hosts). Patches never auto-apply from LLM tools — a human must verify `bundleHash` and run `cortico-wse lane apply --approve-hash <sha256>` (or `/wse approve` in AstrBot).
- **Honest Platform Boundaries**: Native Windows AppContainer isolation is deferred to a future release (Windows sandbox lanes currently use `wsl-bwrap`, Podman, or Docker). If no strong sandbox engine is available, lanes fail closed (`WORKSPACE_SANDBOX_UNAVAILABLE`) unless `allowWeakSandbox` is explicitly opted in.

---

## 目录

- [1. 1 分钟快速安装](#1-1-分钟快速安装)
- [2. 默认安全边界与三级权限档位](#2-默认安全边界与三级权限档位)
- [3. 全部工具、CLI 与配置项速查表](#3-全部工具cli-与配置项速查表)
- [4. AstrBot 跨宿主接入与管理员 `/wse` 审批流](#4-astrbot-跨宿主接入与管理员-wse-审批流)
- [5. 本地沉淀技能（`allowSkills`）实战](#5-本地沉淀技能allowskills实战)
- [6. Linux AppArmor `CORTICO_WSE_BWRAP_PATH` 与 Windows 沙箱边界 / 排障](#6-linux-apparmor-cortico_wse_bwrap_path-与-windows-沙箱边界--排障)
- [7. 安全策略深入与开源许可](#7-安全策略深入与开源许可)

---

## 1. 1 分钟快速安装

### 前置环境要求

- **Node.js**：`>= 24`（仅使用 `node:*` 内置模块，**0 第三方 npm 依赖**）
- **支持平台**：`linux`、`win32`
- **宿主要求（二选一或同时使用）**：
  - **Cortico / Coopanion**：兼容 World API 6
  - **AstrBot / 通用 MCP 客户端**：支持 stdio MCP（AstrBot 推荐 `>= 4.30.0`，可选配伴生管理插件 `astrbot_plugin_self_evolution_bridge`）

### 入口 A：Cortico / Coopanion 扩展市场 & WebUI

1. **安装扩展**：
   - **图形化安装**：在 Cortico / Coopanion WebUI 的 **「扩展 → 扩展市场」** 搜索 **`超级智能体？`**、**`Super Agent?`** 或 **`cortico-world-self-evolution`**，点击安装并重启宿主进程。
   - **命令行安装**（在宿主 `extensions/` 目录执行）：

     ```sh
     pnpm add cortico-world-self-evolution
     ```

2. **启用与可视化配置**：
   - 进入 WebUI 左侧 **World → 超级智能体？**，打开启用开关（对应配置 `worlds.workspace.enabled: true`）并重启 World。
   - **默认即安全起步**：无需手改任何 JSON，初始即进入 `workspace-write` 模式（根目录自动创建在 `<dataDir>/workspace`），仅开放 `workspace_read`、`workspace_write`、`workspace_edit` 3 个文件工具，命令执行与子代理默认全部关闭。
   - 如需解锁命令执行或编码子代理，在 WebUI 手动切换访问模式或勾选对应开关后点击底部「重启」即可生效。

<details>
<summary>展开查看最小与完整 `config.json` 示例（World ID 仍为 `workspace`）</summary>

**最小安全起步配置**（默认 `workspace-write`，仅限 `<dataDir>/workspace` 读写）：

```json
{
  "worlds": {
    "workspace": {
      "enabled": true
    }
  }
}
```

**手动开启完整工作区、本机命令执行与异步编码子代理**：

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "mode": "danger-full-access",
      "allowRead": true,
      "allowWrite": true,
      "allowExecute": true,
      "allowSubagent": true,
      "permissions": ["read", "write", "execute"]
    }
  }
}
```

</details>

### 入口 B：AstrBot / 通用 stdio MCP 客户端

`cortico-world-self-evolution` 内置零依赖标准 MCP stdio Server（`cortico-wse mcp`），兼容 NDJSON 与 `Content-Length` 帧：

- **方式 B1（AstrBot 推荐，带聊天内管理员审批）**：安装伴生插件 `astrbot_plugin_self_evolution_bridge`，管理员在聊天内发送：

  ```text
  /wse status
  /wse register
  ```

  如需开启无网 OS 沙箱支线，改用 `/wse register sandbox-subagent`（详见 [第 4 节](#4-astrbot-跨宿主接入与管理员-wse-审批流)）。

- **方式 B2（通用 MCP `mcpServers` JSON 直连）**：适用于任意 stdio MCP 客户端（安全读写改 3 工具）：

  ```json
  {
    "mcpServers": {
      "self_evolution_sandbox": {
        "active": true,
        "command": "npx",
        "args": [
          "-y", "cortico-world-self-evolution", "mcp",
          "--root", "/path/to/workspace",
          "--data-dir", "/path/to/wse-data",
          "--profile", "public",
          "--mode", "workspace-write",
          "--max-wait-ms", "25000"
        ],
        "env": { "CORTICO_WSE_PROFILE": "public" }
      }
    }
  }
  ```

  > 若需让 MCP 客户端派发无网 OS 沙箱子代理，只需在 `args` 中追加 `"--subagent", "--sandbox-only", "--sandbox-engine", "auto"`（默认依然关闭 `workspace_run`，且绝不暴露 `lane apply`）。

---

## 2. 默认安全边界与三级权限档位

### 三级权限档位对比

| 权限档位 | 触发方式 | 暴露给模型的工具 | 路径与文件系统边界 | 命令执行 / 沙箱与适用场景 |
| --- | --- | --- | --- | --- |
| **`read-only`**<br>（纯只读） | MCP：`--mode read-only`<br>Cortico：关闭 `allowWrite`/`allowExecute` 或设 `permissions: ["read"]` | 仅 `workspace_read`（`1/6`） | 严格限定在 `root` 内；拦截 `.env`/部署与 Memory 路径、`..` 与软链逃逸、多硬链接（`WORKSPACE_HARDLINK_DENIED`） | 禁止写入与任何命令执行（MCP 下与 `--execute` / `--subagent` 互斥）；适合代码/日志只读审计 |
| **`workspace-write`**<br>（**默认安全起步**） | Cortico 默认；<br>MCP `--mode workspace-write` | 默认 3 个（`read` / `write` / `edit`）；<br>开启沙箱子代理后 5 个（+ `subagent` / `job`） | 默认收敛于 `<dataDir>/workspace`；开启部署/Memory 护栏与 `.env` 拦截；**禁止读写多硬链接文件（`nlink > 1`）** | 默认关闭命令执行。在 MCP 下推荐搭配 `--subagent --sandbox-only` 跑无网 OS 沙箱支线；在 Cortico 下若开启 `allowExecute` 需额外显式确认 `unconfinedExecute: true` |
| **`full-access`**<br>（完整宿主模式，配置值 `danger-full-access`） | **仅限 Cortico WebUI / `config.json` 手动切换**（MCP stdio 故意禁止此模式） | 按开关最多暴露 6 个（`read` / `write` / `edit` / `run` / `job` / `subagent`） | 文件工具可访问运行宿主的 OS 账户有权限的路径；**内建部署/Memory 护栏与 `protectedPaths` 默认仍生效** | 搭配手动开启 `allowExecute` / `allowSubagent` 后直接以宿主账户权限执行进程、后台作业与 Git worktree 子代理；请务必评估提示词注入风险 |

### 五道核心纵深防线

1. **多硬链接拦截（`WORKSPACE_HARDLINK_DENIED`）**：
   在 `workspace-write` 受限文件工具（`workspace_read` / `workspace_write` / `workspace_edit`）、沙箱内部 `lane-runner.mjs` 以及宿主合入闸门 `ApplyGate`（同时覆盖 `git-apply`、`pure-js`、`rename`/`copy` 与目标文件）三处统一校验 `fstat.nlink > 1`，彻底阻断攻击者利用跨目录硬链接绕过路径边界写穿宿主文件。
2. **`bwrap` / `wsl-bwrap` 内置 `rlimit` 硬限额**：
   在没有 `systemd-run` cgroups 的宿主机上，Tier B 沙箱会自动通过 `prlimit`（缺失时回退静态 POSIX `/bin/sh` `ulimit`）施加硬限额，并将实测 `rlimitApplied` / `rlimitMethod` / `rlimits` 写入 `evidence.json`：
   - `RLIMIT_CORE = 0`（禁止 core dump 泄露内存）
   - `RLIMIT_CPU = 300s`、`RLIMIT_FSIZE = 128 MiB`（超限触发内核 `EFBIG`）、`RLIMIT_NOFILE = 1024`、`RLIMIT_NPROC = 128`
   - 刻意**不施加 `RLIMIT_AS`**，避免触发 Node.js 24 V8 虚拟地址空间预留（`CodeRange`）启动崩溃（物理内存仍由 Tier A `--memory 1g` 或 Linux `systemd-run` cgroup 限制）。
3. **证据信任分层与纯人工 SHA-256 Apply Gate**：
   沙箱支线生成的 `<dataDir>/lanes/<laneId>/bundle/` 包含 `patch.diff`、`artifacts/`、`evidence.json` 与确定性 64 位 SHA-256 `bundleHash`（`manifest.json`）：
   - `evidence.json` 严格拆分宿主实测的 `hostVerified`（`trusted: true`）与沙箱自报的 `sandboxReported`（`trusted: false`）。
   - **`lane apply` 绝不暴露给任何 LLM 工具或 MCP Tool**。必须由人类审阅变更并传入完整 `bundleHash`，由宿主重新全量计算校验防 TOCTOU，同时静态拦截 `..`、`.git`/`.gitmodules`、symlink（`120000`）、多硬链接与未经许可的 `+x` 权限位变更（`--no-renames` 与 hunk 边界追踪防伪造 diff 头）。
4. **编译期双 Profile 策略内核（`src/policy/`）**：
   - **公开包（`cortico-world-self-evolution`）**：在构建期锁定常量 `MAX_PROFILE = 'public'`，任何工作区配置或环境变量都**绝不能**提权到 `unbound`；且在 `public` 下若 `root` 覆盖 `botDir` 会强制禁用 `execute`。
   - **自用包（`cortico-world-self-evolution-unbound`，`private: true`）**：仅由开发者本地通过 `node scripts/build-profiles.mjs` 产物部署，且只认宿主带外信号（`CORTICO_WSE_PROFILE=unbound` 或位于任何可写 `root` 之外的 `CORTICO_WSE_PROFILE_FILE` / `~/.config/cortico-wse/profile.json`）；若检测到未隔离的 `config.json` 或 `packageDir` 落在可写 `root` 内，直接拒绝启动（`WORKSPACE_UNBOUND_UNSAFE_ROOT`）。
5. **部署 / Memory 护栏、脱敏与文件系统约束**：
   - `allowDeploymentAccess` 默认 `false`：禁止读写 `<botDir>/memory`、`<botDir>/workspace`、`<botDir>/.env`、`<botDir>/config.json`、`<botDir>/providers`、`dataDir` 与 `packageDir`（仅保留当前 `root`、内置 `skills/workspace/SKILL.md` 与 `<jobsDir>/worktrees` 可达；`TINA_ALLOW_PROTECTED_WRITES` 无法解除此护栏）。
   - **输出与日志脱敏**：自动脱敏 `Bearer` / `sk-` / `ghp_` / `github_pat_` / `AKIA` / `ASIA` / `AIza` / `xox*` / JWT / PEM 以及宿主 `.env` 密钥值（剥离未加引号的行内 `#` 注释）；作业文件以 `0o600` 落盘，支持 `envDenylist` 剥离敏感环境变量。
   - **存储提醒**：`jobsDir` 依赖 `node:sqlite` 排他锁，**切勿置于 NFS / SMB 网络盘**；World 停止或重载时在途作业会被终止并持久化为 `"interrupted"`，下次启动汇报状态而绝不自动重跑未知副作用命令。

---

## 3. 全部工具、CLI 与配置项速查表

### 3.1 LLM 工具与事件（Cortico & MCP）

| 名称 | 类型 | 开启条件 | 核心参数与行为摘要 |
| --- | --- | --- | --- |
| `workspace_read` | 工具 | `allowRead` + `permissions` 含 `read`（默认开启） | 分页读取 UTF-8 文件（`path`, `offset?`, `limit?` 默认 `65536` / `4..262144`, `version?`）返回 `text / version / nextOffset / complete`；或列出目录（子目录以 `/` 结尾；传 `version` 抛 `TypeError`） |
| `workspace_write` | 工具 | `allowWrite` + `permissions` 含 `write`（默认开启） | 不传 `version` 时独占新建 UTF-8 文件并自动建父目录（已存在报 `WORKSPACE_EXISTS`）；传 `version` 时校验版本并原子覆盖 |
| `workspace_edit` | 工具 | `allowWrite` + `permissions` 含 `write`（默认开启） | 按 `version` 执行 `edits[]`（`oldString`, `newString`）精确替换；支持 CRLF 自动回退、8 MiB 单文件上限、保留原文件权限位 |
| `workspace_run` | 工具 | `allowExecute` + `danger-full-access`（或 `unconfinedExecute: true`）；MCP 需 `--execute` | 以宿主账户权限跑 `script`（Linux Bash / Windows PowerShell）或 `command` + `args`；采集头 4 KB + 尾 12 KB；超时（`defaultTimeoutMs` 默认 30 分钟）或 `waitMs: 0` 转后台作业（并发上限 8）；MCP 下 `waitMs` 自动钳制至 `--max-wait-ms` |
| `workspace_job` | 工具 | 开启 `allowExecute` 或 MCP 开启 `--subagent` | 后台作业 `action: "list" / "read" / "cancel"`（`id`），或沙箱支线 `action: "status" / "cancel" / "discard"`（`laneId`） |
| `workspace_subagent` | 工具 | `allowExecute` + `allowSubagent`；MCP 需 `--subagent` | `action: "detect" / "spawn" / "list" / "read" / "cancel" / "cleanup"`；支持 Git worktree 或传 `sandbox: true, sandboxNetwork: "none", tests` 跑零凭据 OS 沙箱支线 |
| `workspace.job` | 事件 | Cortico 宿主（`flush`） | 后台作业结束时唤醒主对话；静默无输出满 `idleAlertMs`（默认 10 分钟）推一次中性提醒（`state: "running", stalled: true`，绝不强杀进程） |
| `workspace.subagent` | 事件 | Cortico 宿主（`flush`） | 编码子代理或沙箱支线结束（或静默超时）时唤醒主对话，附带任务 ID、适配器/支线状态与退出码 |

> **MCP 侧差异提示**：MCP stdio 无原生异步推送唤醒；因此 `cortico-wse mcp` 会将 `workspace_run` 同步等待上限钳制为 `--max-wait-ms`（默认 `25000ms`），未完成时返回 `state: "running"` 及结构化 `mcpAsyncHint` / `pollTool` / `pollArgs`，引导模型调用 `workspace_job` / `workspace_subagent` 轮询；此外支持 `notifications/cancelled` 与 `notifications/progress`。

### 3.2 `cortico-wse` 人类运维 CLI 速查

```sh
# 1. 探测宿主机强沙箱引擎可用性与修复指引（可加 --json）
cortico-wse sandbox probe [--json]

# 2. 列出与审查沙箱支线（含 hostVerified / sandboxReported 分层证据与 bundleHash）
cortico-wse lane list [--data-dir <dir>] [--json]
cortico-wse lane inspect <laneId> [--data-dir <dir>] [--json]

# 3. 人类校验 bundleHash 后合入目标目录（绝不自动执行或暴露给 LLM）
cortico-wse lane apply <laneId> --approve-hash <bundleHash> --target <dir> [--data-dir <dir>] [--confirm-protected] [--allow-mode-change] [--json]

# 4. 丢弃不需要保留的沙箱支线
cortico-wse lane discard <laneId> [--data-dir <dir>] [--force] [--json]

# 5. 启动零依赖标准 MCP stdio Server
cortico-wse mcp --root <dir> [--data-dir <dir>] [--bot-dir <dir>] \
  [--profile public|unbound] [--mode workspace-write|read-only] \
  [--execute] [--subagent] [--sandbox-only] \
  [--sandbox-engine auto|podman|docker|bwrap|wsl-bwrap|weak] \
  [--allow-weak-sandbox] [--allow-skills] [--no-skill-approval] \
  [--max-wait-ms <ms>]
```

### 3.3 `worlds.workspace` 全量配置项速查（Cortico WebUI & `config.json`）

| 配置项 | 类型与默认值 | 所属 WebUI 分组 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `boolean`（`false`） | — | 是否启用本 World（`worlds.workspace.enabled`） |
| `mode` | `"workspace-write"`（默认） / `"danger-full-access"` | 模式与工具权限 | 文件工具范围；默认仅限自身 `root`，手动切 `danger-full-access` 解锁完整宿主工作区 |
| `allowRead` | `boolean`（`true`） | 模式与工具权限 | 是否启用 `workspace_read`（与 `permissions` 取交集） |
| `allowWrite` | `boolean`（`true`） | 模式与工具权限 | 是否启用 `workspace_write` / `workspace_edit`（与 `permissions` 取交集） |
| `allowExecute` | `boolean`（`false`） | 模式与工具权限 | 默认关闭；手动开启后解锁 `workspace_run` / `workspace_job`（`workspace-write` 下须同时确认 `unconfinedExecute`） |
| `unconfinedExecute` | `boolean`（`false`） | 模式与工具权限 | 在 `workspace-write` 下同时开启 `allowExecute` 时必填：确认知晓 `workspace_run` 无 OS 沙箱 |
| `allowDeploymentAccess` | `boolean`（`false`） | 模式与工具权限 | 默认关闭（拦截 Memory、`.env`、`config.json`、`providers`、`dataDir`、`packageDir`）；修改后需重启生效 |
| `allowSubagent` | `boolean`（`false`） | 异步编码子代理 | 默认关闭；须配合 `allowExecute` 开启后暴露 `workspace_subagent`，重启生效 |
| `subagentAllowedAgents` | `string` / `string[]`（默认全 5 项） | 异步编码子代理 | 允许的适配器白名单：`codex`, `claude`, `opencode`, `gemini`, `custom`（留空禁全部） |
| `subagentMaxConcurrent` | `integer`（`3`） | 异步编码子代理 | 每个作业目录并发上限（`1..16`） |
| `subagentDefaultTimeoutMs` | `integer`（`1800000`） | 异步编码子代理 | 子代理默认超时（`100..2147483647` ms，默认 30 分钟） |
| `subagentCustomCommand` | `string`（`""`） | 异步编码子代理 | JSON 数组文本（如 `["node","/path/to/agent.mjs"]`），支持 stdin 或单独一项 `"{prompt}"` |
| `sandboxEngine` | `string`（`"auto"`） | 沙箱支线 | 引擎偏好：`auto` / `podman` / `docker` / `bwrap` / `wsl-bwrap` / `weak` |
| `allowWeakSandbox` | `boolean`（`false`） | 沙箱支线 | 默认关闭；仅显式开启才允许无强沙箱时降级为 `weak-node-permission`（`isolation: "weak"`） |
| `laneTtlMs` | `integer`（`3600000`） | 沙箱支线 | 沙箱支线快照与产物自动回收 TTL（`10000..604800000` ms，默认 1 小时） |
| `allowSkills` | `boolean`（`false`） | 本地沉淀技能 | 默认关闭（零写盘）；需 `read + write`，开启后初始化 `<skillsDir>` 模板与本地 Git 仓库 |
| `skillsDir` | `string`（`""`） | 本地沉淀技能 | 技能目录绝对路径；留空默认 `<root>/skills`（`workspace-write` 下必须位于 `root` 内） |
| `skillsIndexMax` | `integer`（`12`） | 本地沉淀技能 | 注入提示词的技能索引条目上限（`1..32`，列表硬控 `<= 1024` 字节） |
| `requireSkillApproval` | `boolean`（`false`） | 本地沉淀技能 | 公开部署推荐开启：仅 `approved-skills.json` 中 `SKILL.md` 与 `entry` SHA-256 均校验通过的技能进入索引 |
| `root` | `string`（`""`） | 目录与执行参数 | 工作区根目录绝对路径；留空默认 `<dataDir>/workspace`（无 `dataDir` 时回退 `botDir`）并在启动时自动创建 |
| `jobsDir` | `string`（`""`） | 目录与执行参数 | 后台作业目录绝对路径（**勿放网络盘**）；留空默认 `<dataDir>/workspace-jobs` |
| `maxWaitMs` | `integer`（`600000`） | 目录与执行参数 | `workspace_run` 单次同步等待上限（`0..3600000` ms，WebUI 按秒显示） |
| `defaultTimeoutMs` | `integer`（`1800000`） | 目录与执行参数 | `workspace_run` 未传 `timeoutMs` 的默认硬超时（`0` 关闭，非零 `100..2147483647` ms） |
| `idleAlertMs` | `integer`（`600000`） | 目录与执行参数 | 后台无新输出温和提醒阈值（`0` 关闭，非零 `100..2147483647` ms，默认 10 分钟） |
| `loginShell` | `boolean`（`true`） | 目录与执行参数 | POSIX `script` 模式是否使用 `-lc`（关闭改用 `-c`） |
| `permissions` | `string[]`（`["read","write","execute"]`） | 配置项 | 与 `allowRead`/`allowWrite`/`allowExecute` 取交集收敛工具子集（旧版 `"network"` 仅兼容忽略） |
| `protectedPaths` | `string[]`（`[]`） | 配置项 | 禁止 `workspace_write` / `workspace_edit` 写入的宿主绝对路径列表（仅防文件工具，不约束子进程） |
| `envDenylist` | `string[]`（`[]`） | 配置项 | 启动子进程前从继承环境变量中剔除的变量名列表 |
| `isolateScope` | `boolean`（可选） | 配置项 | Linux 下启用 `systemd-run --user --scope` 内存隔离（兼容 `TINA_WORKSPACE_ISOLATE_SCOPE=1`） |

<details>
<summary>展开查看 `workspace_subagent` `isolateWorktree` 行为矩阵与编码子代理 4 步流程</summary>

1. **探测适配器（`detect`）**：开启 `allowExecute` + `allowSubagent` 并重启后，调用 `{"action":"detect"}` 查看已安装的适配器与路径（`codex` / `claude` / `opencode` / `gemini` / `custom`）。
2. **派发任务（`spawn`）**：调用 `{"action":"spawn","agent":"codex","cwd":"my-repo","prompt":"...","isolateWorktree":true}`（或传 `"sandbox":true,"sandboxNetwork":"none","tests":"..."` 走零凭据沙箱支线）。
3. **回读验收（`read`）**：收到 `workspace.subagent` 唤醒后调用 `{"action":"read","id":"<subagentId>"}` 核对 `state`、`code`、文件变更与输出尾部。
4. **中止与清理（`cancel` / `cleanup`）**：确认无需保留后调用 `cleanup`（常规 worktree 会检查是否有未提交/未跟踪改动并保留有新提交的分支；沙箱支线也可通过 `workspace_job {"action":"discard","laneId":"..."}` 清理）。

| 目标 `cwd` 环境 | `isolateWorktree` 省略（自动） | `isolateWorktree: true` | `isolateWorktree: false` |
| --- | --- | --- | --- |
| **已有至少一次提交的 Git 仓库** | 从 `HEAD` 创建 `<jobsDir>/worktrees/<id>`（`cwd` 未提交进 `HEAD` 则报 `WORKSPACE_SUBAGENT_CWD_NOT_IN_HEAD`） | 同自动模式 | 直接在指定 `cwd` 运行并记录 `repo / base / branch` |
| **无 `HEAD` 提交的空 Git 仓库** | 报 `WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED` | 报 `WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED` | 直接在指定 `cwd` 运行 |
| **非 Git 目录（宿主已装 Git）** | 直接在指定 `cwd` 共享运行 | 报 `WORKSPACE_SUBAGENT_GIT_REQUIRED` | 直接在指定 `cwd` 共享运行 |
| **宿主未安装 Git** | 报 `WORKSPACE_SUBAGENT_GIT_REQUIRED` | 报 `WORKSPACE_SUBAGENT_GIT_REQUIRED` | 直接在指定 `cwd` 共享运行 |

</details>

---

## 4. AstrBot 跨宿主接入与管理员 `/wse` 审批流

针对 AstrBot `>= 4.30.0`，提供「极薄伴生管理插件」与「纯 MCP 直连」两种方式：

| 对比维度 | 方式 A：伴生插件 `astrbot_plugin_self_evolution_bridge`（推荐） | 方式 B：AstrBot WebUI 手动配置 `mcp_server.json` |
| --- | --- | --- |
| **接入步骤** | 放入 `data/plugins/astrbot_plugin_self_evolution_bridge/` 后发 `/wse register` | 手动写入 `mcpServers` JSON（见第 1 节） |
| **目录防呆** | 自动隔离 `workspaces/<name>` 与 `wse-data/<name>`，重叠或嵌套直接拒绝 | 需自行确保 `--root` 与 `--data-dir` 完全分离 |
| **运行态排障** | 聊天内发 `/wse status` 查 Node、强沙箱、`bwrap` 与 MCP 工具列表 | 登录宿主机执行 `cortico-wse sandbox probe` |
| **沙箱补丁审批** | 管理员聊天内发 `/wse lanes` → `/wse inspect` → `/wse approve` | 登录宿主机执行 `cortico-wse lane inspect/apply/discard` |

### 伴生插件管理员 `/wse` 审批全流程示例

> 所有 `/wse` 指令受 `@filter.permission_type(ADMIN)` 与 `event.is_admin()` 双重拦截；`lane apply` 绝不会出现在模型可见的 MCP 工具列表里。

1. **检查宿主环境与强沙箱**：
   ```text
   /wse status
   ```
   确认 `Node.js: v24.x (OK)`、`强沙箱可用: YES`（若 Linux 遇 AppArmor 限制，在插件设置 `bwrap_path` 后复查）。
2. **注册并热启 MCP 服务**：
   ```text
   /wse register
   # 或启用无网 OS 沙箱子代理档（5 工具：read/write/edit/job/subagent，仍关闭 workspace_run）
   /wse register sandbox-subagent
   ```
3. **模型在沙箱支线跑完测试后，管理员查看待审支线与变更细节**：
   ```text
   /wse lanes
   /wse inspect lane_a1b2c3d4
   ```
   输出会展示引擎、网络隔离（`network=none`）、`Rlimit: applied=True method=prlimit`、变更文件列表、完整 64 位 `BundleHash` 与可直接复制的审批指令。
4. **管理员核对无误后带 SHA-256 显式审批合入，并清理支线**：
   ```text
   /wse approve lane_a1b2c3d4 223980b036a37d9af6a3ac3dbd7670971a8d0bc6298ffb874b70ad1ecfcaab3d
   /wse discard lane_a1b2c3d4
   ```

---

## 5. 本地沉淀技能（`allowSkills`）实战

默认关闭（`allowSkills: false`），不写盘、不改提示词且**零新增工具**。具备 `read + write` 权限并开启后，首次启动会在 `<skillsDir>`（默认 `<root>/skills`）初始化 `SKILLS-GUIDE.md`、`_template/`、`_draft/`、`.gitignore` 与本地 Git 仓库（绝不覆盖已有文件）。

- **硬内核 / 软外壳拆分**：把确定性校验、排序与固定 JSON 输出（`--check` / `--selftest` / `--dry-run` / `--input`，退出码 `0/2/3`）下沉到纯 Node 24 `run.mjs`；把触发条件与语义裁量留在 `SKILL.md`；**禁止脚本直连其他 World 端口或底层目录**。
- **转正审批防注入（`requireSkillApproval`）**：公开部署建议同时开启 `requireSkillApproval: true`。仅在 `approved-skills.json` 中 `SKILL.md` 与声明 `entry` 脚本的 SHA-256 均校验通过的技能才会进入 1 KB 上限的 `workspace.skills` 索引；未审批（`pending_review`）或被篡改（`tampered`）技能会被拦截。

<details>
<summary>展开查看完整技能目录示例与 CLI 自测/回滚命令</summary>

```text
<skillsDir>/
  SKILLS-GUIDE.md
  _template/
  _draft/
  memory-handoff-audit/
    SKILL.md
    run.mjs
    fixtures/sample.json
```

```sh
node memory-handoff-audit/run.mjs --check
node memory-handoff-audit/run.mjs --selftest
# 坏输入返回 exit 2，缺失文件返回 exit 3；出错随时一键回滚：
git -C <skillsDir> revert --no-edit <bad-commit>
```

</details>

---

## 6. Linux AppArmor `CORTICO_WSE_BWRAP_PATH` 与 Windows 沙箱边界 / 排障

### 6.1 Linux AppArmor 与 `CORTICO_WSE_BWRAP_PATH`

- Ubuntu 23.10 / 24.04 等发行版默认启用 `kernel.apparmor_restrict_unprivileged_userns=1`，系统自带 `/usr/bin/bwrap` 常因缺少 userns 权限被内核拦截，`cortico-wse sandbox probe` 会诚实显示不可用。
- **免改代码适配方案**：若宿主机已通过 AppArmor profile 为指定路径的 `bwrap` 放行 userns，只需在运行进程的环境（或伴生插件配置 `bwrap_path`）中传入带外环境变量：
  ```sh
  export CORTICO_WSE_BWRAP_PATH=/usr/local/libexec/approved-bwrap
  ```
- **Fail-closed 约定**：`CORTICO_WSE_BWRAP_PATH` 必须是无空白、无控制字符、指向现存可执行文件的**绝对路径**；非法配置会直接失败报错，**绝不**静默回退到 `PATH` 中的其他 `bwrap`。
- 可选 `isolateScope: true`（或 `TINA_WORKSPACE_ISOLATE_SCOPE=1`）在 Linux 启用 `systemd-run --user --scope`；无 `systemd-run` 时仍由内置 `prlimit`/POSIX `ulimit` 施加 `rlimit` 硬限额。

### 6.2 Windows 运行与沙箱边界

- **沙箱边界诚实声明**：Windows 沙箱支线当前通过 Tier B-Win（`wsl-bwrap`，即 `wsl.exe --exec bwrap`）或 Tier A（Podman / Docker）提供强隔离；**原生 Windows AppContainer 隔离留待后续版本**。宿主机无可用强沙箱时默认报错拒启（`WORKSPACE_SANDBOX_UNAVAILABLE`），绝不假装强隔离。
- **宿主 Shell 与 `.cmd` / `.bat`**：`workspace_run` 的 `script` 模式优先使用 `pwsh.exe`，未找到时回退 Windows PowerShell 5.1（不支持 `&&`，多步请写 `cmd1; if ($?) { cmd2 }`）。`npm`、`npx`、`yarn`、`pnpm` 及 `*.cmd` / `*.bat` 不能直接走 `command` + `args`，请改用 `script` 模式。
- **远端客户端说明**：通过手机端或其他远端入口对话时，所有读写与命令均在**运行本 World / MCP 的宿主电脑**上执行；改关键配置前请留备份。

### 6.3 常见报错与排障速查

| 报错 / 现象 | 原因与处理 |
| --- | --- |
| `WORKSPACE_HARDLINK_DENIED` | 目标文件存在多个硬链接（`nlink > 1`），`workspace-write`、沙箱 `lane-runner` 与 `ApplyGate` 为防跨目录写别名已拦截；请解除硬链接或改用独立副本 |
| `WORKSPACE_DEPLOYMENT_PATH` | 命中部署/Memory 护栏（`.env`、`config.json`、`memory`、`providers`、`dataDir`、`packageDir`）；将工作文件置于 `root` 内，或仅在确需时于 Cortico 手动启用 `allowDeploymentAccess` 并重启 |
| `WORKSPACE_SANDBOX_UNAVAILABLE` | 宿主机未探测到可用 Podman / Docker / `bwrap` / `wsl-bwrap`；运行 `cortico-wse sandbox probe` 检查修复指引或配置 `CORTICO_WSE_BWRAP_PATH` |
| `WORKSPACE_LANE_HASH_MISMATCH` | 补丁 `bundleHash` 不匹配或产出在审查后发生变化（防 TOCTOU）；请重新运行 `lane inspect`（或 `/wse inspect`）核对文件与最新哈希 |
| `WORKSPACE_REVISION_CONFLICT` | 文件已被外部或前序步骤修改；不带 `offset` 重新 `workspace_read` 获取最新 `version` 后再改 |
| `WORKSPACE_UNBOUND_UNSAFE_ROOT` | `unbound` 模式拒绝以未隔离的 `config.json` 或 `packageDir` 作为可写 `root` 启动；请收敛 `root` 目录或保留部署护栏 |
| MCP 长任务触发超时 | 确保 `--max-wait-ms`（默认 `25000`）小于客户端超时（如 AstrBot `read_timeout_seconds`）；返回运行中 ID 后用 `workspace_job` 轮询 |

---

## 7. 安全策略深入与开源许可

- **完整威胁模型与验证基线**：详见 [SECURITY.md](SECURITY.md) 与内置模型操作手册 [skills/workspace/SKILL.md](skills/workspace/SKILL.md)。
- **隔离构建与自测验证命令**：
  ```sh
  # 1. 校验 describe.json 与 ENV_PROMPT.md 一致性（prepack 默认检查）
  node scripts/describe.mjs --check

  # 2. 构建并验证 public 与 unbound 双 Profile 隔离包
  node scripts/build-profiles.mjs --verify

  # 3. 运行全量回归测试（Linux 如需指定获准 bwrap 可传入环境变量）
  CORTICO_WSE_BWRAP_PATH=/path/to/approved-bwrap node --test
  ```
  > 跨平台正常跳过的用例：Linux 上跳过 `T-proc-4`（20000 字符 PowerShell 脚本）与 `batch shims`（Windows `.bat`/`.cmd`）；Windows 上跳过 `T-files-1`（POSIX 可执行权限位）与 `isolated cwd resolves inside the checkout of HEAD`（POSIX 目录软链接）。
- **开源许可**：遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 开源，详见 [LICENSE](LICENSE)。

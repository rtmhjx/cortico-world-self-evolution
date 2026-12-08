# 自我进化 · Self Evolution (`cortico-world-self-evolution`)

> **收起多余的零碎扩展，把注意力还给模型。**
>
> **一句话定位**：让普通桌宠长出手脚、走向 **Super Agent** 的零第三方依赖底座 World —— 面向 **Cortico / Coopanion**（兼容 World API 6 宿主，支持 Linux 与 Windows），基于 Node.js 24+，内置编译期双 Profile 策略内核与部署/Memory 读写护栏，提供独立工作区安全起步、版本校验原子写改、SQLite 锁持久化异步后台作业与完工自动唤醒、独立 Git worktree 与零凭据轻量沙箱支线（Podman / Docker / bwrap / WSL2 + 纯人工 `bundleHash` Apply Gate），以及可选本地沉淀技能（`allowSkills`）与审批防篡改，内置实战 [`skills/workspace/SKILL.md`](skills/workspace/SKILL.md)。

---

## 核心特性对比

| 维度 | 常见轻量文件 / Shell 插件 | `cortico-world-self-evolution` v2.6.0 |
| --- | --- | --- |
| **依赖体积** | 依赖大量打包器或原生插件，跨平台安装易卡在编译环节 | **零第三方 npm 依赖**，安装包直接加载 |
| **安全起步** | 默认直接放开宿主全局读写与命令执行，误操作风险高 | **默认 `workspace-write` 独立工作区（`<dataDir>/workspace`）+ 部署/Memory 读写护栏**，且默认关闭命令、子代理与本地沉淀技能 |
| **策略边界** | 安全逻辑散落且可被工作区配置覆盖 | 统一策略内核（`src/policy/`）+ 编译期上限 `MAX_PROFILE`，带外 Profile 信号不可从可写工作区提权 |
| **工具面密度** | 工具繁多、含顶层 `oneOf` 等复杂组合 Schema，拒收率高 | 默认 3 个文件工具（`read / write / edit`）；按需开启执行解锁 `run / job`（5 个），再开启编码子代理共 6 个；开启 `allowSkills` 零新增工具 |
| **能力沉淀** | 每次新会话重复手写脚本或口头提醒边界，易飘移 | 可选开启 `allowSkills`：本地 Git 管理「软外壳 `SKILL.md` + 纯 Node 24 硬内核 `run.mjs`」，支持 `requireSkillApproval` sha256 审批防注入 |
| **任务模型** | 同步阻塞超时或靠模型死循环空轮询烧光上下文 | 开启 `allowExecute` 后，`workspace_run` 超时或 `waitMs: 0` 自动转持久化后台作业（并发上限 8），preview/事件自动脱敏 |
| **外部 CLI 与沙箱支线** | 主对话干重活时聊天卡死，或工作区暴露凭据 | 可显式开启 `workspace_subagent` 调度编码 CLI（Git worktree），或传 `sandbox: true` 拉起零凭据沙箱支线（`lane-runner` + tracked 快照），仅经人工 CLI/WebUI 按 `bundleHash` 审批合入 |
| **编辑安全** | `sed` / 重定向易转义炸裂、丢失可执行权限或卡死 CRLF | `workspace_read` 返回 `version`；`workspace_write` / `workspace_edit` 原子替换（8 MiB 编辑上限）保留权限并自动兼容 CRLF |
| **中小模型适配** | 只丢工具定义，小模型高频踩引号、轮询、报错不知所措坑 | 内置含最小 JSON 示例与「报错 → 下一步」速查表的 [`skills/workspace/SKILL.md`](skills/workspace/SKILL.md) |

---

## 安全模型（请务必阅读）

1. **`workspace-write`（默认安全起步模式）**：默认启用。`root` 留空时默认使用 `<dataDir>/workspace`（无 `dataDir` 时才回退 `botDir`），并在启动时自动创建；显式配置的 `root` 必须已存在。所有文件工具（`workspace_read`、`workspace_write`、`workspace_edit`）及 `workspace_run` / `workspace_subagent` 的 `cwd` 参数，在解析软链接及 open 后二次校验后的真实路径均严格限制在 `root` 内；**且默认关闭 `allowExecute` 与 `allowSubagent`**。注意：**`workspace_run` 与编码子代理子进程没有 OS 沙箱隔离**，仍拥有宿主 OS 账户的完整权限；因此若要在 `workspace-write` 模式下手动开启 `allowExecute: true`，必须同时显式配置 `"unconfinedExecute": true` 确认知晓该边界，否则 `preflight` 会直接拒绝启动。
2. **`danger-full-access`（手动开启的完整工作区模式）**：需用户在 WebUI 或配置中**手动切换**。等同于运行宿主的**操作系统账户全部权限**，文件工具可读写该账户有权访问的任意路径；再按需开启 `allowExecute: true` 后，`workspace_run` 以该账户完整权限执行任意本机进程与网络访问，无 World 层审批弹窗。`permissions` 数组在此模式下同样生效，可用于收敛暴露的工具子集（如仅 `["read"]` 只读）。即使在此模式下，内建部署护栏与 `public` Profile 约束仍然生效（见下文）。
3. **部署与 Memory 护栏（`allowDeploymentAccess`，默认 `false`）**：文件工具与命令 `cwd` 默认**不可读写** Memory、`.env`、`config.json`、`providers`、会话数据目录与扩展代码目录（`<botDir>/memory`、`<botDir>/workspace`、`<botDir>/.env`、`<botDir>/config.json`、`<botDir>/providers`、`dataDir`、`packageDir`），命中时返回 `WORKSPACE_DEPLOYMENT_PATH`。当前 `root`、`packageDir` 内置手册 `skills/workspace/SKILL.md` 与 `<jobsDir>/worktrees` 在包含它们的受护根内保持可达（`packageDir` 其余文件默认受读写保护）；更深的受护根（例如 `memory`）仍然优先。该护栏在启动时定格，修改开关后需重启 World；`TINA_ALLOW_PROTECTED_WRITES` 不能解除它。仅在确需让模型管理部署文件时手动设 `allowDeploymentAccess: true`。
4. **编译期双 Profile 策略内核（`src/policy/`）**：
   - 公开包在构建期锁定 `MAX_PROFILE = 'public'`：任何配置或环境变量都**绝不能**升级到 `unbound`；且在 `public` 下，若 `root` 覆盖 `botDir` 会强制禁用 `execute`（每次 `workspace_run` / `workspace_job` / `workspace_subagent` 均实时重检策略）。
   - 自用包（`cortico-world-self-evolution-unbound`，`private: true`）通过 `node scripts/build-profiles.mjs` 构建，仅认宿主带外信号 `CORTICO_WSE_PROFILE=unbound` 或位于任何可写 `root` 之外的 `CORTICO_WSE_PROFILE_FILE` / `~/.config/cortico-wse/profile.json`；若检测到 `config.json` 或 `packageDir` 可写（落在 `root` 内或处于 `danger-full-access` 下）且未被护栏隔离，拒绝以 `unbound` 启动并抛出 `WORKSPACE_UNBOUND_UNSAFE_ROOT`。
5. **`protectedPaths` 只是文件工具护栏**：`protectedPaths`（会在启动时 `realpath` 规范化，防止通过软链接绕过）仅拦截 `workspace_write` 与 `workspace_edit` 对受保护目录的写入；**通过 `workspace_run` 或子代理执行的子进程不受 `protectedPaths` 约束**。`packageDir` 在独立于 `botDir` 与 `root` 时会自动加入该列表。
6. **子进程环境变量继承与脱敏**：子进程默认继承宿主进程环境变量（可能包含各类 API Key / Token），如需剥离敏感变量请配置 `envDenylist`。`preview`、事件正文及落盘的 `result.output` / `outputTail` 在持久化与推送前会按正则（`Bearer`/`sk-`/`ghp_`/`github_pat_`/`AKIA`/`ASIA`/`AIza`/`xox*`/JWT/PEM）及宿主 `.env` 敏感值（自动剥离未加引号的行内 `#` 注释）精确脱敏，作业记录文件以 `0o600` 权限落盘保留。
7. **存储与文件系统注意事项**：
   - **切勿将 `jobsDir` 放在 NFS / SMB 等网络文件系统上**：后台作业租约依赖 `node:sqlite` 的排他锁，网络盘上的文件锁不可靠。
   - **粗粒度时间戳文件系统**：在 SMB 或部分 NFS 上，若外部程序在毫秒/秒级时间窗内对文件做**同尺寸原地改写**，基于 `dev:ino:size:mtimeNs:ctimeNs` 的 `version` 可能无法检出变化。
8. **生命周期与中断**：当 World 停止或重载时，正在运行的后台作业与编码子代理会被终止并持久化为 `"interrupted"` 状态；下次启动时通过事件汇报结果，绝不自动重跑未知副作用的命令。

完整的威胁模型、默认边界与残余风险（环境继承、硬链接/ADS/TOCTOU、作业输出落盘、孤儿进程等）见 [SECURITY.md](SECURITY.md)。

---

## 安装与配置指南

### 环境要求
- **宿主版本**：Cortico World API 6（兼容 **Coopanion** 与标准 **Cortico** 宿主）
- **Node.js**：`>= 24`
- **支持平台**：`linux`、`win32`

### 安装方式
1. **扩展市场安装**：在 Cortico / Coopanion WebUI 的「扩展 → 扩展市场」中搜索 `cortico-world-self-evolution`（或「自我进化」/ `Self Evolution`），点击安装并重启进程后激活。
2. **命令行安装**（在宿主 `extensions/` 目录下执行）：

```sh
pnpm add cortico-world-self-evolution
```

### WebUI 可视化配置（免手改 JSON）

安装并加载后，进入 WebUI 左侧 **World → 自我进化**：
- **状态灯与徽标**显示工作区状态、当前模式（默认 `workspace-write`）、已启用工具数（默认 `3/6`，按需开启执行/子代理后变为 `5/6` 或 `6/6`）、子代理开关（默认关闭）、沉淀技能开关（默认关闭）与宿主 Shell。
- **模式与工具权限**：默认以 `workspace-write`（默认根 `<dataDir>/workspace`）安全起步，且默认关闭 `allowExecute`。需要完整宿主路径与命令执行时，在下拉框手动切换为 `danger-full-access` 并打开 `allowExecute`（或在 `workspace-write` 下同时勾选 `allowExecute` 与 `unconfinedExecute`）；也可用开关单独启停读取（`allowRead`）与写改（`allowWrite`）。`allowDeploymentAccess` 默认关闭，用于放开对 Memory、`.env`、配置与扩展代码的访问，修改后需重启。
- **异步编码子代理**：默认关闭；需先手动启用 `allowExecute`（搭配 `danger-full-access` 或 `unconfinedExecute: true`），再开启 `allowSubagent` 并配置白名单适配器、并发上限、默认超时与 `custom` 命令 JSON 数组，保存后重启生效。
- **本地沉淀技能**：默认关闭；具备 `allowRead` + `allowWrite` 即可开启 `allowSkills` 并自定义 `skillsDir`（默认 `<root>/skills`）与索引上限 `skillsIndexMax`（`1..32`，索引列表硬控 `<= 1 KB`）；公开部署推荐同时开启 `requireSkillApproval`，仅 `approved-skills.json` sha256 校验通过的技能进入提示词索引。
- **目录与执行参数**：使用原生目录选择器（`x-path`）挑选 `root` 与 `jobsDir`，以秒为单位调整同步等待上限（`maxWaitMs`），配置命令默认硬超时（`defaultTimeoutMs`）与后台静默无输出提醒阈值（`idleAlertMs`），或切换 `loginShell`。
- **环境提示词（`ENV_PROMPT.md`）**：激活后自动向模型 `ENVIRONMENT` 系统前缀注入「自我进化」工具清单、协作纪律与（完整模式下可见的）内置 `SKILL.md` 路径，支持在 WebUI 提示词页签预览与按部署覆盖编辑。

### `config.json` 配置示例

本 World 导出 ID 为 `workspace`。**最小安全起步配置**（默认 `workspace-write`，仅限 `<dataDir>/workspace` 读写，关闭命令与子代理）：

```json
{
  "worlds": {
    "workspace": {
      "enabled": true
    }
  }
}
```

如需**手动开启完整工作区、本机命令执行与异步编码子代理**：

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

### 配置项一览

| 配置项 | 类型与默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `boolean`（默认 `false`） | 是否启用本 World |
| `mode` | `"workspace-write"`（默认）或 `"danger-full-access"` | 文件工具路径范围策略；默认仅限自身工作区 `root` 内，手动切换 `danger-full-access` 解锁完整宿主工作区 |
| `allowRead` | `boolean`（默认 `true`） | WebUI 开关：是否启用 `workspace_read`（与 `permissions` 取交集） |
| `allowWrite` | `boolean`（默认 `true`） | WebUI 开关：是否启用 `workspace_write` / `workspace_edit`（与 `permissions` 取交集） |
| `allowExecute` | `boolean`（默认 `false`） | WebUI 开关：默认关闭；手动开启后启用 `workspace_run` / `workspace_job`（与 `permissions` 取交集；`workspace-write` 下需同时勾选 `unconfinedExecute`） |
| `allowSubagent` | `boolean`（默认 `false`） | 位于 WebUI「异步编码子代理」组；默认关闭，手动开启且需同时启用 `allowExecute`（及 `danger-full-access` 或 `unconfinedExecute: true`），保存后重启 World 生效 |
| `allowSkills` | `boolean`（默认 `false`） | 位于 WebUI「本地沉淀技能」组；默认关闭（零磁盘触碰、零提示词追加），开启需具备 `read` 与 `write` 权限（纯自然语言技能无需开启 `allowExecute`） |
| `skillsDir` | `string`（默认 `""`） | 本地技能目录绝对路径；留空默认 `<root>/skills`；`workspace-write` 模式下必须位于 `root` 内 |
| `skillsIndexMax` | `integer`（默认 `12`） | 注入环境提示词的技能索引条目上限（`1` ~ `32`，索引列表严格不超过 `1024` 字节） |
| `requireSkillApproval` | `boolean`（默认 `false`） | 公开部署推荐开启：开启后仅 `approved-skills.json` 中 `SKILL.md` 与声明的 `entry` 脚本 SHA-256 均一致的技能才进入提示词索引，未审批（`pending_review`）或内容被改（`tampered`）的技能将被拦截 |
| `subagentAllowedAgents` | `string` 或 `string[]`（默认包含全部 5 个适配器） | WebUI 填逗号分隔的名称，配置文件也接受字符串数组；`detect` 与 `spawn` 仅使用名单中的适配器，留空禁止全部 |
| `subagentMaxConcurrent` | `integer`（默认 `3`） | 每个作业目录可同时运行 1–16 个子代理，满额时拒绝新任务 |
| `subagentDefaultTimeoutMs` | `integer`（默认 `1800000`） | 从后台准备到 CLI 退出的超时，单次可传 `timeoutMs`，范围 100–2147483647 毫秒 |
| `subagentCustomCommand` | `string`（默认 `""`） | WebUI 填 JSON 数组文本（如 `["node","/path/to/agent.mjs"]`），首项是程序，后续每项为一个参数；留空停用 `custom` |
| `root` | `string`（默认 `""`） | 工作区根目录绝对路径；留空默认取 `<dataDir>/workspace`（无 `dataDir` 时取 `botDir`），并在启动时自动创建；显式配置时目录必须已存在 |
| `jobsDir` | `string`（默认 `""`） | 后台作业持久化目录绝对路径；留空默认取 `<dataDir>/workspace-jobs` |
| `maxWaitMs` | `integer`（默认 `600000`） | `workspace_run` 单次同步等待上限（`0` ~ `3600000` 毫秒，WebUI 按秒显示） |
| `defaultTimeoutMs` | `integer`（默认 `1800000`） | `workspace_run` 未传 `timeoutMs` 时的默认硬超时（`0` 关闭，非零范围 `100` ~ `2147483647` 毫秒，默认 30 分钟）；到期强杀进程树并推送 `timed-out` |
| `idleAlertMs` | `integer`（默认 `600000`） | 后台命令与编码子代理持续无新输出时的温和提醒阈值（`0` 关闭，非零范围 `100` ~ `2147483647` 毫秒，默认 10 分钟）；每次静默期仅推一次中性唤醒且绝不强杀进程 |
| `permissions` | `string[]`（默认 `["read", "write", "execute"]`） | 在两种 `mode` 下均生效，作为权限上限与 `allowRead` / `allowWrite` / `allowExecute` 取交集决定暴露的工具子集，用户仅凭 WebUI 开关即可按需解锁（旧版 `"network"` 已废弃，保留兼容忽略并告警） |
| `unconfinedExecute` | `boolean`（默认 `false`） | 当处于 `workspace-write` 模式且手动开启了 `allowExecute` 时，必须显式设为 `true` |
| `allowDeploymentAccess` | `boolean`（默认 `false`） | 是否允许文件工具与默认命令 `cwd` 访问部署与 Memory 路径（`<botDir>/memory`、`<botDir>/workspace`、`.env`、`config.json`、`providers`、`dataDir`、`packageDir`）；非布尔值会被拒绝，修改后需重启 World 生效 |
| `sandboxEngine` | `string`（默认 `"auto"`） | 沙箱支线引擎偏好（`auto`、`podman`、`docker`、`bwrap`、`wsl-bwrap`、`weak`）；`auto` 按 Tier A → Tier B 自动探测 |
| `allowWeakSandbox` | `boolean`（默认 `false`） | 默认关闭；显式开启后才允许在无 Podman/Docker/bwrap 时退化为 Tier C `weak-node-permission`（无网络隔离、禁用子进程，诚实标注 `isolation: "weak"`） |
| `laneTtlMs` | `integer`（默认 `3600000`） | 沙箱支线快照与产物自动回收 TTL（`10000`–`604800000` 毫秒，默认 1 小时）；启动时自动清理过期及孤儿支线 |
| `protectedPaths` | `string[]`（默认 `[]`） | 禁止文件工具写入/编辑的宿主机绝对路径列表（兼容旧环境变量 `TINA_PROTECTED_WRITE_PATHS` / `TINA_ALLOW_PROTECTED_WRITES`，环境变量已标记 deprecated） |
| `loginShell` | `boolean`（默认 `true`） | POSIX 下 `script` 模式是否使用 `-lc` 登录 Shell（设为 `false` 改用 `-c`） |
| `isolateScope` | `boolean`（可选，不在 `defaults()` 中） | Linux 下启用 `systemd-run --user --scope` 内存隔离（兼容 `TINA_WORKSPACE_ISOLATE_SCOPE=1`） |
| `envDenylist` | `string[]`（默认 `[]`） | 启动子进程前从环境变量中剔除的变量名列表 |

> **旧配置兼容说明**：v1 的 `search`、`download` 与 `permissions` 中的 `"network"` 在 v2 中仍可通过 `preflight` 校验并在启动时打印 `workspace.config` 废弃警告后忽略。若部署场景确需「禁止 `execute` 但允许受控白名单 HTTP 下载」，建议拆分为独立的专用下载 World 插件实现。

### 双 Profile 构建与验收

```sh
# 校验 describe.json 一致性（prepack 默认运行）
node scripts/describe.mjs --check

# 构建并验证 public 与 unbound 两套隔离包产物
node scripts/build-profiles.mjs --verify
```

### Windows 运行与测试说明

- **宿主 Shell 与命令模式**：Windows 下 `workspace_run` 的 `script` 模式优先选用 `PATH` 中的 `pwsh.exe`，未找到时回退系统 `powershell.exe`（Windows PowerShell 5.1）。执行前自动注入 UTF-8 输出编码与 `$ProgressPreference = 'SilentlyContinue'`，避免首次加载模块等进度记录以 CLIXML 污染输出；PowerShell 5.1 不支持 `&&`，多步串联请使用 `; if ($?) { ... }`。
- **`.cmd` / `.bat` 与包管理器**：在 Windows 上 `npm`、`npx`、`yarn`、`pnpm` 及 `*.cmd` / `*.bat` 不能通过 `command` + `args` 直接拉起（`spawn` 会报 `EINVAL` 并提示 `WORKSPACE_COMMAND_NOT_FOUND`），请改用 `script` 模式调用。
- **自测套件**：在包根目录执行 `node --test`（Linux 下如需禁用 systemd scope 探测可传 `TINA_WORKSPACE_ISOLATE_SCOPE=0 node --test`）。跨平台测试跳过说明：
  - Linux 上跳过 `T-proc-4`（20000 字符 PowerShell 临时脚本执行与清理）及 `test/subagents.test.mjs` 中的 `batch shims`（仅 Windows `.bat` / `.cmd` 验证）。
  - Windows 上跳过 `T-files-1`（POSIX 可执行权限位）及 `test/subagents.test.mjs` 中的 `isolated cwd resolves inside the checkout of HEAD`（POSIX 目录软链接用例）。
  - 受保护目录在 Windows 用 junction、在 Linux 用软链接实测。

---

## 工具与事件一览

| 工具 / 事件 | 说明 |
| --- | --- |
| `workspace_read` | 按 `limit`（默认 64 KiB，`4..262144`）分页读取 UTF-8 文件（返回 `text / version / nextOffset / complete`，`offset` 是字节位置，续页使用返回的 `nextOffset`；也可从任一完整字符的起始字节直接读，`version` 可选），或列出目录内容（子目录以 `/` 结尾；传 `version` 抛 `TypeError`） |
| `workspace_write` | 写入完整 UTF-8 文件：不传 `version` 时独占新建并自动创建父目录（已存在则报 `WORKSPACE_EXISTS`）；传 `version` 时校验版本并原子覆盖 |
| `workspace_edit` | 按 `version` 执行 `edits[]` 单处或多处精确替换（支持 CRLF 自动回退匹配，8 MiB 单文件大小上限，原子生效并保留原文件权限位） |
| `workspace_run` | 手动开启 `allowExecute` 后可用：以宿主 OS 账户权限执行 `script`（Linux Bash / Windows PowerShell）或 `command` + `args`；采集保留头 4 KB + 尾 12 KB，超时（默认 30 分钟硬超时兜底）或 `waitMs: 0` 转后台作业（并发上限 8） |
| `workspace_job` | 手动开启 `allowExecute` 后可用：对后台作业执行 `list` / `read` / `cancel`，或传入 `laneId` 对沙箱支线执行 `status` / `cancel` / `discard` |
| `workspace.job` 事件 | 后台作业结束后以 `flush` 触发唤醒原会话（事件摘要携带退出码与脱敏预览），并在静默无输出满 `idleAlertMs` 时发送中性仍在运行提醒（不强杀进程，且 `senderKey` 与完工事件隔离）；持久异常积压带保留数量与保留天数硬兜底清理 |
| `workspace_subagent` | 手动开启 `allowExecute` 与 `allowSubagent` 后可用：提供 `detect / spawn / list / read / cancel / cleanup`；传入 `sandbox: true` 时走零凭据沙箱支线（不直接修改宿主目录） |
| `workspace.subagent` 事件 | 每个编码任务或沙箱支线结束后通过持久化作业的 `flush` 通知唤醒主路，附任务 ID、适配器/支线信息、状态和可用的退出码；静默无输出满 `idleAlertMs` 时同样发送中性仍在运行提醒（不强杀进程，且不干扰最终完工唤醒） |

### 派发和验收编码任务

#### 最小 4 步流程
1. **探测适配器（`detect`）**：在 WebUI 开启 `allowExecute`（搭配 `danger-full-access` 或 `unconfinedExecute: true`）与 `allowSubagent` 并配置白名单后重启 World，调用 `{"action":"detect"}` 查看实际可用的适配器名称与本机路径。探测不启动 CLI，也不检查登录态；Codex、Claude Code、OpenCode、Gemini CLI 均走各自无头入口，认证与计费由本机 CLI 配置决定。
2. **派发任务（`spawn`）**：调用 `{"action":"spawn","agent":"codex","cwd":"my-repo","prompt":"修复日期解析并补回归测试","isolateWorktree":true}`。收到 `subagentId` / `jobId`（同一 UUID）即结束本轮，Git 检出与 CLI 执行均在后台完成。
3. **回读验收（`read`）**：收到 `workspace.subagent` 唤醒后调用 `{"action":"read","id":"<subagentId>"}`，检查 `state`、`code`、分支、文件变更与输出尾部，在交接目录验收成果。有 Git 基线时，交接还保存 `branch / base`、`headBranch / head`、相对启动提交的变更文件列表（含未跟踪文件，最多 100 项并附总计数 `changedFileCount`）与 `diffShortstat`；无基线或采集失败时相应字段为 `null`。共享目录模式下，摘要也会包含该目录中他人的改动。
4. **中止与清理（`cancel` / `cleanup`）**：需要中止时调用 `cancel` 并等待终态通知；验收并保存修改后调用 `{"action":"cleanup","id":"<subagentId>"}`。运行中、重启后进程状态未知、worktree 含未提交/未跟踪/忽略文件或目录属主校验不符时均拒绝删除。干净的临时 worktree 会被移除，有新提交的分支保留；worktree 清理后，任务交接摘要仍可在作业保留期内回读。

#### `isolateWorktree` 行为矩阵

| 目标 `cwd` 环境 | `isolateWorktree` 省略（自动） | `isolateWorktree: true` | `isolateWorktree: false` |
| --- | --- | --- | --- |
| **已有至少一次提交的 Git 仓库** | 从 `HEAD` 创建 `<jobsDir>/worktrees/<id>` 与 `workspace/subagent-<id>`（未提交改动不会带入；若 `cwd` 是未提交进 `HEAD` 的新建子目录则报错 `WORKSPACE_SUBAGENT_CWD_NOT_IN_HEAD`） | 同自动模式 | 直接在指定 `cwd` 运行并记录 `repo / base / branch` |
| **无 `HEAD` 提交的空 Git 仓库（仅 `git init`）** | 报错 `WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED` | 报错 `WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED` | 直接在指定 `cwd` 运行 |
| **非 Git 目录（宿主已装 Git）** | 直接在指定 `cwd` 共享运行 | 报错 `WORKSPACE_SUBAGENT_GIT_REQUIRED` | 直接在指定 `cwd` 共享运行 |
| **宿主未安装 Git** | 报错 `WORKSPACE_SUBAGENT_GIT_REQUIRED` | 报错 `WORKSPACE_SUBAGENT_GIT_REQUIRED` | 直接在指定 `cwd` 共享运行 |

#### 适配器与安全边界要点
- **协议与自定义适配器**：内置适配器通过标准输入发送完整任务。派发 OpenCode 时会探测本机 `run --help`（带短超时保护），支持 `--standalone` 时采用独立服务模式，1.x 旧版采用进程内 `run` 模式（[OpenCode CLI](https://opencode.ai/docs/cli/)）。`subagentCustomCommand` 可填 `["node","/absolute/path/to/agent.mjs"]` 从 stdin 读取任务，或在原生程序参数中放置单独一项 `"{prompt}"`；Windows 批处理（`.cmd` / `.bat`）仅支持 stdin 与不含 Shell 元字符的固定参数。扩展新协议时，在 `src/config.mjs` 登记名称并在 `src/runtime/subagent-adapters.mjs` 注册适配器描述符即可复用队列与交接体系。
- **权限边界与目录建议**：`subagentAllowedAgents` 仅约束 `workspace_subagent`，启用 `workspace_run` 仍可执行宿主命令；CLI 子进程使用宿主账户权限并受 `envDenylist` 约束。**worktree 只隔离文件范围，不隔离执行与网络**：子代理 CLI 仍在宿主账户下运行。建议将 `jobsDir` 置于源码仓库之外，避免共享工作区混入作业持久化文件。
- **跨平台进程树回收**：Windows 首次派发时在临时目录通过系统 .NET Framework 自带 `csc.exe` 编译进程管理器并在缓存失效时自动重编；每个任务独占一个 Windows Job Object，CLI 退出或取消时连带回收所有后代进程。Linux 则在 Leader 退出或任务取消时向进程组（及可选的 `systemd` user scope cgroup）发送 `SIGKILL`。

### 轻量沙箱支线（Sandbox Lanes，v2.5.0+）

为避免 `git worktree` 共享宿主 `.git/hooks` 与 `core.fsmonitor` 带来的宿主反杀风险，并保持 LLM 侧 **0 新增工具**，自 v2.5.0 起在现有 `workspace_subagent` / `workspace_job` 上提供轻量沙箱支线：

1. **分层引擎探测（`cortico-wse sandbox probe`）**：
   - **Tier A（Podman / Docker）**：优先 rootless Podman；使用 `--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --memory 1g --tmpfs /tmp:rw,noexec,nosuid,size=128m`，绝不挂载 `docker.sock`；若 Docker 用户处于 `docker` 组则明确告警 `dockerGroupEquivalentToRoot: true`。
   - **Tier B-Linux（`bwrap`）与 Tier B-Win（`wsl-bwrap`）**：通过真实 `--unshare-all --die-with-parent --clearenv` smoke probe 验证可用性，并内置进程 `rlimit` 限额（优先 `prlimit`，无则回退静态 POSIX `ulimit`，覆盖 `RLIMIT_CORE=0` / `CPU` / `FSIZE` / `NOFILE` / `NPROC`，将 `rlimitApplied` / `rlimitMethod` 写入 `evidence.json`）；若 Ubuntu AppArmor（`apparmor_restrict_unprivileged_userns=1`）阻断 userns，诚实报告不可用与修复指引（支持通过宿主带外 `CORTICO_WSE_BWRAP_PATH` 指向获准的 `bwrap` 可执行文件；Windows 原生 AppContainer 留待后续版本，当前使用 WSL2 + bwrap 或 Podman / Docker）。
   - **Tier C（`weak-node-permission`）**：无容器/bwrap 时默认拒绝（`WORKSPACE_SANDBOX_UNAVAILABLE`）；仅在显式开启 `allowWeakSandbox: true`（或测试传入 `allowWeakFallback: true`）时以 `node --permission --allow-fs-read=<lane> --allow-fs-write=<lane>`（禁用 `child_process`、零宿主 API Key）降级运行，且诚实标注 `isolation: "weak"`、`isTrueSandbox: false`。
2. **宿主留 LLM、沙箱跑零凭据 `lane-runner.mjs`**：通过 `createTrackedSnapshot()` 导出 tracked 文件到 `<dataDir>/lanes/<laneId>/work/`（校验父目录无软链逃逸）并克隆宿主机侧外部只读 `baseline.git`；打包补丁时通过临时干净 `GIT_DIR`（`core.hooksPath=/dev/null`、`core.fsmonitor=false`、`diff.external=false`、`--no-ext-diff --no-textconv`）彻底隔绝沙箱内 `.git/config` 篡改反杀；`lane-runner.mjs` 拒启泄露的各类密钥/Token（`sk-`/`ghp_`/`github_pat_`/`AKIA`/`ASIA`/`xox*`/`Bearer`）并逐段 `lstat` 拦截软链逃逸，通过 NDJSON over stdio 提供受限读写改跑能力。
3. **证据分层与纯人工 Apply Gate（`bin/cortico-wse.mjs`）**：产物目录 `<dataDir>/lanes/<laneId>/bundle/` 包含 `patch.diff`、`artifacts/`、`evidence.json`（严格区分可信的 `hostVerified` 与不可信的 `sandboxReported`）及确定性 `bundleHash`。**Apply 绝不暴露给 LLM 工具**，仅由人类通过 CLI 或宿主 API 绑定 `bundleHash` 合入：

```sh
# 实测宿主机沙箱引擎可用性与修复指引
node bin/cortico-wse.mjs sandbox probe

# 列出与审查沙箱支线证据（含 bundleHash 与 hostVerified/sandboxReported 分层）
node bin/cortico-wse.mjs lane list --data-dir <dataDir>
node bin/cortico-wse.mjs lane inspect <laneId> --data-dir <dataDir>

# 人工确认 bundleHash 后安全合入目标目录（静态拦截 .. / .git / symlink / 多硬链接 / +x 与防 TOCTOU）
node bin/cortico-wse.mjs lane apply <laneId> --approve-hash <bundleHash> --target <targetDir> --data-dir <dataDir>

# 丢弃无需保留的沙箱支线
node bin/cortico-wse.mjs lane discard <laneId> --data-dir <dataDir>
```

---

## 本地沉淀技能（`allowSkills`）

默认关闭（`allowSkills: false`），不创建目录、不写入文件、不向系统提示词追加内容，且不新增额外工具（`describe.tools` 仍为 6 个）。开启需具备 `read` + `write` 权限（纯自然语言技能无需开启 `allowExecute`）；首次启动自动在 `<skillsDir>`（默认 `<root>/skills`）种入 `SKILLS-GUIDE.md`、`_template/`、`_draft/`、`.gitignore` 并初始化本地 Git 仓库（绝不覆盖已有文件）。

### 1. 何时沉淀与「硬内核 / 软外壳」拆分法

优先沉淀同时满足三个条件的活：**跨会话高频出现**、**包含易出错的确定性计算或校验**、**需要反复向模型重申边界条件**。确定值得固化后，按「算术与校验下沉，语义与裁量上浮」拆为两层：

- **硬内核（`run.mjs`）**：纯 Node.js 24+ `node:` 内置模块实现，零第三方依赖。负责所有确定性处理（字段校验、时间差、比例统计、去重排序与固定 JSON 输出），统一支持 `--check`、`--selftest`、`--dry-run`、`--input <json-or-file>`；stdout 仅输出 `{ ok, result, artifacts, next? }`，退出码约定 `0` 成功、`2` 输入无效、`3` 环境或文件缺失。
- **软外壳（`SKILL.md`）**：头部 YAML frontmatter 声明 `name`、`description`、`platforms`、`requires`、`sideEffects`、`entry`；正文写清何时触发、如何从上游准备输入、模型在哪些节点自主裁量，以及缺少外部能力时的降级方案。
- **World 零依赖红线**：`run.mjs` 作为宿主机子进程运行时，**严禁直连其他 World 的本地端口或直接读写其 `dataDir` / 底层数据文件**。跨 World 协作仅在 `SKILL.md` 的 `requires` 软声明（如 `requires: [memory]`），由主循环调各自工具取数后通过 `--input` 传给脚本，无该 World 时按说明退化为本地导出 JSON 文件。

### 2. 完整生命周期节奏

1. **落草稿（`_draft/<name>/`）**：在得到用户认可后，参照 `_template/` 编写 `SKILL.md`、`run.mjs` 与 `fixtures/sample.json`。`_draft/` 不进提示词索引，也不计入 `skill-usage.json`。
2. **诚实自测**：依次实跑 `--check`、`--selftest`、`--dry-run`，并用正常输入（`0`）、坏输入（`2`）与缺文件（`3`）覆盖边界分支。
3. **二次复用**：用新的合成或真实数据再跑一次 `--input`，确认契约与裁量边界稳定。
4. **转正存档与人工审批（`requireSkillApproval`）**：移至 `<skillsDir>/<name>/` 顶层，重跑 `--selftest` 后在 `<skillsDir>` 执行 `git add && git commit`（首次提交需在本地仓库配置 `git config user.name` 与 `user.email`；宿主未安装 Git 时会静默跳过版本管理）。公开部署推荐同时开启 `requireSkillApproval: true`：仅在 `approved-skills.json` 中记录了与 `SKILL.md` 及声明的 `entry` 脚本 SHA-256 均一致的已审批技能才会被注入 `workspace.skills` 索引；未审批（`pending_review`）或任一文件被修改（`tampered`）的技能会被拦截，阻断模型通过写技能持久化注入提示词（转正前校验准则详见 [SECURITY.md](SECURITY.md#validation-before-promotion)）。
5. **出错才修与回滚**：平时不主动重构稳定技能；真报错时携带失败证据回 `_draft/` 修补并重跑自测；若提交引入回归，直接 `git revert` 一键恢复。

### 3. 实战演化范例：把记忆库高频巡检沉淀为两个通用技能

以下过程来自真实开启 `allowSkills` 的预发演练（示例数据已完全脱敏合成），演示如何把「长周期会话的记忆库日常维护」拆解并转正：

1. **痛点识别与分工**：
   - **主范例 `memory-handoff-audit`（会话交接前漏网线索与噪声体检）**：交接前常需检查未引用原话是否被心跳/定时/桥接消息挤占。硬内核按角色与噪声前缀确定性算出信噪比、挤占预警（噪声 `> 50%`）并按时间倒序输出未引用真人候选；软外壳把「哪条值得升格」留给模型裁量。
   - **对照范例 `memory-notes-hygiene`（备忘录与待观察便签一致性巡检）**：硬内核按 `nowIso`、`staleDays`、`maxChars` 确定性检出超期便签、缺来源引用 `refs` 的备忘、重名标题与超长条目并分级；软外壳规定由模型决定升格、补引或归档，无记忆 World 时退化为本地 JSON 清单。
2. **转正后的目录结构**：

```text
<skillsDir>/
  SKILLS-GUIDE.md
  _template/
  _draft/
  memory-handoff-audit/
    SKILL.md
    run.mjs
    fixtures/sample.json
  memory-notes-hygiene/
    SKILL.md
    run.mjs
    fixtures/sample.json
```

3. **软外壳头信息与输入契约（`memory-handoff-audit`）**：

```yaml
---
name: memory-handoff-audit
description: 统计会话原话信噪比并筛出未引用真人对话候选清单
platforms: [linux, win32, darwin]
requires: [memory]
sideEffects: none
entry: run.mjs
---
```

- `memory-handoff-audit` 输入：`{ items: [{ id, role, channel, text, createdAt, cited }], noisePrefixes?: string[] }`
- `memory-notes-hygiene` 输入：`{ nowIso, staleDays, maxChars?, notes: [{ id, kind, status, title, updatedAt, refs, chars }] }`

4. **CLI 全边界实测输出（脱敏合成样本）**：

```bash
# 以下示例默认 cwd 位于 <skillsDir>
# 环境检查（exit 0）
node memory-handoff-audit/run.mjs --check
# => {"ok":true,"result":{"node":"24.19.0","platform":"linux"},"artifacts":[]}

# 基于 fixtures/sample.json 自测（exit 0）
node memory-handoff-audit/run.mjs --selftest
# => {"ok":true,"result":{"total":7,"signalCount":3,"noiseCount":4,"signalRatio":0.4286,"noiseRatio":0.5714,"noiseCrowdingAlert":true,"candidateCount":2,...},"artifacts":[]}

# 边界校验：坏输入 exit 2，缺失文件 exit 3
node memory-handoff-audit/run.mjs --input '{"items":"bad"}'
# => {"ok":false,"result":null,"artifacts":[],"next":"input.items must be an array"}
node memory-handoff-audit/run.mjs --input ./missing.json
# => {"ok":false,"result":null,"artifacts":[],"next":"Missing input file: ENOENT..."}
```

5. **转正索引注入、计数排序与回滚闭环**：

移出 `_draft/` 并 `git commit` 后，运行器按当前平台与 `workspace_run` 实测使用频次自动注入系统提示词（开启执行权限时，可执行技能超过 30 天未用会自动移出索引，纯自然语言技能不会过期；索引列表硬控 `<= 1 KB`，未开启 `allowExecute` 时含 `entry` 技能自动追加 `[需执行权限]`）：

```text
可用技能索引：
- memory-handoff-audit: 统计会话原话信噪比并筛出未引用真人对话候选清单 [req:memory]
- memory-notes-hygiene: 巡检备忘录与待观察便签的过期、缺引用、重名与超长异常 [req:memory]
```

经 `workspace_run` 真实调用已转正技能后，`skill-usage.json` 自动累计命中次数并动态重排（`_draft/` 始终不计数）。若后续改动引入回归，直接在 `<skillsDir>` 回滚并复跑自测即可恢复基线：

```bash
git -C <skillsDir> revert --no-edit <bad-commit>
node <skillsDir>/memory-handoff-audit/run.mjs --selftest
```

---

## AstrBot / MCP Quick Start

`cortico-world-self-evolution` 内置零第三方依赖的标准 MCP stdio Server（`cortico-wse mcp`），可直接接入 AstrBot v4.30+ 等支持 stdio MCP 的宿主：

1. **纯读写改安全起步（3 工具）**：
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
2. **开启沙箱子代理档位**：在 `args` 追加 `--subagent --sandbox-only --sandbox-engine auto`（默认关闭 `workspace_run`，绝不暴露 `lane apply`；Linux AppArmor 宿主可通过 `env.CORTICO_WSE_BWRAP_PATH` 指向获准的 `bwrap` 绝对路径；已本机安装包时也可直接将 `command` 设为 `cortico-wse` 并去掉 `-y cortico-world-self-evolution`）。
3. **安全与审批**：`workspace-write` 模式下自动拦截多硬链接文件（`WORKSPACE_HARDLINK_DENIED`）与 `.env`/越界路径；`bwrap`/`wsl-bwrap` 沙箱内置 `rlimit` 硬限额；所有沙箱支线补丁必须由人工通过 `cortico-wse lane inspect` 与 `cortico-wse lane apply --approve-hash <bundleHash>`（或伴生插件 `/wse approve`）审核合入。

---

## 远端客户端说明

当你通过手机端（iOS / Android）或其他远端入口与 Bot 对话时，所有文件读写与命令均在**运行本 World 的宿主电脑**上执行；操作关键配置前请先留存备份。

---

## 开源许可

本项目遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 开源，详见 [LICENSE](LICENSE)。

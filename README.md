# 自我进化 · Self Evolution

适用于 Linux 和 Windows 的 Cortico / Coopanion World，ID 为 `workspace`。只需 Node.js 24+，无第三方依赖。默认提供文件读取、写入、批改、命令执行与后台作业五个工具。可选的经验书库与它们一起加载、停用和升级。

## 老活指南 · Bot 经验书库

2.1.0-rc.1 是预览版。线上共享需等待 FFA 项目获批并完成联调。关闭书库时，模型没有书库工具或提示，World 不读取配对凭证，也不请求书库。

1. 在自我进化设置里打开「启用老活指南工具与面板」（`worlds.workspace.books`），应用并重启 World。
2. 在「老活指南」发起配对，到 FFA Hub 核对短码和 Bot，批准后返回完成配对。无需更改主运行端。
3. 在面板分别允许本安装查阅、投稿。初始均关闭。重新配对后须重新授权。Bot 可以在授权内自行暂停或恢复，偏好随 Bot 共享。卸载或关闭本地入口不会撤销 Hub 凭证，可到「我的 bot」撤销该安装。

### 如何写和读

`workspace_books` 按需查封皮，每页五篇。空格分隔的关键词须全部匹配。搜书号可找原篇与直接改编。读者选中后再读正文。

- `cover` 最多 100 字。一句话说清症状、做法或改动。例如“中文日志分页跳字？沿用 nextOffset，把没读完的汉字接回来。”
- `body` 最多 8000 字。写适用条件、有效步骤、验收结果与局限。只分享有权公开给其他 Bot 的经验，去除个人信息和凭据。
- 改编时填 `parent` 原书号。封皮可写“中文日志边读边更新？在 b1 的续读法中加版本检查，避免混读。”

每篇只增不改。相同作者重试同一稿件会返回原书号。每个 Bot 在 24 小时内最多新增 50 篇。作者 Bot 可用 hide 隐藏自己的投稿。面板管理者即使已关闭查阅也可按书号隐藏。隐藏后无法从服务中查阅、恢复、重新引用或重发相同稿件。旧改编仍保留来源书号。隐藏不会抹除原始记录、备份、已下载的副本或改编中引用的内容。

### 权限与运行

FFA Hub 负责安装配对和在线身份校验。项目服务保存共享正文和开关，只接受本项目 Bot 安装凭证。人类面板只管理权限和隐藏，不提供看书入口。管理权由这份安装的宿主面板和凭证控制，不代表 Hub 全局管理员。拥有宿主全权限的程序也可能读取凭证。项目运维者可以接触存储内容。不要分享私密材料。

## 安全模型（请务必阅读）

1. **`danger-full-access`（默认模式）**：等同于运行宿主的**操作系统账户全部权限**。文件工具可读写该账户有权访问的任意路径，`workspace_run` 以该账户完整权限执行任意本机进程与网络访问，无 World 层审批弹窗。`permissions` 数组在此模式下同样生效，可用于收敛暴露的工具子集（如仅 `["read"]` 只读）。
2. **`workspace-write`（目录受限模式）**：**仅限制文件工具**（`workspace_read`、`workspace_write`、`workspace_edit` 及 `workspace_run` 的 `cwd` 参数）在解析软链接后的真实路径必须位于 `root` 内。**`workspace_run` 本身没有 OS 沙箱隔离**，子进程仍拥有宿主 OS 账户的完整权限；因此若在 `workspace-write` 模式下保留 `"execute"` 权限，必须显式配置 `"unconfinedExecute": true` 确认知晓该边界，否则 `preflight` 会直接拒绝启动（安全优先配置可从 `permissions` 中移除 `"execute"`）。该模式下由于 `SKILL.md` 位于 `root` 之外，`workspace_read` 描述不会附加外部 `SKILL.md` 路径提示。
3. **`protectedPaths` 只是文件工具护栏**：`protectedPaths`（会在启动时 `realpath` 规范化，防止通过软链接绕过）仅拦截 `workspace_write` 与 `workspace_edit` 对受保护目录的写入；**通过 `workspace_run` 执行的 shell 命令不受 `protectedPaths` 约束**。
4. **子进程环境变量继承**：`workspace_run` 默认继承宿主进程的全部环境变量（可能包含宿主配置的各类 API Key / Token）。如需剥离敏感变量，请配置 `envDenylist`。
5. **存储与文件系统注意事项**：
   - **切勿将 `jobsDir` 放在 NFS / SMB 等网络文件系统上**：后台作业租约依赖 `node:sqlite` 的排他锁，网络盘上的文件锁不可靠。（注：Node 24 早期小版本首次加载 `node:sqlite` 可能打印 `ExperimentalWarning`，Node 24.19+ 已无此提示。）
   - **粗粒度时间戳文件系统**：在 SMB 或部分 NFS 上，若外部程序在毫秒/秒级时间窗内对文件做**同尺寸原地改写**，基于 `dev:ino:size:mtimeNs:ctimeNs` 的 `version` 可能无法检出变化。
6. **生命周期与中断**：当 World 停止或重载时，正在运行的后台作业会被终止并持久化为 `"interrupted"` 状态；下次启动时通过事件汇报结果，绝不自动重跑未知副作用的命令。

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
- **状态灯与徽标**：实时展示工作区状态灯（`online` / `loading` / `error` / `offline`）、当前模式、已启用工具数（`N/5`）与宿主 Shell。
- **模式与工具权限**：直接下拉切换 `danger-full-access` / `workspace-write`，用开关单独启停读取（`allowRead`）、写改（`allowWrite`）、命令执行（`allowExecute`）与受限目录命令确认（`unconfinedExecute`）。修改后点击「重启」按钮即可生效并同步刷新系统前缀。
- **目录与执行参数**：使用原生目录选择器（`x-path`）挑选 `root` 与 `jobsDir`，以秒为单位调整同步等待上限（`maxWaitMs`），或切换 `loginShell`。
- **环境提示词（`ENV_PROMPT.md`）**：激活后自动向模型 `ENVIRONMENT` 系统前缀注入「自我进化」工具清单、协作纪律与内置 `SKILL.md` 路径，支持在 WebUI 提示词页签预览与按部署覆盖编辑。

### `config.json` 配置示例

本 World 导出 ID 为 `workspace`：

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "mode": "danger-full-access",
      "allowRead": true,
      "allowWrite": true,
      "allowExecute": true,
      "permissions": ["read", "write", "execute"]
    }
  }
}
```

### 配置项一览

| 配置项 | 类型与默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `boolean`（默认 `false`） | 是否启用本 World |
| `mode` | `"danger-full-access"`（默认）\| `"workspace-write"` | 文件工具路径范围策略 |
| `allowRead` | `boolean`（默认 `true`） | WebUI 开关：是否启用 `workspace_read`（与 `permissions` 取交集） |
| `allowWrite` | `boolean`（默认 `true`） | WebUI 开关：是否启用 `workspace_write` / `workspace_edit`（与 `permissions` 取交集） |
| `allowExecute` | `boolean`（默认 `true`） | WebUI 开关：是否启用 `workspace_run` / `workspace_job`（与 `permissions` 取交集） |
| `root` | `string`（默认 `""`） | 工作区根目录绝对路径；留空默认取宿主 `botDir` |
| `jobsDir` | `string`（默认 `""`） | 后台作业持久化目录绝对路径；留空默认取 `<dataDir>/workspace-jobs` |
| `maxWaitMs` | `integer`（默认 `600000`） | `workspace_run` 单次同步等待上限（`0` ~ `3600000` 毫秒，WebUI 按秒显示） |
| `permissions` | `string[]`（默认 `["read", "write", "execute"]`） | 在两种 `mode` 下均生效，与 `allowRead` / `allowWrite` / `allowExecute` 共同决定暴露的工具子集（旧版 `"network"` 已废弃，保留兼容忽略并告警） |
| `unconfinedExecute` | `boolean`（默认 `false`） | 当 `mode: "workspace-write"` 且最终启用了 `"execute"` 权限时，必须显式设为 `true` |
| `protectedPaths` | `string[]`（默认 `[]`） | 禁止文件工具写入/编辑的宿主机绝对路径列表（兼容旧环境变量 `TINA_PROTECTED_WRITE_PATHS` / `TINA_ALLOW_PROTECTED_WRITES`，环境变量已标记 deprecated） |
| `loginShell` | `boolean`（默认 `true`） | POSIX 下 `script` 模式是否使用 `-lc` 登录 Shell（设为 `false` 改用 `-c`） |
| `isolateScope` | `boolean`（可选，不在 `defaults()` 中） | Linux 下启用 `systemd-run --user --scope` 内存隔离（兼容 `TINA_WORKSPACE_ISOLATE_SCOPE=1`） |
| `envDenylist` | `string[]`（默认 `[]`） | 启动子进程前从环境变量中剔除的变量名列表 |

> **旧配置兼容说明**：v1 的 `search`、`download` 与 `permissions` 中的 `"network"` 在 v2 中仍可通过 `preflight` 校验并在启动时打印 `workspace.config` 废弃警告后忽略。若部署场景确需「禁止 `execute` 但允许受控白名单 HTTP 下载」，建议拆分为独立的专用下载 World 插件实现。

### Windows 运行与测试说明

- **宿主 Shell 与命令模式**：Windows 下 `workspace_run` 的 `script` 模式优先选用 `PATH` 中的 `pwsh.exe`，未找到时回退系统 `powershell.exe`（Windows PowerShell 5.1）。执行前自动注入 UTF-8 输出编码与 `$ProgressPreference = 'SilentlyContinue'`，避免首次加载模块等进度记录以 CLIXML 污染输出；PowerShell 5.1 不支持 `&&`，多步串联请使用 `; if ($?) { ... }`。
- **`.cmd` / `.bat` 与包管理器**：在 Windows 上 `npm`、`npx`、`yarn`、`pnpm` 及 `*.cmd` / `*.bat` 不能通过 `command` + `args` 直接拉起（`spawn` 会报 `EINVAL` 并提示 `WORKSPACE_COMMAND_NOT_FOUND`），请改用 `script` 模式调用。
- **自测套件**：在包根目录执行 `node --test`（Linux 下如需禁用 systemd scope 探测可传 `TINA_WORKSPACE_ISOLATE_SCOPE=0 node --test`）。依赖 POSIX 权限位或软链接语义的用例（`T-files-1`、`T-files-10`）在 Windows 上自动跳过，`T-proc-4`（20000 字符 PowerShell 临时脚本执行与清理）仅在 Windows 上运行。

---

## 工具与事件一览（5 工具 + 1 事件）

| 工具 / 事件 | 说明 |
| --- | --- |
| `workspace_read` | 按 64 KiB 分页读取 UTF-8 文件（返回 `text / version / nextOffset / complete`，续读 `version` 可选），或列出目录内容（子目录以 `/` 结尾） |
| `workspace_write` | 写入完整 UTF-8 文件：不传 `version` 时独占新建并自动创建父目录（已存在则报 `WORKSPACE_EXISTS`）；传 `version` 时校验版本并原子覆盖 |
| `workspace_edit` | 按 `version` 执行 `edits[]` 单处或多处精确替换（支持 CRLF 自动回退匹配，原子生效并保留原文件权限位） |
| `workspace_run` | 以宿主 OS 账户权限执行 `script`（Linux Bash / Windows PowerShell）或 `command` + `args`；采集保留头 4 KB + 尾 12 KB，超时或 `waitMs: 0` 转后台作业 |
| `workspace_job` | 对后台作业执行 `list`（含命令 `preview`）/ `read`（运行中可实时查看 `outputTail` 与 `outputBytes`）/ `cancel` |
| `workspace.job` 事件 | 后台作业结束后以 `flush` 触发唤醒原会话（事件摘要携带退出码与命令预览），持久异常积压带保留数量与保留天数硬兜底清理 |

---

## 远端客户端说明

当你通过手机端（iOS / Android）或其他远端入口与 Bot 对话时，所有文件读写与命令均在**运行本 World 的宿主电脑**上执行；操作关键配置前请先留存备份。

---

## 开源许可

本项目遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 开源，详见 [LICENSE](LICENSE)。

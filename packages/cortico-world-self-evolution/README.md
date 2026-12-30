# 自我进化 · 工具（cortico-world-self-evolution） (v4.1.0)

## Step 4 · 4.1.0

按当前宿主权限生成工具说明。检查后台命令时跟踪作业终态，保留前像用于回退。[独立 Step 4 建议](https://github.com/rtmhjx/cortico-world-step4-advisory)可按需安装，读取汇总结果，不修改工作区或执行发布。

**cortico-world-self-evolution 4.1.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.5 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

> 以顺手为第一原则的 Cortico 宿主机工作区 World（`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` 前像回滚 CLI）。
>
> Ergonomics-first host workspace World for Cortico (`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` preimage rollback CLI).

## 运行环境

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。文件和命令使用宿主账户权限。原 v2.x 沙箱版已迁至 [cortico-world-super-agent](https://github.com/rtmhjx/cortico-world-super-agent)。

- Linux / macOS 用 bash，缺少时回退到 sh。Windows 优先用 pwsh，其次为 powershell.exe，无需 Git Bash 或 WSL。`session: "shell"` 使用当前平台的解释器，Windows 下 `bash`、`sh` 也映射到 `powershell`。
- 普通命令可用 `command` 和 `args` 直接传参。Windows 路径可用 `C:/src/app.mjs:10-20` 或 JSON 字符串 `"C:\\src\\app.mjs#myFn"`。没有 `diff` 时，`wse diff` 使用内置 JS 实现。
- Linux 启用用户级 systemd 且 `useScope: true` 时，普通后台命令可跨宿主重载保活。其他平台正常关闭宿主时会取消本地后台作业。搜索和持久会话始终随宿主运行。
- Python 会话需要 Python 3，依次探测 `python3`、`python`、`py -3`。普通文件跳过语法检查时会说明原因。默认启用 `strictCritical`，关键文件只有通过校验才能写入。`exec` 设置的可执行位仅适用于 POSIX。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## 组件关系（必装 vs 可选）/ Ecosystem & Optional Components

1. **单独安装本包即可运行（必装核心）**：只需在主脑 Cortico 安装 `cortico-world-self-evolution`，无需其他 World 即可直接使用全套 6 个工作区工具与 `wse` 回滚 CLI。
2. **副事件流 World（可选，仅双脑/多脑派单需要）**：[`cortico-world-peer-stream`](https://www.npmjs.com/package/cortico-world-peer-stream) — 仅在需要「主脑 + 独立副事件流（Worker Stream）」并行派单与 `peer_report` 汇报时，安装到副脑 Cortico 实例上。
3. **Cortico Core 运行时补丁（可选，推荐）**：不打补丁也能在原版 Cortico 上正常运行本 World；若希望获得「>600 字纯文本回执折叠保留首行锚点」、「按工具放宽 `maxResultChars`（如 `workspace_read` 42KB）」、「传输完整性 `integrity` 透传」及「300s 截断明示提示」，可从完整仓库应用 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches) 中的补丁。
4. 可通过 `cortico-world-dynamic-operator` 的 `world_operator` 按需使用现有 World。已注册的能力可通过 `catalog` 查询。Cortico 扩展市场（[Pal-AI-Lab/cortico-extensions](https://github.com/Pal-AI-Lab/cortico-extensions)）和 npm 也可用于查找候选扩展。
5. 需要精简常驻包时，可用仓库的 `scripts/pack-workspace.mjs` 构建可选组合版。它沿用 `workspace` ID，与本包二选一。更多选择见[组件参考](./skills/full-stack-setup/SKILL.md)。

## 写入文件 / Writing files

`workspace_write` 的 `mode: "append"` 保留原文件的每个字节，在末尾写入提供的文本。换行也由调用者提供。工具参数使用 `text`。旧程序直接调用时也可单独使用 `content`。同时传入两个字段会在写入前报错。`mode: "replace"` 替换全文。旧的 `append` 布尔值仍有效，两个字段都省略时仍然替换。指令冲突时文件不变。配置了状态目录时，写入回执提供恢复编号。`wse undo <id>` 会先检查文件是否有新的变化。

Use `mode: "append"` to add the supplied text, including any desired line break, at the end of a file. `mode: "replace"` writes the full file. The old `append` boolean still works. Omitting both replaces the file. Conflicting values fail before writing. Use `text` for the body. Legacy callers of the function can pass `content` alone. Supplying both fields fails before writing.

## Highlights

- **6 core workspace tools** (Node.js ≥ 24 ESM, Cortico World API 6).
- **`N:hh|` line-hash anchors & `#symbol` slicing** for safe, low-token atomic edits (`workspace_read` + `workspace_edit`).
- **Background jobs**. With execution enabled, long runs and searches return a job ID after at most the configured wait (10 seconds by default). An explicit wait can shorten this time. Use `workspace_job` to keep waiting. The host can receive completion events for unattended jobs. Linux user systemd services can survive host reloads.
- **Persistent stateful REPL sessions** (`shell`, `powershell`, `python`, `node`, or named sessions) via `workspace_run.session` + `workspace_job(action:"input")`.
- **Syntax checks** across 13 code/config extensions. `wse changed` lists pending operations. `wse undo` checks the current contents before reverting. Use `--force` to discard later edits to a committed file.
- **Single-point `.env` secret redaction** on tool receipts and background notifications.
- **Optional operator bridge**. This package includes `world_operator` behind an explicit opt-in setting. The offline combined profile enables it by default.

## Install & Configure

```bash
npm install --save-exact cortico-world-self-evolution@4.1.0
```

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "root": "./workspace",
      "stateDir": "./wse-state",
      "defaultWaitSec": 10,
      "useScope": true
    }
  }
}
```

## 可选算子和按需复核

只安装本包即可得到一个 `workspace`。按原有权限，最多有六个工作区工具。`operator` 未配置、为空对象或 `enabled: false` 时不读取算子注册表，不启动子进程，也不增加模型工具。要启用第七个入口，请将下列字段合并到现有 `worlds.workspace`，保留工作目录、权限及其他设置，然后重启实例。

```json
{
  "operator": {
    "enabled": true,
    "registry": []
  }
}
```

先调用 `world_operator({"action":"catalog"})`。空目录可以查内置指南。只有注册了可信模块才能调用它的工具。命令执行权限和算子授权各自独立，子进程使用宿主账户权限。即使工作区设置为只读，也要单独审查可加载的代码。将 `operator.enabled` 设回 `false` 并重启即可关闭此入口。

**按需使用独立顾问**。在宿主扩展目录之外的本机目录中安装 `npm install --save-exact cortico-world-step4-advisory@4.1.0`。将下列示例中的目录换成实际位置，将对象加入上面的 `registry` 数组。相对路径从实例的 `botDir` 解析。顾问包继续单独分发，使用内置算子无需安装顾问。

```json
{
  "id": "step4",
  "modulePath": "/opt/optional-worlds/node_modules/cortico-world-step4-advisory/src/index.mjs",
  "toolNames": ["step4_advise"]
}
```

重启后向 `world_operator` 发出一次只读请求。`exec` 会在本次调用结束后释放自己的引用。查看 `output` 中的建议，设备预演不能证明已经执行。

```json
{
  "action": "exec",
  "id": "step4",
  "tool": "step4_advise",
  "args": {
    "op": "route",
    "events": [{"tool": "cua_act", "receipt": {"ok": true, "reason": "done", "dryRun": true}}]
  }
}
```

只需按需入口时，保持宿主的 `worlds.step4` 关闭。需要固定的宿主观察条件时直接配置独立顾问，动态子进程使用自己的配置。顾问不读取本机历史、不更改代码或自动上线。

**升级与回退**。保留现有 `world-operator` 独立版时关闭内置算子。切换到内置版前备份配置、锁文件和规则文件，停用并移除独立入口，将 `worlds.world-operator` 移入 `worlds.workspace.operator`。已有自定义环境提示时，核对工作区覆盖能否描述已启用的算子。保持一个 `workspace`，避免与离线组合包重复安装。回退时恢复原配置与包版本。兼容的独立部署方式和迁移工具见[组合包说明](https://github.com/rtmhjx/cortico-world-self-evolution/blob/main/scripts/workspace-profile/README.md)。

**English.** Install this package alone. Set `worlds.workspace.operator.enabled` to `true` and restart to expose `world_operator` alongside your permitted workspace tools. It defaults to off. Use only trusted local modules. Keep any standalone operator disabled when using this option. Static metadata shows the six standard tools. Check the live tool list after changing permissions.

Full Step 4 suite (including `cortico-world-peer-stream`, Cortico Core `runtime-patches/`, `evo`/`kit`/`dispatch` toolkit, and field experience notes): <https://github.com/rtmhjx/cortico-world-self-evolution>

## 3.5.5 更新要点

- **传输层伪造/损坏 URL 占位符拦截守卫**：新增 `src/io/wire-rewrite-guard.mjs` 并整合 `src/io/transport-guard.mjs` 去重检测，`workspace_run` 脚本与代码/配置类写入命中占位哨兵时 fail-fast（`WORKSPACE_INPUT_REWRITTEN`，`invalidUrlGuard` 默认 `true`）。
- **`workspace_job` `tail` 空输出提示**：作业仍在运行且日志为 `0B` 时追加提示，建议改用 `workspace_job(action="wait", id=...)` 等待完成。
- **`wse changed` 自动探测宿主 `stateDir`**：未传 `--state-dir` 时支持 `--config <path>`、`./wse-state`、`$CORTICO_HOME` 与向上查找最多 5 层 `config.json` / `home/companion/config.json` 的 `worlds.workspace.stateDir`（支持含 BOM 的 UTF-8 配置），并回显实际使用的 `stateDir` 与来源。
- **后台作业生命周期与旧 2.x 配置说明**：在启用执行时的环境提示与文档中说明 Windows/macOS 后台作业随主实例退出而结束（独立守护进程应使用 Linux systemd 或 Windows 计划任务 `schtasks`），并说明旧 2.x `allowSkills` 仅用于一次性迁移告警探测、`allowSubagent` 已在 3.x 移除。

## 工作区能力说明

系统提示和工具说明随读、写、执行授权以及 `withHash`、平台和等待设置变化。模型、供应商和网关名称不影响操作选择。操作流程由任务决定。`syntax` 是语法诊断，API 仍会核对文件版本、传输完整性和关键文件写入条件。

### World ID 撞名

`cortico-world-self-evolution`、`cortico-world-workspace-operator` 和 `cortico-world-super-agent` 共享 `workspace` ID。同一个宿主仅注册其中一个。配置变动前保留原值，换包后重启并确认工具列表和权限。宿主维护 `extensions/world-owners.json` 的归属记录。

### `workspace_run` 的等待、硬超时与后台作业生命周期

启用执行权限时，`defaultWaitSec` 是命令、会话、整组步骤和搜索的前台等待上限，初始值为 10 秒。`wait`（秒）和旧参数 `waitMs`（毫秒）可以缩短等待，设为 0 可立即返回后台任务编号。比如请求等待 60 秒，部署上限为 10 秒，任务仍在运行时会在 10 秒后转入后台，回执会说明实际限制。用 `workspace_job` 继续等待或查看输出。只读部署没有作业管理器，搜索仍直接返回结果。

硬超时由 `timeout` 决定，`0` 表示关闭。省略时读取 `defaultTimeoutSec`，未指定则本包不设额外硬超时。宿主仍可能有独立限制。多步运行中，单步非零退出后可继续，转到后台或用尽整批时间后剩余步骤不会自动启动。

在 Windows / macOS 上，后台与常驻 job 会随主实例退出而结束。Linux 启用用户级 systemd 且 `useScope: true` 时，由其托管的作业可跨宿主重载保活。独立守护进程可交给 Linux `systemd` 或 Windows 计划任务 `schtasks`。`workspace.job` 事件保留 `state` 和 `code`，增加 `phase` 与 `outcome`。仅有 `done` 无法判定退出成功。

### Windows 副实例（peer-stream）

桌面客户端窗口版不适合双开；副实例请用 headless 方式启动（`deploy/windows-worker.ps1` 或 `deploy/win-peer-keepalive/install-peer-worker-task.ps1` + `schtasks`），回调端可用 `deploy/callback-receiver.mjs`。默认 `callbackUrl` 是 `http://127.0.0.1:<主实例端口>/v1/messages`，主实例 core web 只有 `/api/*`，没有这条路由——没起 receiver 就会一直 `CALLBACK_REQUEST_FAILED`。

### 旧 2.x 配置项说明（`allowSkills` / `allowSubagent`）

- `allowSkills` 仅保留在 `src/config.mjs` 的 `V2_KEYS` 列表中，用于启动时一次性检测旧 2.x 配置并输出迁移提示，在 3.x 运行时不生效。
- `allowSubagent` 已在 3.x 中移除（本包内无引用）。原 2.x 沙箱版能力已迁至 `cortico-world-super-agent`。

### Git 自动提交失败告警归属（`core.persona`）

日志中出现的 `WARN core.persona: workspace 提交失败（文件已保存，本次修改未提交）` 及 `git add -A` 自动提交逻辑位于 **Cortico 宿主（`core.persona`）**，不在 `cortico-world-self-evolution` 插件包内。若宿主暂未透出 `stderr`，可排查工作区的 `.git/index.lock`、`safe.directory` 所有权配置以及被编辑器/杀毒软件占用的文件锁。

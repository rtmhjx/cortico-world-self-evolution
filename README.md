# Cortico Self Evolution · Step 1 + Step 2

本分支的新版组件使用 [AGPL-3.0-only 或另签商业许可](LICENSING.md)。下文 npm 安装命令固定在已发布的历史 MIT 版本。新版本与旧版的区别见[版本清单](licensing.json)。贡献者请阅读 [rtmhjx CLA](CLA.md)。

> **English Summary** — zero-dependency agent execution and dynamic tool-mounting workbench for **Cortico World API 6** (Node.js ≥ 24, Linux / macOS / Windows).
> - **Packages**: [`cortico-world-self-evolution@3.5.6-rc.0`](./packages/cortico-world-self-evolution/) (6 workspace tools, line-hash edits, 10s auto-background jobs, `wse` preimage rollback, invalid-URL input guard), [`cortico-world-peer-stream@3.5.4-rc.0`](./packages/cortico-world-peer-stream/) (loopback multi-worker delegation, artifact gate, `peer-cli` heartbeat alerts, Windows `schtasks` keepalive), [`cortico-world-dynamic-operator@0.2.0`](./packages/cortico-world-dynamic-operator/) (fixed `world_operator` bridge + 6 bundled ≤350-token experience cards).
> - **Install**: `npm install --save-exact cortico-world-self-evolution@3.5.5`
> - **Optional companions**: `npm install --save-exact cortico-world-peer-stream@3.5.3 cortico-world-dynamic-operator@0.2.0`
> - **Quick start**: Enable `"workspace": { "enabled": true }` in your Cortico instance config, reload, then run `workspace_read({"paths":["."]})` and `wse changed --limit 10` (auto-detects `stateDir` via `--config`, `$CORTICO_HOME`, or ancestor `config.json`).
> - **Distillation data**: [`docs/DISTILLATION-44K-REPORT.md`](./docs/DISTILLATION-44K-REPORT.md) summarizes 148 cached logs, 27,102 turns, and 44,581 tool calls (765 failures) behind the 6 built-in experience cards.
> - **Benchmarks (simulated KV cache)**: In a 5-turn, 2-mount simulation ([RFC](./docs/RFC-DYNAMIC-WORLD-OPERATOR.md)), Prefix KV Cache hit rate was `3.40%` with a dynamic tool table vs. `98.47%` with a fixed single entry; real hit rates depend on server-side caching.
> - **Offline replay (fixed rules)**: Across 25 fixed episodes with demo cards, rule hit rate rose `12.77% (6/47) → 100% (47/47)` and hard assertions `8.47% (5/59) → 100% (59/59)`; these measure rule coverage, not general model task success.
> - **Runtime safety**: Core packages have zero external runtime dependencies, no telemetry, and no outbound calls by default; `workspace_run` inherits host account permissions and network access. Optional Core patches live in [`runtime-patches/`](./runtime-patches/PATCHES.md).
> - **License & docs**: [AGPL-3.0-only or separate commercial terms](LICENSING.md) · Test per package with `npm test` · Field notes in [`docs/FIELD-EXPERIENCE.md`](./docs/FIELD-EXPERIENCE.md) · Early-stage active project (sandbox edition moved to [`cortico-world-super-agent`](https://github.com/rtmhjx/cortico-world-super-agent)).

先用六个工作区工具读文件、改代码和运行命令。需要并行执行时，把任务交给独立副事件流。需要临时工具时，用一个常驻入口 `world_operator` 挂载 World，在回执里取得对应的操作示例和经验卡。

三个包原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。仓库中的 Python 工具需要 Python ≥ 3.10。三个 npm 包的新增部分采用[双授权政策](LICENSING.md)，无第三方运行时依赖。

| 步骤 | 组件 | 安装位置与用途 |
|---|---|---|
| Step 1 必装 | [`cortico-world-self-evolution@3.5.6-rc.0`](./packages/cortico-world-self-evolution/) | 主实例。提供六个工具、`wse` 回滚命令、传输改写守卫和工作区图标。 |
| Step 1 可选 | [`cortico-world-peer-stream@3.5.4-rc.0`](./packages/cortico-world-peer-stream/) | 副实例。接收派单、纠偏和取消指令，含结单产物门禁、心跳失联告警、Windows `schtasks` 保活脚本并经 `peer_report` 回报。 |
| Step 2 可选 | [`cortico-world-dynamic-operator@0.2.0`](./packages/cortico-world-dynamic-operator/) | 需要动态工具的实例。提供一个入口、WebUI 规则与运行面板和 [6 张内置经验卡](./packages/cortico-world-dynamic-operator/experience-cards/)。 |
| Step 2 可选 | [`experience-distiller`](./toolkit/experience-distiller/) | 仓库内的离线脚本。从本地调用统计生成脱敏报告。使用内置卡无需运行它。 |

## 安装前先确认权限

工作区能以宿主账户的完整权限读写真实文件并执行命令。请使用专用低权限账户或隔离环境。工作目录只指定起点。子进程继承宿主权限，只加载可信 World。`wse undo` 可恢复有前像记录的文件，Shell 命令、网络请求等外部操作需要单独处理。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## Step 1 · 启用工作区

在主实例的 Cortico 扩展目录安装核心包。

```bash
npm install --save-exact cortico-world-self-evolution@3.5.5
```

将以下配置合并到实例配置中。先创建工作目录和独立状态目录，按实际位置调整路径。相对路径优先从宿主传入的 `botDir` 解析，其次是 `repoRoot`，两者均未提供时使用进程工作目录。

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

重新加载实例后，先用 `workspace_read({"paths":["."]})` 列出文件，再用 `workspace_search` 定位内容。读取目标行后，将返回的 `N:hh|` 行锚点交给 `workspace_edit`。新建文件用 `workspace_write`。支持 13 种扩展名的语法检查，缺少对应解释器或模块时跳过；默认开启 `invalidUrlGuard` 拦截明显损坏的传输占位符输入（文档扩展名放行）。

用 `workspace_run({"script":"node --version"})` 检查执行环境。`workspace_run` 和 `workspace_search` 默认等待 10 秒（10s），超时自动转后台。用 `workspace_job` 等待结果，或等完成通知（日志为空且仍在运行时，`tail` 会提示改用 `wait`）。Linux / macOS 默认使用 bash，Windows 使用 PowerShell。Linux 启用用户级 systemd 且 `useScope: true` 时，普通后台命令可跨宿主重载保活。Windows / macOS 上后台与常驻作业会随主实例退出而结束；独立守护进程请改用 Linux `systemd` 或 Windows 计划任务（`schtasks`）。

在 `workspace_run` 中运行 `wse changed --limit 10` 查看前像，使用 `wse diff <id>` 检查差异，确认后运行 `wse undo <id>` 恢复文件。`wse changed` 支持 `--config <path>`，并可按优先级自动探测 `$WSE_STATE_DIR`、`./preimage`、`./.wse-state`、`./wse-state`、`$CORTICO_COMPANION_DATA`、`$CORTICO_HOME` 及向上最多 5 层 `config.json`（兼容 UTF-8 BOM）。

### 可选的独立副事件流

在副实例的扩展目录运行以下命令。

```bash
npm install --save-exact cortico-world-peer-stream@3.5.3
```

按 [副实例配置示例](./packages/cortico-world-peer-stream/deploy/config.worker.example.json) 设置回环监听、回调地址及两端密钥。只绑定回环地址，密钥文件权限设为 `0600`。需要读写文件的副实例也要安装工作区包。用 [工具链](./toolkit/README.md) 中的 `dispatch status all` 检查状态，再派单。部署模板包含 `allowSelfPatch: false` 权限设置；Windows 11 独立保活脚本见 [`deploy/win-peer-keepalive/`](./packages/cortico-world-peer-stream/deploy/win-peer-keepalive/README-WINDOWS.md)。`peer-cli status` / `peers` 支持 `--stale-warn-sec` 与 `--stale-crit-sec` 心跳失联告警（默认 1h 黄警 / 24h 红警）。

## Step 2 · 按需挂载 World

在需要动态工具的实例扩展目录安装桥接包。

```bash
npm install --save-exact cortico-world-dynamic-operator@0.2.0
```

在 `worlds` 下添加 `"world-operator": {"enabled": true}`，重新加载实例，调用 `world_operator({"action":"catalog"})`。可在 WebUI 的「自我进化 · 经验包」面板扫描已安装的 World，或按 [桥接包示例](./packages/cortico-world-dynamic-operator/README.md) 手动注册。加入动态池后，再查目录，选择 ID 并按 `mount → call → unmount` 操作。单次调用可用 `exec`。

这套 **6 + 1** 配置保留六个核心工具和一个常驻算子入口。挂载期间 `system[0]` 与顶层 `tools[]` 保持不变。桥接提示词含目录索引，预算 ≤ 260 tok。匹配到的经验卡随挂载回执返回，单卡预算 ≤ 350 tok。子进程通过 JSON-RPC 2.0 通信，默认空闲 120 秒后回收。

### 数据与适用范围

- [蒸馏报告](./docs/DISTILLATION-44K-REPORT.md) 和 [汇总数据](./docs/distillation_stats.json) 覆盖 148 份缓存日志、27,102 轮、44,581 次调用，其中 765 次失败。六张卡涵盖文件编辑、命令与作业、任务委派、状态更新、浏览器与网络、操作验证。
- [架构 RFC](./docs/RFC-DYNAMIC-WORLD-OPERATOR.md) 模拟了 5 轮对话、2 次临时挂载。动态改动工具表时 Prefix KV Cache 命中率为 3.40%，固定入口时为 98.47%。实际命中率取决于服务端缓存策略。
- 演示中的 25 个固定情节离线回放比较了无卡与按需给卡。规则命中率从 12.77%（6/47）升至 100%（47/47），硬断言通过率从 8.47%（5/59）升至 100%（59/59）。这两项衡量固定规则覆盖，模型任务成功率需另行评估。回放使用演示版卡片，当前六张卡的估算值见 [索引](./packages/cortico-world-dynamic-operator/experience-cards/index.json)。

### 从自己的统计生成报告

在仓库根目录运行。将示例输入替换为本地 `evo stats` 缓存，可选传入 `--episodes` 指定派单记录。把原始日志、缓存和报告保存在公开仓库之外。

```bash
node toolkit/experience-distiller/distill_experience.mjs --cache ../data/.toolcalls-cache.json --out ../distilled
```

脚本输出 `distillation_stats.json` 和 `distillation_summary.md`。根据失败分布整理卡片，复核脱敏结果后再使用。

## 源码验证与配套资料

在仓库根目录执行 `node scripts/verify_all.mjs`，运行各包测试、打包预演、工具集、端到端测试和源码检查。需要 Node.js 24+、npm 和 Python 3.10+。加上 `--report` 可将 JSON 结果写到仓库外的文件。

`python3 -B scripts/privacy_audit.py --checkout` 检查源码工作区，排除根 Git 元数据并按文件摘要核对两个已审阅图标。省略 `--checkout` 时，按纯文本导出目录检查，不接受 Git 元数据或二进制图标。独立运行各包测试可使用以下命令。

```bash
cd packages/cortico-world-self-evolution && npm test
cd ../cortico-world-peer-stream && npm test
cd ../cortico-world-dynamic-operator && npm test
```

- [Core 补丁与回滚](./runtime-patches/PATCHES.md) 涵盖长回执折叠、工具输出上限、传输完整性和截断提示。按需应用，三个 World 可直接在原版 Core 上运行。
- [工程经验](./docs/FIELD-EXPERIENCE.md) 记录传输保真、行锚点编辑、后台作业与派单的实测结果。
- [工具链](./toolkit/) 包含 `evo` 统计、`kit` 技能注册、`dispatch` 派单和 `disk-audit` 只读磁盘巡检。
- 原 v2.x 沙箱分支已迁移至 [cortico-world-super-agent](https://github.com/rtmhjx/cortico-world-super-agent)。

[项目主页](https://github.com/rtmhjx/cortico-world-self-evolution) · [许可范围](./LICENSING.md)

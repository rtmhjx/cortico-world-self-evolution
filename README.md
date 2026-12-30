# Cortico Self Evolution · Step 4 · 4.1.0

本分支的新版组件使用 [AGPL-3.0-only 或另签商业许可](LICENSING.md)。下文命令锁定 4.1.0。此前按 MIT 发布的部分保留原许可。新版本与旧版的区别见[版本清单](licensing.json)。贡献者请阅读 [rtmhjx CLA](CLA.md)。

> **English Summary** — zero-dependency agent execution and dynamic tool-mounting workbench for **Cortico World API 6** (Node.js ≥ 24, Linux / macOS / Windows).
> - **Packages**: [`cortico-world-self-evolution@4.1.0`](./packages/cortico-world-self-evolution/) (6 workspace tools, line-hash edits, 10s auto-background jobs, `wse` preimage rollback, invalid-URL input guard), [`cortico-world-peer-stream@4.1.0`](./packages/cortico-world-peer-stream/) (loopback multi-worker delegation, artifact gate, `peer-cli` heartbeat alerts, Windows `schtasks` keepalive), [`cortico-world-dynamic-operator@4.1.0`](./packages/cortico-world-dynamic-operator/) (fixed `world_operator` bridge + 6 bundled ≤350-token experience cards).
> - **Install**: `npm install --save-exact cortico-world-self-evolution@4.1.0`
> - **Built-in operator**: Set `worlds.workspace.operator.enabled` to `true` and restart to add `world_operator` without installing another package. It defaults to off. Use one operator per instance.
> - **Optional standalone packages**: `npm install --save-exact cortico-world-peer-stream@4.1.0 cortico-world-dynamic-operator@4.1.0`
> - **Quick start**: Enable `"workspace": { "enabled": true }` in your Cortico instance config, reload, then run `workspace_read({"paths":["."]})` and `wse changed --limit 10` (auto-detects `stateDir` via `--config`, `$CORTICO_HOME`, or ancestor `config.json`).
> - **Distillation data**: [`docs/DISTILLATION-44K-REPORT.md`](./docs/DISTILLATION-44K-REPORT.md) summarizes 148 cached logs, 27,102 turns, and 44,581 tool calls (765 failures) behind the 6 built-in experience cards.
> - **Benchmarks (simulated KV cache)**: In a 5-turn, 2-mount simulation ([RFC](./docs/RFC-DYNAMIC-WORLD-OPERATOR.md)), Prefix KV Cache hit rate was `3.40%` with a dynamic tool table vs. `98.47%` with a fixed single entry; real hit rates depend on server-side caching.
> - **Offline replay (fixed rules)**: Across 25 fixed episodes with demo cards, rule hit rate rose `12.77% (6/47) → 100% (47/47)` and hard assertions `8.47% (5/59) → 100% (59/59)`; these measure rule coverage, not general model task success.
> - **Runtime safety**: Core packages have zero external runtime dependencies, no telemetry, and no outbound calls by default; `workspace_run` inherits host account permissions and network access. Optional Core patches live in [`runtime-patches/`](./runtime-patches/PATCHES.md).
> - **License & docs**: [AGPL-3.0-only or separate commercial terms](LICENSING.md) · Test per package with `npm test` · Field notes in [`docs/FIELD-EXPERIENCE.md`](./docs/FIELD-EXPERIENCE.md) · Early-stage active project (sandbox edition moved to [`cortico-world-super-agent`](https://github.com/rtmhjx/cortico-world-super-agent)).

[离线套件安装与回退](scripts/public-readme.md) · [组合包构建](scripts/workspace-profile/README.md) · [副流派单、等待与退修](packages/cortico-world-peer-stream/README.md)

工作区提供宿主文件与作业工具。`world_operator` 提供按需算子。`peer_report` 处理副实例收到的派单。三者可以独立安装，工作区和算子也可以合并为一个常驻 World。源码版的环境提示随可用能力变化，不按模型品牌分配操作流程。

三个包原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。仓库中的 Python 工具需要 Python ≥ 3.10。三个 npm 包的新增部分采用[双授权政策](LICENSING.md)，无第三方运行时依赖。

| 步骤 | 组件 | 安装位置与用途 |
|---|---|---|
| 工作区 | [`cortico-world-self-evolution@4.1.0`](./packages/cortico-world-self-evolution/) | 主实例。按权限提供六个工具、`wse` 回滚命令和传输改写守卫。内置按需算子默认关闭。 |
| Step 1 可选 | [`cortico-world-peer-stream@4.1.0`](./packages/cortico-world-peer-stream/) | 副实例。接收派单、纠偏和取消指令，含结单产物门禁、心跳失联告警、Windows `schtasks` 保活脚本并经 `peer_report` 回报。 |
| Step 2 可选 | [`cortico-world-dynamic-operator@4.1.0`](./packages/cortico-world-dynamic-operator/) | 需要动态工具的实例。提供一个入口、WebUI 规则与运行面板和 [6 张内置经验卡](./packages/cortico-world-dynamic-operator/experience-cards/)。 |
| Step 2 可选 | [`experience-distiller`](./toolkit/experience-distiller/) | 仓库内的离线脚本。从本地调用统计生成脱敏报告。使用内置卡无需运行它。 |

## 只装一个 npm 包

在 API 6 宿主的扩展目录中运行 `npm install --save-exact cortico-world-self-evolution@4.1.0`。默认挂载的能力由原工作区权限决定。需要按需调用其他 World 时，把以下配置合并到实例配置并重启。保留原有路径和权限。

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "operator": { "enabled": true, "registry": [] }
    }
  }
}
```

检查 `world_operator({"action":"catalog"})`。默认工作区六个工具，显式启用算子后共七个，仍为一个 `workspace`。空注册表中只有指南可读。仅注册审查过的代码，算子子进程拥有宿主账户权限。禁用 `operator.enabled` 并重启即可退回原工作区。使用独立算子时，保持内置入口关闭。

Step 4 顾问可以[通过算子按需调用](./packages/cortico-world-self-evolution/README.md#可选算子和按需复核)，也可以按下一节直接挂载。副流的派单与回调仍由独立实例承担。

## Step 4 · 从一次失败到下一次验证

工作区、按需算子与副流可独立安装。需要复盘时，在对应宿主的扩展目录安装[只读建议 World](https://github.com/rtmhjx/cortico-world-step4-advisory)。宿主须支持 World API 6，以下组件统一使用 Node.js 24 或更高版本。

```sh
npm install --save-exact cortico-world-step4-advisory@4.1.0
```

安装后在宿主配置中设置 `worlds.step4.enabled` 为 `true`，重启宿主并确认已挂载 `step4_advise`。

1. 从同一流中选择反复出现的真实问题。记录任务、构建和模型，分开保存派单回报、设备回执与用户目标的验收结果。
2. 用 `step4_advise` 的 `brief` 汇总线索、`route` 查下一步。预先固定假设、对照组、观察条件和撤回标准。一次只改变一个因素。
3. 在隔离副本复现，用 `measure` 复核。跨流、重叠、来源不明或只有演练的样本不能替正式任务投票。只读建议不会自动改代码、启用工具、修改记忆或发布。
4. 用 [Toolkit](toolkit/README.md) 记录试验与人工复核。换模型后单独验证。需要记忆、提示和编排时，见[组件与迁移](docs/STEP4.md)。

**Step 4 review.** Use the standalone `step4_advise` tool on scoped evidence. Keep trial runs separate from comparable tasks. Plan one change, measure its effect and review the outcome before retaining it. A worker's acknowledgement confirms receipt only. See [migration and verification](docs/STEP4.md).

## 兼容的离线组合包

在源码仓库执行 `node scripts/pack-workspace.mjs ./build/workspace-operator`，输出到新目录。构建会生成可供 WebUI 选择的本机目录与离线 `.tgz`。组合包沿用 `workspace` ID、六个工作区工具、`wse` 和一个 `world_operator`。独立的副实例可再装 `peer-stream`，其监听和回调身份仍分开。未配置算子时，六张经验卡是参考资料。

已有独立包的实例要替换旧包并核对原配置，避免重复注册同一 ID 或同名工具。操作步骤、转换命令、权限与回退见[组合包指南](./scripts/workspace-profile/README.md)。仅需工作区时原有单包仍可直接使用。组合包由源码构建，4.1.0 独立 npm 包已包含新版回执。

| 同等能力 | 独立安装 | 组合版 | 模型工具数 |
|---|---:|---:|---:|
| 工作区与算子 | 2 个 World | 1 个 World | 7 |
| 再加副流派单 | 3 个 World | 2 个 World | 8 |

数量只计算本仓库组件和默认权限。比较脚本分别报告实际环境段、工具定义大小与本机耗时，见[验证说明](./docs/WORKSPACE-PROFILE.md)。

需要连同电脑、手机和副流一起搬运时，按[离线套件指南](./docs/OFFLINE-KIT.md)组装和核验。默认安装一个工作区 World，其余组件在安装时选择。

## 安装前先确认权限

工作区能以宿主账户的完整权限读写真实文件并执行命令。请使用专用低权限账户或隔离环境。工作目录只指定起点。子进程继承宿主权限，只加载可信 World。`wse undo` 可恢复有前像记录的文件，Shell 命令、网络请求等外部操作需要单独处理。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## Step 1 · 启用工作区

在主实例的 Cortico 扩展目录安装核心包。

```bash
npm install --save-exact cortico-world-self-evolution@4.1.0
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

用 `workspace_run({"script":"node --version"})` 检查执行环境。启用执行权限后，`workspace_run` 和 `workspace_search` 前台最多等待 `defaultWaitSec` 秒（默认 10 秒），超时转后台。`wait` 只能缩短前台等待，设为 0 可立即转后台。用 `workspace_job` 等待结果，或等完成通知（日志为空且仍在运行时，`tail` 会提示改用 `wait`）。Linux / macOS 默认使用 bash，Windows 使用 PowerShell。Linux 启用用户级 systemd 且 `useScope: true` 时，普通后台命令可跨宿主重载保活。Windows / macOS 上后台与常驻作业会随主实例退出而结束；独立守护进程请改用 Linux `systemd` 或 Windows 计划任务（`schtasks`）。

在 `workspace_run` 中运行 `wse changed --limit 10` 查看前像，使用 `wse diff <id>` 检查差异，确认后运行 `wse undo <id>` 恢复文件。`wse changed` 支持 `--config <path>`，并可按优先级自动探测 `$WSE_STATE_DIR`、`./preimage`、`./.wse-state`、`./wse-state`、`$CORTICO_COMPANION_DATA`、`$CORTICO_HOME` 及向上最多 5 层 `config.json`（兼容 UTF-8 BOM）。

### 可选的独立副事件流

在副实例的扩展目录运行以下命令。

```bash
npm install --save-exact cortico-world-peer-stream@4.1.0
```

按 [副实例配置示例](./packages/cortico-world-peer-stream/deploy/config.worker.example.json) 设置回环监听、回调地址及两端密钥。只绑定回环地址，密钥文件权限设为 `0600`。需要读写文件的副实例也要安装工作区包。用 [工具链](./toolkit/README.md) 中的 `dispatch status all` 检查状态，再派单。部署模板包含 `allowSelfPatch: false` 权限设置；Windows 11 独立保活脚本见 [`deploy/win-peer-keepalive/`](./packages/cortico-world-peer-stream/deploy/win-peer-keepalive/README-WINDOWS.md)。`peer-cli status` / `peers` 支持 `--stale-warn-sec` 与 `--stale-crit-sec` 心跳失联告警（默认 1h 黄警 / 24h 红警）。

副流的 `status=done` 是自报状态，`phase=accepted` 与 `outcome=pending` 表示回调已经接收。`artifactCheck` 单独记录本地绝对路径的存在和非空检查结果。验收仍需核对任务约定的可观察结果。详见[副流回执](./packages/cortico-world-peer-stream/README.md)。

## Step 2 · 按需挂载 World

已有工作区 4.1.0 时可使用上文的内置入口。只需算子或保留原有独立部署时，在扩展目录安装以下桥接包，保持工作区内置算子关闭。

```bash
npm install --save-exact cortico-world-dynamic-operator@4.1.0
```

在 `worlds` 下添加 `"world-operator": {"enabled": true}`，重新加载实例，调用 `world_operator({"action":"catalog"})`。可在 WebUI 的「自我进化 · 经验包」面板扫描已安装的 World，或按 [桥接包示例](./packages/cortico-world-dynamic-operator/README.md) 手动注册。`mount` 可获得工具签名和引用，`call` 使用已挂载工具，`unmount` 释放一次引用。`exec` 可完成单次调用和引用释放。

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

内置算子的实现来自 `packages/cortico-world-dynamic-operator`。修改算子实现、WebUI、指南、许可或环境模板后，在 `packages/cortico-world-self-evolution` 中运行 `npm run sync:operator` 并核对生成文件。`npm run check:operator` 和 `prepack` 均会检查版本、许可和逐文件内容。离线合包直接复用这些文件。安装不需要网络下载额外的运行依赖。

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

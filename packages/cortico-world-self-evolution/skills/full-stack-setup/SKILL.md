---
name: full-stack-setup
description: 按需冷技能：把已挂载的单包 cortico-world-self-evolution 按步配齐成 Step 1–3 完整版自我进化全家桶（6 包地图、跨平台装配自检、中/弱模型适配清单与高频排障）。
---

# 完整版自我进化 · 全家桶配齐指南（full-stack-setup）

> 按需冷读：只在用户要求配齐完整版自我进化时才读本文，读完照做即可，不需要每轮预读。

## 0. 什么时候读本指南

- 当用户说「配齐完整版自我进化」「上蜂群 / 多流」「热加载」「自我记忆与反思」「把 Step 1–3 装全」时读本指南。
- 只问单个工作区工具怎么用 → 读 `skills/workspace/SKILL.md`；只查报错 → 直接看第 4 节。
- 前提：当前实例已挂载 `cortico-world-self-evolution`（Step 1，即下面这块地基）。本文里的「你」都是已经装了单包的 bot。

## 0.5 默认原则：重工程先找现成 World，别急着手搓

- 碰到重工程（补齐一大块能力、接一类外部服务、要动工具面）时**先别从零写**：先去 **Cortico 扩展市场**（`Pal-AI-Lab/cortico-extensions` 的 `catalog.json`，字段 `schema` / `sticky` / `packages`）或 **npm**（`npm search cortico-world`）搜现成 World。
- 挑包只看三件事：① 能力覆盖（能不能顶上、还缺哪块）② 风险标签（`sticky` 里的 `sensitive-data` / `injection-risk` / `unsafe` 与它要的宿主权限）③ 是否还活着（`version` / `published` / `deprecated`）。
- 能用就优先：用 `cortico-world-dynamic-operator@0.2.0` 的 `world_operator` 按需热挂载（空闲自动卸载，不必常驻），或者把它的源码拆开复用（拆解复用比从零手搓省得多）。热挂前先确认来源与许可证。
- 只有「确实找不到」「评估后不划算或不合规」「要自己改」才从零手搓——动手前把查过什么、为什么不用交代清楚。

## 1. 全家桶 6 包地图（按需分步装，不必一口吃成胖子）

| 步骤 | 包 | 一句话定位 | 装在哪 | 入口 / CLI |
|---|---|---|---|---|
| Step 1（已装） | `cortico-world-self-evolution` | 宿主机工作区 6 工具 + `wse` 前像回滚 | 当前实例 | `workspace_read/edit/write/search/run/job`、`wse` |
| Step 2 | `cortico-world-peer-stream` | 副事件流回环桥（主脑派单、副流汇报） | 副实例 | `peer-cli`、`peer_report` 工具 |
| Step 3 | `cortico-world-dynamic-operator`（`@0.2.0`，旧称 `cortico-world-hot-change`） | 单入口按需热挂载外部 World | 主实例 | `world_operator` 工具 |
| Step 3 | `cortico-self-mem` | Git + SQLite WAL/FTS5 记忆引擎 | 主实例 | `mem_*` 工具、`self-mem` CLI |
| Step 3 | `cortico-self-evo` | 亚 2ms 反射路由 + 进化账本自动回滚 + 脱敏审计 | 主实例 | `self-evo` CLI |
| Step 3 | `cortico-swarm-cli` | 跨平台蜂群脚手架（init / up / status / board / down） | 任意 | `cortico-swarm` CLI |

### Step 1 · 已装：`cortico-world-self-evolution`

- 6 个宿主机工作区工具：`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job`。
- `wse` 前像回滚：`wse changed` 列出待确认变更、`wse diff` 看差异、`wse undo` 原子恢复。
- 这一步不用再装；后文所有命令都以「当前实例已经能调用 `workspace_run`」为前提。

### Step 2 · 多脑并发与编码子代理调度

1. **`cortico-world-peer-stream`** —— 副事件流回环桥：
   - 主脑经 `127.0.0.1` 向独立副事件流派单（`dispatch`）、插话纠偏（`steer`）、取消（`cancel`）、查状态（`status`）；派单是非阻塞的，主脑不用等副流跑完。
   - 副流通过 `peer_report` 汇报进度 / 需拍板 / 完工 / 失败 / 受阻，并用四元组提交栅栏（`assignmentRev`、`epoch`、`hop`、`reportSeq`）挡住旧 ACK 串台。
   - 副流模板强制 `allowSelfPatch: false`，并把单次唤醒轮次锁在 `{ soft: 24, hard: 30 }`（`deploy/` 里模板已写好）。
   - 静态 `ENV_PROMPT.md` 保 KV 前缀缓存；动态 task / hop / epoch 只在瞬态尾帧出现。
   - 内置 `peer-cli`（`status | peers | dispatch | steer | cancel | wait | report`）与部署模板 `deploy/`。
2. **可选 · 外部 Coding Agent CLI 作为子代理**：
   - 诸如 Codex / OpenCode / Claude Code 这类终端 Coding CLI，可以由主脑用 `workspace_run` 在后台拉起，去干多文件改造、构建、长测试这类重活；它们不是 Cortico World，也不占顶层工具位。
   - 分工：主脑派单并写清验收标准 → 子代理执行 → 主脑复核 diff、跑测试、决定合并或打回。别把「子代理说完成了」当成验收。

### Step 3 · 按需热加载 + 记忆与反射闭环

- **`cortico-world-dynamic-operator`（`@0.2.0`）**：顶层只常驻一个 `world_operator` 工具，按需 `catalog / mount / call / exec / unmount / status` 挂载低频外部 World；空闲 TTL 默认 120 秒（可按 World 单独设 `ttlMs`）。规则在 WebUI「自我进化 · 经验包」面板或 `dynamic-operator-rules.json` 里改，保存即热生效，不用重启。
- **`cortico-self-mem`**：Git + SQLite WAL/FTS5 陈述性记忆引擎 —— L0 原话底库、L1..Ln 笔记与便签、按窗口账本、常驻 `SELF.md` 画布；CLI 有 `self-mem search / recall / timeline / bench / serve`，HTTP 服务默认只绑 `127.0.0.1`（`SELF_MEM_*` 环境变量配置）。
- **`cortico-self-evo`**：程序性反射核 —— 精准门控 + 冷却预算 + 亚 2ms（p95 < 2.0ms）的确定性反射路由；`EvoLedger` 先预注册假设、基线快照哈希与回滚阈值，经反事实 `compare` 达标才 `accepted`，任一指标回归即自动回滚并标 `rolled_back`；`self-evo audit` 一条命令出脱敏诊断 Markdown / JSON（自动剥目录与敏感参数）。
- **`cortico-swarm-cli`**：跨平台蜂群脚手架 —— `cortico-swarm init / doctor / up / status / dispatch / worktree / board / down`；默认只绑 `127.0.0.1`，默认并发上限 3 节点（1 主脑 + 2 副流），令牌随机 32 字节 hex 写入 `.secrets/`（POSIX 0600）。

#### 可选运行时增强：`runtime-patches/`

针对 `cortico@0.2.21`（兼容 `0.2.19+` 基线）的增强补丁与设计文档：**不打补丁也能跑，打了体验更顺**（回执折叠保留首行锚点、放宽工具级 `maxResultChars`、透传 `integrity`、截断显式提示，以及动态重载前缀设计说明）。

| 顺序 | 文件 | 作用 |
|---|---|---|
| 1 | `01-host-synergy.patch` | 长回执折叠时保留 160 字符首行锚点；放宽 `LARGE_RESULT_WARN_CHARS = 16_000` 并尊重工具级 `maxResultChars`；向工具上下文透传 `integrity`（`clean` / `resynced`） |
| 2 | `02-incomplete-truncation-hint.patch` | 上游流 `status === 'incomplete'` 截断时，给最后一条已执行工具回执追加显式截断提示（JSON 用 `_cortico_round_hint` 保持合法） |
| 3 | `03-dynamic-reload-prefix-design.md` | 设计说明（非 `.patch`）：`POST /api/session/reload-prefix` + `MainLoop.reloadSystemPrefix()` 原地热刷新系统前缀，无需重启或清空会话历史 |

> 注：`03-self-evo-request-tail-hook.patch` 不在本仓 `runtime-patches/` 内（仅存于独立配套仓/历史参考）；本仓实际可应用的补丁为 `01-host-synergy.patch` 与 `02-incomplete-truncation-hint.patch`，详见 [`runtime-patches/PATCHES.md`](https://github.com/rtmhjx/cortico-world-self-evolution/blob/main/runtime-patches/PATCHES.md)。

```bash
# 应用顺序固定 01 -> 02
git apply runtime-patches/01-host-synergy.patch
git apply runtime-patches/02-incomplete-truncation-hint.patch

# 回滚严格逆序 02 -> 01
git apply -R runtime-patches/02-incomplete-truncation-hint.patch
git apply -R runtime-patches/01-host-synergy.patch

# 没有 git 时先干跑再打补丁（回滚加 -R）：
patch -p1 --batch --fuzz=0 --dry-run < runtime-patches/01-host-synergy.patch
patch -p1 --batch --fuzz=0 < runtime-patches/01-host-synergy.patch
```

## 2. 跨平台（Linux / macOS / Windows）标准装配与自检流程

### 2.1 前置核查

```bash
node --version     # 必须 >= 24.0.0（用到内置 node:sqlite、原生 ESM、node:test）
git --version      # worktree 隔离、补丁与记忆版本历史都要用
python3 --version  # 可选：只有个别附带的 Python 工具脚本用得到
```

- 6 个包全部零第三方运行时依赖，`npm install` 只装它们本身。
- 所有 HTTP 控制面只绑 `127.0.0.1`（含 `::1` / `localhost`）；不要把端口改成 `0.0.0.0` 或公网地址，`peer-stream` 与 `cortico-swarm` 会直接拒绝。

### 2.2 安装入口（二选一）

```bash
# A. npm 安装（各包装进对应实例的 extensions/ 目录）
npm install --save-exact cortico-world-self-evolution@3.5.5
npm install --save-exact cortico-world-peer-stream
npm install --save-exact cortico-world-dynamic-operator@0.2.0
npm install --save-exact cortico-self-mem
npm install --save-exact cortico-self-evo
npm install --save-exact cortico-swarm-cli

# B. 克隆仓库（要跑离线 Demo、看 deploy 模板与 runtime-patches 时用）
git clone https://github.com/rtmhjx/cortico-swarm
git clone https://github.com/rtmhjx/cortico-world-self-evolution
cd cortico-swarm && npm run demo
# 5 分钟零外网离线闭环：1 主脑 + 2 副流并发派单、独立 worktree 编辑、
# wse undo 回滚、self-evo audit、down 后 orphans=0
```

先跑 Demo 验通再改生产配置：Demo 全程离线、只绑回环，不需要任何 API Key。

### 2.3 分步接入与每步必跑的确定性验收

- **Step 1（本包）**
  - 配置 `worlds.workspace`：`enabled: true`、`root`、`stateDir`、`defaultWaitSec: 10`、`useScope: true`（Linux 用户级 systemd 下后台作业可跨宿主重载保活）。
  - 验收：`node scripts/describe.mjs --check` → `npm test` → `workspace_read` 读一个文件 → 改一下 → `wse changed` 应列出该 preimage 记录。
- **Step 2（peer-stream，装副实例）**
  - 在副实例 `extensions/` 安装本包，配置 `worlds.peer-stream`：`enabled: true`、`host: "127.0.0.1"`、`port`、`tokenSecret`（或 `tokenFile`）、`callbackUrl`、`callbackTokenSecret`、`callbackTimeoutMs`。
  - 入站令牌必须非空：没配置时会自动生成 `<dataDir>/peer-stream.token`（POSIX 0600），后续启动复用。
  - 验收：`peer-cli status --token-file <dataDir>/peer-stream.token --compact` 能读到副流状态；主脑派一单 smoke 任务，收到 `peer_report` 回执。
  - 回调探活：主脑侧要确实能收回调（Windows headless 副实例见第 4 节 `callback-receiver`）。
- **Step 3（按需装）**
  - `dynamic-operator`：装好后在 WebUI「自我进化 · 经验包」立三条规矩（留 System 的白名单、动态池、空闲 TTL），再把对应 World 的常驻开关关掉；验收：`world_operator {action:"catalog"}` 能看到条目，`{action:"exec","id":"...","tool":"..."}` 一次跑通，`status` 可见活跃挂载、剩余空闲秒数与引用计数。
  - `self-mem`：`node bin/self-mem.mjs doctor --json` → `self-mem bench --json` → `self-mem search --dir <dataDir> --query "..." --scope all`。
  - `self-evo`：`self-evo lint` → `self-evo observe --demo` → `self-evo audit --input <diagnostics.json> --out ./audit-report.md`（报告已自动脱敏）。
  - `cortico-swarm-cli`：`cortico-swarm init --dir ./my-swarm` → `doctor --dir ./my-swarm --json` → `up --dir ./my-swarm --mode mock --json` → `status --dir ./my-swarm --json` → `down --dir ./my-swarm --json`（`orphans=0`）。看板用 `cortico-swarm board --dir ./my-swarm --host 127.0.0.1 --port <port>`，只读，非 GET / HEAD 一律 405。

### 2.4 Windows / macOS 注意

- Windows 优先 `pwsh`（PowerShell 7+），其次 `powershell.exe`；这两种 `workspace_run` 都会自动避免 `detached` 导致的空回执。
- 常驻服务不要靠 `workspace_run` 的 job 撑着（30 分钟硬超时，见 3.2）：Linux 用 `systemd --user`，Windows 用 `schtasks`（`peer-stream` 的 `deploy/windows-worker.ps1` 可直接用）。
- Windows 副实例不要开第二个桌面客户端窗口，用 headless + `schtasks` 起，并配 `deploy/callback-receiver.mjs`。

## 3. 中/弱模型与国产模型（DeepSeek / MiniMax / Qwen / 本地模型）实跑适配清单（来自真实生产日志）

### 3.1 思考 token 与上下文预算

- DeepSeek 这类推理模型的思维链实测可占输出 token 的 55%–61%；部分接口要求把 `reasoning_text` 明文回灌进历史消息，**关掉历史思考可能直接 400**。
- 不要盲目强关历史思考字段。按模型上下文上限把上下文交接阈值调宽（如 500K 级别），给推理链留足空间。
- 预算要按「思维链 + 正文 + 工具回执」的总和算，别只算正文。

### 3.2 后台进程与 30 分钟硬超时

- 不要在 `workspace_run` 的脚本里用 `setsid nohup ... &` 拉常驻进程：shell 一退出，进程组就被回收。
- 短、中耗时任务直接利用 10 秒软超时自动转后台，再用 `workspace_job {action:"wait", id}`（或 `until` 正则）等结果。
- 超过 30 分钟的常驻服务（不传 `timeout` 的 `workspace_run` 也在 1800s 到点被杀）交给 Linux `systemd --user` 或 Windows `schtasks`；Linux 下 `useScope: true` 的普通后台命令可跨宿主重载保活。

### 3.3 防传输改写与 Shell 引号 / 空格陷阱

- 部分模型网关会把脚本文本里的原始 URL 改写成占位哨兵（`[invalid URL]`）。脚本里拼 URL 时拆开拼：`'http' + '://127.0.0.1:' + port + '/v1/status'`。
- 本包已带 `WORKSPACE_INPUT_REWRITTEN` 前置守卫：对 `workspace_run` 的 `script` / `steps[].script` 与代码配置类扩展名（`.js/.mjs/.cjs/.ts/.mts/.cts/.py/.sh/.bash/.ps1/.json/.yaml/.yml/.toml`）写入前预检，命中即 fail-fast（不启子进程、不落盘）；按报错提示把 URL 拆开重试即可。文档类（`.md/.txt/.log`）放行；配置项 `invalidUrlGuard`（默认 `true`）可关。
- PowerShell 里 `$var` 前的空格容易被吞；循环优先 `| ForEach-Object { ... }`，少用 `foreach ($x in $y)`；复杂脚本写成 `.ps1` 文件再执行，别塞进一行。

### 3.4 防高频空转与盲目重试

- 轮询健康检查必须加退避（如 2s → 5s → 10s），不要连打同一条命令刷失败日志。
- 编辑文件优先用 `workspace_read` 拿到的 `N:hh|` 行哈希锚点 + `workspace_edit`；少用 `workspace_run` 拼 `sed` / `cat`。
- 改动用 `workspace_edit` 的 `at` 锚点（`N:hh` 或 `N:hh-M:hh`），文本兜底再用 `old`。

### 3.5 大任务拆单与真日志驱动优化

- 单步探索做薄；多文件开发 / 构建 / 长测试交给副流或外部 Coding CLI 后台跑，主脑只做派单与验收。
- 积累真实工具使用日志之后，再用 `self-evo audit` 定位高频摩擦（`toolSurfaceOverlap`、`shellGravity`、`topFailingTools`、`tokenOverhead`），按 `EvoLedger` 账本小步迭代；不要凭空堆提示词。

## 4. 高频排障速查

| 症状 | 原因 | 处置 |
|---|---|---|
| 装了工作区 World 却没工具，或工具来自另一个实现 | `cortico-world-self-evolution` 与 `cortico-world-super-agent` 的 world id 都是 `workspace`，扩展按 `dependencies` 顺序先到先得，「后装顶掉先装」 | 二选一，从 `dependencies` 里删掉另一个；`extensions/world-owners.json` 每次启动会被宿主重写，改它无效 |
| `peer-stream` 启动报 inbound token 为空 / 鉴权失败 | 入站令牌必须非空：`token` / `tokenSecret` / `tokenFile` 任一个都要指到非空值 | 用自动生成的 `<dataDir>/peer-stream.token`，或显式设 `PEER_STREAM_TOKEN`；主脑查询带 `--token-file` |
| 主脑一直 `CALLBACK_REQUEST_FAILED` | `callbackUrl` 默认打到 `http://127.0.0.1:<主实例端口>/v1/messages`，主实例 core web 只有 `/api/*`、没有这条路由（Windows headless 副实例尤甚） | 用 `cortico-world-peer-stream` 的 `deploy/callback-receiver.mjs` 接收回调并把 `callbackUrl` 指到它；Windows 用 `deploy/windows-worker.ps1` + `schtasks` |
| 扩展依赖冲突 / 升级后起不来 | `extensions/package.json` 的 dependencies 或 `node_modules` 软链指向旧版本，或两个 World 抢同一个 id | 改动前先 `cp` 备份 `config.json` 与 `extensions/package.json`；出问题把软链与依赖还原，重启宿主并核对服务状态与启动日志 |
| 改坏了文件不敢动 | 没留前像 / 没留备份 | 先 `wse changed` 看 preimage，`wse diff` 核对，再 `wse undo <path-or-id>` 原子恢复；关键配置改动前先 `cp` 备份并留看门狗回滚脚本（连续探活失败自动切回） |

> 收口提醒：所有改动先留备份、后动手；改配置前记下原值，改完必须实核生效（端口在听、健康检查返回、日志无报错），不要只看「命令 exit 0」。

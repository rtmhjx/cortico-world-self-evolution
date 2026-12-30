# 自我进化 · 反向汇报（cortico-world-peer-stream v4.1.0）

## Step 4 · 4.1.0

派单回报使用任务号和修订号。已收到回报、已查到文件、已完成验收分别记录。[独立 Step 4 建议](https://github.com/rtmhjx/cortico-world-step4-advisory)可按需安装，读取汇总结果，不修改工作区或执行发布。

**cortico-world-peer-stream 4.1.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.3 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

> 零外部依赖的 Cortico World API 6 独立副事件流回环桥：让主脑通过 `127.0.0.1` 向独立 Worker 事件流派单（`dispatch`）、插话纠偏（`steer`）与取消（`cancel`），并经 `peer_report` 结构化回报进度。
>
> Zero-dependency Cortico World API 6 loopback bridge for delegating work from a main brain to independent worker event streams.

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24，无第三方运行时依赖。配套工作区 `cortico-world-self-evolution@4.1.0` 在 Linux 启用用户级 systemd 时可让普通后台命令跨重载保活。Windows / macOS 后台作业随宿主进程运行。

## 组件关系 / Works With

单实例无需启用本包。需要独立副事件流时，在副实例安装并启用。未配置入站令牌时，首次启动会生成 `<dataDir>/peer-stream.token`（Linux / macOS 使用 0600，Windows 继承目录 ACL），后续启动复用该文件。主脑可用 `peer-cli status --token-file <dataDir>/peer-stream.token` 查询状态。

- **搭配工作区 World（按需组合）**：副脑通常同时挂载 [`cortico-world-self-evolution`](https://www.npmjs.com/package/cortico-world-self-evolution)（全权限顺手版）或 [`cortico-world-super-agent`](https://www.npmjs.com/package/cortico-world-super-agent)（沙箱版）来实际读写与执行任务；主脑无需安装本包，直接通过内置 `peer-cli` 或仓库中的 `toolkit/bin/dispatch` 向副脑派单。
- **配套 Core 补丁（可选）**：[`deploy/allow-self-patch.patch`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/packages/cortico-world-peer-stream/deploy) 用于在副脑剥离 `self_memory_patch` 权限；主脑侧可选应用仓库 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches)。
- 工作区 4.1.0 的内置算子默认关闭。需要时可启用 `worlds.workspace.operator.enabled`。也可分别安装工作区与独立的 `cortico-world-dynamic-operator`，也可使用源码构建的 `cortico-world-workspace-operator` 组合包。副流授权和回调仍由本包管理。

## 回报与验收

本分支的 `peer_report` 仅处理主流派单。普通会话、独立定时任务和用户通知没有被本工具接管。回执中的 `status` 表示副流自报状态。`phase` 和 `outcome` 描述这次回报请求，适用于工具及 `POST /v1/report`。

| 情况 | phase | outcome |
|---|---|---|
| 回调已接收，包括 `status=done` | `accepted` | `pending` |
| 旧派单、缺字段、文件不存在或空文件等被拒 | `blocked` | `rejected` |
| 缺回调授权或 401/403 | `blocked` | `needs_permission` |
| 服务尚未启动或 503 | `blocked` | `unavailable` |
| 回调超时或网络中断，接收状态不明 | `unknown` | `unknown` |
| 服务端报告其他错误 | `failed` | `failed` |

工具在 `strictFence: true` 时要求 `assignmentRev`、`epoch`、`hop` 和 `reportSeq`，HTTP 上报始终要求四元组。首次派单兼容省略版本的工具调用，收到新指令后须明确当前版本。已提交的同内容重试返回原始回执，不重复发回调。缺少新证据字段的旧日志不会凭空补出验证结果。

`artifactCheck.declared` 与 `checked` 分别是声明与检查的条目数。`verification` 的取值有 `not_requested`（非 done）、`disabled`、`none`（没有声明）、`references`（只有引用）、`partial`（部分条目为引用）、`local_nonempty`（全部本地路径存在且非空）。只能证明当时文件或目录的存在及非空，内容、设备效果与任务验收分别判断。回调仍使用旧消息字段，`done` 正文增加一行检查范围。检查失败不占用报告序号。

## 续派、等待和退回修订

新任务省略 `maxHops` 或设为 0 时不限制总跳数。正整数是该任务的显式预算，首派也占一跳。续派和修订继承预算，可收紧。原来已持久化的有限预算继续生效。兼容回调正文保留数值格式，`hop=3/0` 表示第 3 跳、无上限。模型单批轮次由宿主另行管理。

用现有回环地址和 Bearer 授权读取 `GET /v1/status`。设返回值为 `s`，任务为 `t = s.tasks[taskId]`。同一次读取提供以下三个条件，遇到冲突先核对新状态。

```js
const expected = {
  expectedEpoch: s.epoch,
  expectedAssignmentRev: s.globalAssignmentRev,
  expectedReportSeq: t.lastReportSeq,
};
```

| 操作 | 接口与请求体 |
|---|---|
| 回答决策、恢复异步任务或纠偏 | `POST /v1/tasks` 传 `{kind: "steer", taskId, text, ...expected}` |
| 取消 | `POST /v1/cancel` 传 `{taskId, text, ...expected}` |
| 验收发现错误，退回已完成任务 | `POST /v1/tasks` 传 `{kind: "revise", taskId, text, ...expected}` |

`revise` 要求任务已 `done`、节点空闲、三个条件齐全且匹配。`text` 写明验收发现的问题。原 `taskId` 和报告序号延续，`epoch`、`assignmentRev`、`hop`、`attempt` 递增。旧回执和退回原因保存在 `previousAttempts`。事件沿用 `peer.steer`，`meta.kind` 为 `revise`。按任务统计时以 `taskId` 去重。重用编号后，续派和取消需要明确版本及代次。

`need_decision` 和 `progress + awaitingAsync` 保持运行，暂停空闲提醒。`idleStallNotifyMs=0` 同时关闭即时补叫。`peer-cli wait` 遇到决策会返回 `reason=need_decision`。等待时可传派单响应中的 `--expected-epoch`、`--expected-rev` 锁定版本。控制命令另有 `--expected-report-seq`，对应最后已确认的报告序号。

## 宿主可选项

- 普通 `peer_report` 遇到续派、纠偏或修订后，携带当前派单帧的 `assignmentRev` 即可。`strictFence: true` 或 HTTP 报告始终需要四项，使用派单帧的 `assignmentRev`、`epoch`、`hop` 与 `nextReportSeq`（传为 `reportSeq`）。
- 能确认模型本次实际输入的宿主可在创建 World 时提供同步函数 `reportFenceForCall({role, round, callId})`，返回绑定该次调用的 `{taskId, assignmentRev, epoch, hop, reportSeq}`。普通模式由宿主补齐，缺失、冲突或过期均拒绝。严格模式仍手动提交。仅凭活动任务或可重置的轮次号不能推断调用归属。
- 创建 World 时传 `artifactRoot` 可指定已存在的本轮工作目录。仅宿主可设。`done` 默认检查相对文件和目录非空，拒绝父级跳转、根外绝对路径和越界符号链接。回调中工作区产物名使用相对路径。网址仅作引用。省略该选项时，只有本地绝对路径可提供文件证据。检查只反映当时的文件状态，文件工具的读写范围由宿主另行限定。

## Highlights

- **Loopback-only HTTP control plane** (`127.0.0.1` / `::1` / `localhost` strictly enforced) for `dispatch`, `steer`, `revise`, `cancel` and `status`.
- **4-tuple commit fence** (`assignmentRev`, `epoch`, `hop`, `reportSeq`) blocking stale or out-of-order `peer_report` callbacks across hops and redispatches.
- **Static `ENV_PROMPT.md` for KV Prefix Cache preservation**: dynamic task/hop/epoch gauges are injected only in transient tail frames (`<!-- gauge: ... -->`).
- **`allowSelfPatch: false` worker gate** and `{ soft: 24, hard: 30 }` round cap templates under `deploy/`.
- **Bundled `peer-cli`** for dispatching, steering, cancelling, waiting, compact status inspection, and stale-heartbeat alerts (`--stale-warn-sec` / `--stale-crit-sec`, `PEER_HEARTBEAT_WARN_SEC` / `PEER_HEARTBEAT_CRIT_SEC`).

## Windows 副实例保活（Task Scheduler / `schtasks`）

**切勿将副实例或回调接收端挂载在主实例的 `workspace_run` 后台作业中**：在 Windows / macOS 上，主实例退出或重启时后台作业会随之结束，且无报错告警。

包内 [`deploy/win-peer-keepalive/`](./deploy/win-peer-keepalive/README-WINDOWS.md) 提供一套零第三方依赖（无需 NSSM）的 Windows 原生 `schtasks` 保活与巡检脚本：

- `deploy/win-peer-keepalive/install-peer-worker-task.ps1`：生成 UTF-8 无 BOM 包装脚本与 UTF-16LE Task Scheduler 1.2 XML（显式设 `ExecutionTimeLimit=PT0S` 关闭 72h 强杀、`RestartOnFailure=PT1M x 999`、电池安全与原始 UTF-8 日志轮转，避免 PowerShell 5.1 混合编码乱码）。支持 `-IncludeCallback` 独立托管 `callback-receiver.mjs` 与 `-DryRun`/`-WhatIf`。
- `deploy/win-peer-keepalive/uninstall-peer-worker-task.ps1`：停止并移除计划任务（默认保留 `data/`、`logs/` 与 `config.json`）。
- `deploy/win-peer-keepalive/check-peer-worker-health.ps1`：只读巡检任务状态、端口监听（7811/17799/7801）、日志与最后心跳更新时间（`>1h` 黄警、`>24h` 红警，区分 `HTTP alive` 空闲状态；支持 `-Json`，退出码 `0/1/2`）。

完整部署与定时巡检步骤见 [`deploy/win-peer-keepalive/README-WINDOWS.md`](./deploy/win-peer-keepalive/README-WINDOWS.md)。

### 心跳失联告警（`peer-cli status` / `peers`）

`peer-cli` 自动读取 `/v1/status` 中最新的有效时间戳（`heartbeatAt`、`stateUpdatedAt`、`lastTurnEnded.at`、`runPhase.enteredAt`、`lastReportAt`、任务时间戳等）：
- 默认阈值：`3600s`（1h）黄警、`86400s`（24h）红警；可通过 `--stale-warn-sec` / `--stale-crit-sec` 或环境变量 `PEER_HEARTBEAT_WARN_SEC` / `PEER_HEARTBEAT_CRIT_SEC` 覆盖。
- JSON `peer-cli status` 仅在超阈值时附加 `staleHeartbeatWarning` 字段；`--compact`、`peers` 与 `status --all` 仅在超阈值时于行尾追加 `staleHeartbeat=WARN|CRIT(...)`。

## Install

```bash
npm install --save-exact cortico-world-peer-stream@4.1.0
```

Full documentation and deployment templates: <https://github.com/rtmhjx/cortico-world-self-evolution>

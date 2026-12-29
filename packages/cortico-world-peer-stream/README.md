# 自我进化 · 反向汇报（cortico-world-peer-stream v3.5.4-rc.0）

**cortico-world-peer-stream 3.5.4-rc.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。3.5.3 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。 下文若使用已发布的旧版本号，安装的是对应历史版。

> 零外部依赖的 Cortico World API 6 独立副事件流回环桥：让主脑通过 `127.0.0.1` 向独立 Worker 事件流派单（`dispatch`）、插话纠偏（`steer`）与取消（`cancel`），并经 `peer_report` 结构化回报进度。
>
> Zero-dependency Cortico World API 6 loopback bridge for delegating work from a main brain to independent worker event streams.

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24，无第三方运行时依赖。配套工作区 `cortico-world-self-evolution@3.5.5` 在 Linux 启用用户级 systemd 时可让普通后台命令跨重载保活。Windows / macOS 后台作业随宿主进程运行。

## 组件关系 / Works With

单实例无需启用本包。需要独立副事件流时，在副实例安装并启用。未配置入站令牌时，首次启动会生成 `<dataDir>/peer-stream.token`（Linux / macOS 使用 0600，Windows 继承目录 ACL），后续启动复用该文件。主脑可用 `peer-cli status --token-file <dataDir>/peer-stream.token` 查询状态。

- **搭配工作区 World（按需组合）**：副脑通常同时挂载 [`cortico-world-self-evolution`](https://www.npmjs.com/package/cortico-world-self-evolution)（全权限顺手版）或 [`cortico-world-super-agent`](https://www.npmjs.com/package/cortico-world-super-agent)（沙箱版）来实际读写与执行任务；主脑无需安装本包，直接通过内置 `peer-cli` 或仓库中的 `toolkit/bin/dispatch` 向副脑派单。
- **配套 Core 补丁（可选）**：[`deploy/allow-self-patch.patch`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/packages/cortico-world-peer-stream/deploy) 用于在副脑剥离 `self_memory_patch` 权限；主脑侧可选应用仓库 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches)。
- Step 2 可选安装 `cortico-world-dynamic-operator@0.2.0`，通过 `world_operator` 按需加载 World。包内含 6 张经验卡，仓库另附 `toolkit/experience-distiller/`。

## Highlights

- **Loopback-only HTTP control plane** (`127.0.0.1` / `::1` / `localhost` strictly enforced) for `dispatch`, `steer`, `cancel`, and `status`.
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
npm install --save-exact cortico-world-peer-stream@3.5.3
```

Full documentation and deployment templates: <https://github.com/rtmhjx/cortico-world-self-evolution>

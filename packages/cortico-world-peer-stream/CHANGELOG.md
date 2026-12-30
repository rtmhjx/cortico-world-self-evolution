# Changelog

## 4.1.0 · Step 4

- 与工作区、算子及可选工具链统一到 4.1.0。派单、修订和回调继续由独立副实例处理。

## 4.0.0 · Step 4

- 明确派单适用范围。工具参数随 `strictFence` 和 `verifyArtifacts` 配置变化。上报回执增加 `phase`、`outcome` 与 `artifactCheck`，区分回调接收与内容验收。

## 3.5.4-rc.0

- **双授权与 CLA 切换**：自 `3.5.4-rc.0` 起新增部分采用 `AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial` 双授权并附带 `LICENSE` / `LICENSES/` 许可声明与贡献者 CLA；`3.5.3` 及更早版本保留原 MIT 许可（`4572cf6`）。
- **发包元数据同步与校验**：新增 `scripts/describe.mjs` 与 `prepack` 校验以保持 `describe.json` 同步（`2c51f7a`），并在根仓 `verify_all.mjs` 接入 `peer-stream` prepack/describe 检查（`53b8ff1`）。

## 3.5.3

- **结单产物落盘核验门禁**: 新增 `verifyReportArtifacts`，在 `peer_report(status="done")`（及 `POST /report`）时核验声明的本地绝对路径产物存在且非空（文件 `size > 0`、目录非空），否则拒绝并返回 `ARTIFACT_VERIFICATION_FAILED`（HTTP 400），忽略 URL 与 `note:`/`src:` 等非本地引用；在 `prepareReport` 分配 `reportSeq` 与写入 `pendingReportRetry` 之前执行，确保失败拦截时不发回调、不改任务状态、不推进或占用 `reportSeq`。
- **新增配置 `worlds.peer-stream.verifyArtifacts`**: 布尔配置项，默认 `true`，在 `resolveSettings` 中显式透传，关闭后跳过结单产物核验。
- **结构化错误回传补齐**: `handlePeerReport` 与 `POST /report` 异常响应在已有 `missing` 基础上同步透传 `empty` 数组。
- **`ARTIFACT_VERIFICATION_FAILED` 回执透传 `nextReportSeq`**: 结单产物门禁拒绝时，`peer_report` 工具回执与 `POST /report` 异常响应新增 `nextReportSeq` 字段（下一次可用汇报序号；门禁拦截不占用 `reportSeq`），错误文案同步提示补齐产物后使用 `reportSeq=<N>` 重试。
- **`peer_report` 工具描述补充**: `PEER_REPORT_SPEC.description` 末尾补充门禁或栅栏拒绝不消耗 `reportSeq`、收到拒绝后按回执 `expected`/`nextReportSeq` 重发的提示；`ENV_PROMPT.md` 与 `describe.json` 保持不变。
- **新增端到端门禁测试**: `test/artifact-gate.test.mjs` 追加 `PeerStreamWorld` + 本地回调桩端到端用例，覆盖缺失路径拦截（0 回调、`running`、`reportSeq`/`lastReportSeq` 未推进）、补齐非空文件后修订摘要重试送达、空文件/空目录拦截透传 `empty`，以及 `verifyArtifacts: false` 放行；并补充 `nextReportSeq` 提示单测与拒绝后使用该序号重试成功的端到端用例。
- **`peer-cli` 心跳失联告警**: 新增 `formatAgeHuman` / `selectHeartbeatTimestamp` / `evaluateHeartbeatStaleness` 与 `--stale-warn-sec` / `--stale-crit-sec`（及环境变量 `PEER_HEARTBEAT_WARN_SEC` / `PEER_HEARTBEAT_CRIT_SEC`，默认 1h 黄警 / 24h 红警）。JSON `status` 超阈值附加 `staleHeartbeatWarning`，`--compact` / `peers` / `status --all` 行尾追加 `staleHeartbeat=WARN|CRIT(...)`。
- **Windows 副实例保活脚本包**: 在 `deploy/win-peer-keepalive/` 随包附带零依赖 `schtasks` 保活/卸载/巡检脚本及 `README-WINDOWS.md`，并在 `README.md` 增补 Windows 保活指引。

## 3.5.2

- **`peer_report` 回调超时 15s → 30s**: `DEFAULT_CALLBACK_TIMEOUT_MS` 提升至 30000；新增环境变量 `PEER_STREAM_CALLBACK_TIMEOUT_MS` 覆盖（环境变量优先于配置项），上下界仍为 100..120000；`deploy/config.worker.example.json` 的 `callbackTimeoutMs` 同步改为 30000。
- **`CALLBACK_TIMEOUT` 回执可重试提示**: 回调 HTTP 超时回执追加 `retryable: true`、`retryReportSeq` 与 `retryHint` 字段，提示结果未知时可用同一 `reportSeq` 安全重试（同摘要或修订摘要）。
- **超时后同 `reportSeq` 修订摘要重试隔离**: 服务端在上次报告错误为 `CALLBACK_TIMEOUT` 时，允许同一 `reportSeq` 用修订后的摘要重试（重置 pending 签名，记录 `revisedAfterTimeout` 与 `lastTimeoutAt`），不再误报 `REPORT_SEQ_CONFLICT` 或空耗序号；非超时场景的 pending 冲突、乱序与过期序号仍严格拒绝。
- **新增测试**: `test/report-timeout-idempotent.test.mjs`（4 条）覆盖默认值/覆盖/上下界、超时后同 seq 幂等重放、超时后改摘要重试、非超时冲突仍严格拒绝。

# Windows 11 副实例（peer-stream + callback）保活部署指南

本目录提供一套**零第三方依赖**（不依赖 NSSM）的 Windows 原生 `schtasks` 保活方案，用于把 Cortico/Coopanion 副实例（`peer-stream` 7811 + 副实例 Web 17799）及可选的回调接收端（`callback-receiver.mjs` 7801）**彻底脱离主实例 `workspace_run` 生命周期**。

> **背景**：在部分 Windows 11 实际部署中，将副实例挂在主实例 `workspace_run` 后台 job 上会导致主实例重启后副实例与回调接收端无报错退出、长期静默停机。同时 PowerShell 5.1 默认 `Out-File` / 重定向易导致 `worker-core.out.log`、`.err.log`、`callback.out.log` 出现 UTF-16LE / GBK / UTF-8 混合编码乱码。

---

## 1. 文件清单

| 脚本 | 作用 |
| --- | --- |
| `install-peer-worker-task.ps1` | 生成 UTF-8 无 BOM 包装脚本 + UTF-16LE Task Scheduler 1.2 XML，并通过 `schtasks /Create /XML` 注册开机/登录自启与失败自动重启任务。 |
| `uninstall-peer-worker-task.ps1` | 停止并删除计划任务（默认保留所有 `data/`、`logs/` 与 `config.json`）。 |
| `check-peer-worker-health.ps1` | 只读巡检：检查计划任务状态、TCP 端口监听（7811 / 17799 / 7801）、日志更新时间、最后心跳/状态更新时间（>1h 黄警，>24h 红警）。退出码：`0=OK`、`1=WARN`、`2=CRIT`。 |

全部脚本兼容 **Windows PowerShell 5.1**（Win11 内置）与 PowerShell 7+，支持 `-DryRun` 与 `-WhatIf`。

---

## 2. 关键保活设计点

1. **脱离 `workspace_run`**：由 Windows Task Scheduler 直接托管，主实例重启或关闭不影响副实例。
2. **关闭 72 小时默认强杀**：Windows 计划任务默认 `<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>`（3 天后自动杀进程），脚本已显式设为 `PT0S`（永不超时）。
3. **失败自动重启**：配置 `<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>`，Node.js 非零退出后 1 分钟内自动拉起。
4. **笔记本电池安全**：`<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`、`<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`。
5. **中文路径与防重复启动**：XML 使用 `UTF-16LE` 编码并做 XML 转义（支持 `E:\示例路径\Coopanion-worker` 等中文路径），`<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>` 防止重复拉起。
6. **避免 PS 5.1 日志乱码**：包装脚本使用 `Start-Process -RedirectStandardOutput / -RedirectStandardError` 直接落盘 Node.js 原始 UTF-8 字节，并在每次启动时轮转最近 5 份日志（`.1`~`.5`），启动/退出码单独写入 `worker-core.lifecycle.log`（UTF-8 无 BOM）。
7. **不把密钥写进命令行/XML**：密钥仅从 `<WorkerDir>\.env`、`peer-stream.token` 或进程环境变量读取。

---

## 3. 快速部署（以管理员 PowerShell 为例）

### 第 1 步：先预览（不改系统状态）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-peer-worker-task.ps1 `
  -AppDir 'E:\示例路径\Coopanion\resources\app' `
  -WorkerDir 'E:\示例路径\Coopanion-worker' `
  -IncludeCallback `
  -CallbackScript 'E:\示例路径\Coopanion-worker\callback-receiver.mjs' `
  -CallbackPort 7801 `
  -XmlOutDir 'E:\示例路径\Coopanion-worker\keepalive' `
  -DryRun
```

> 若没有管理员权限，可将 `-Trigger OnStart` 改为 `-Trigger OnLogon`（登录后自启，不需要 SYSTEM 权限）。

### 第 2 步：准备 `.env`（可选，如需回调/入站密钥）

在 `E:\示例路径\Coopanion-worker\.env` 放入所需环境变量（确认目录 ACL 仅当前用户/SYSTEM 可读）：

```dotenv
PEER_STREAM_TOKEN=__REPLACE_WITH_PEER_STREAM_TOKEN__
PEER_CALLBACK_TOKEN=__REPLACE_WITH_PEER_CALLBACK_TOKEN__
```

> 如果 `peer-stream` 使用自动生成的 `<dataDir>\peer-stream.token`，无需把入站 token 写入 `.env`。

### 第 3 步：正式注册并立即启动

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-peer-worker-task.ps1 `
  -AppDir 'E:\示例路径\Coopanion\resources\app' `
  -WorkerDir 'E:\示例路径\Coopanion-worker' `
  -IncludeCallback `
  -CallbackScript 'E:\示例路径\Coopanion-worker\callback-receiver.mjs' `
  -CallbackPort 7801 `
  -StartNow
```

---

## 4. 巡检与心跳告警

手动执行一次健康检查（默认阈值：心跳 `>60m` 黄警、`>1440m` 红警；日志 `>1440m` 黄警、`>4320m` 红警）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\check-peer-worker-health.ps1 `
  -WorkerDir 'E:\示例路径\Coopanion-worker' `
  -CheckCallbackTask
```

JSON 输出（便于接其他告警脚本）：

```powershell
.\check-peer-worker-health.ps1 -WorkerDir 'E:\示例路径\Coopanion-worker' -Json
```

### 可选：每 15 分钟定时巡检

```powershell
schtasks /Create /TN "Cortico-PeerHealthCheck" /SC MINUTE /MO 15 `
  /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"E:\示例路径\Coopanion-worker\keepalive\check-peer-worker-health.ps1\" -WorkerDir \"E:\示例路径\Coopanion-worker\" -CheckCallbackTask" /F
```

> **空闲副实例提示**：如果副实例 HTTP `/v1/status` 可达但长期未派单，`lastReportAt` 仍会显示上次任务时间；脚本会同时标注 `(HTTP alive: idle without recent task/report)`，方便区分“存活空闲”与“进程失联”。

---

## 5. 卸载与回滚

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-peer-worker-task.ps1 `
  -WorkerDir 'E:\示例路径\Coopanion-worker' `
  -IncludeCallback `
  -RemoveWrapperScripts
```

- 不加 `-RemoveWrapperScripts` 时仅删除计划任务，保留生成脚本与 XML。
- 无论是否加 `-RemoveWrapperScripts`，**都不会删除** `data\`、`logs\`、`config.json` 或 `callbacks.jsonl`。

---

## 6. 常见问题排查

| 现象 | 原因与处理 |
| --- | --- |
| `schtasks /Create` 报拒绝访问 | `-Trigger OnStart` 需要管理员 PowerShell；非管理员请改用 `-Trigger OnLogon`。 |
| 日志显示 `stalePid` 接管实例锁 | 上次非正常退出留下的 `instance.lock`，Core 会自动接管，可对比 `worker-core.lifecycle.log` 确认退出码。 |
| 端口 7811/17799 没在听但任务为 Ready | 检查 `data\logs\worker-core.err.log` 与 `worker-core.lifecycle.log` 是否缺依赖或 `node.exe` 路径不在 SYSTEM 的 `PATH` 中；可通过 `-NodePath 'C:\Program Files\nodejs\node.exe'` 显式指定。 |
| 副实例 `self-evolution` 版本落后于主实例（如旧版 vs 3.5.5） | 副实例 `data\extensions\package.json` 版本通常独立固定，如需对齐请先备份副实例 `data\`，再单独升级并执行 `check-peer-worker-health.ps1` 验证。 |
| `callback.out.log` 旧文件仍有乱码 | 属历史 PS 5.1 重定向遗留；切换到本包装脚本后，新日志（`callback.out.log` / `worker-core.out.log`）均为纯 UTF-8。 |

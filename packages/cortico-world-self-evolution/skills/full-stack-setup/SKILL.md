---
name: full-stack-setup
description: 对照宿主工具、动态算子和派单回执，按实际任务选择 Cortico API 6 组件。包含组合包迁移和故障定位。
---

# 选择组件

工作区、算子、派单可以分别使用。仓库内三个独立包都支持 Node.js 24+ 与 World API 6。模型能调用什么，取决于当前实例实际挂载的工具和授权。

| 需要的能力 | 包或组合 | 实例内的入口 |
|---|---|---|
| 处理宿主文件或运行作业 | `cortico-world-self-evolution` | `workspace_*`，前像回滚 CLI 为 `wse` |
| 按需复用 World | `cortico-world-dynamic-operator` | `world_operator` |
| 同时使用上面两类能力 | 工作区 4.1.0 中开启 `worlds.workspace.operator.enabled` | 同一 `workspace` 增加 `world_operator`，不同时启用独立桥 |
| 接受主流派单 | `cortico-world-peer-stream` | 独立副实例中的 `peer_report` 和 `peer-cli` |

## 工作区

`root` 只选择默认目录。读、写、执行分别受 `permissions` 与 `allowRead`、`allowWrite`、`allowExecute` 的交集限制。工具使用宿主进程权限。执行权限本身可读写文件，不能用隐藏读写工具的方式构造系统级隔离。

`workspace_run` 的 `wait` 决定何时返回后台 ID，默认 10 秒。`timeout` 才是硬超时，省略时使用 `defaultTimeoutSec`，未配置则本包不额外设置。后台 ID 表示仍待结果。`workspace.job` 的 `meta.phase` 和 `meta.outcome` 区分退出成功、失败和无法恢复的退出状态。零退出码描述命令本身，应用效果还可以用回读、测试或后续事件确认。

`wse changed`、`wse diff <id>` 和 `wse undo <id>` 面向本包记录过前像的写入。外部程序的写入可能没有记录。语法诊断与实际写入状态同列于回执。`WORKSPACE_INPUT_REWRITTEN` 表示参数匹配到可疑改写痕迹，`WORKSPACE_TRANSPORT_RESYNCED` 表示宿主透传了流重同步标记。

## 查找或使用已有能力

已注册项可在 `world_operator` 的 `catalog` 里查看。需要扩展时，Cortico 市场（`Pal-AI-Lab/cortico-extensions` 的 `catalog.json`）与 npm 都是候选来源。`sticky`、来源、许可证、活跃版本、实际宿主权限和功能覆盖范围有助于判断是否适用。现有插件、拆解复用或独立实现都可以按实际成本选择。

- `catalog` 列出注册的 World 和可参考的经验卡。带 `id` 时可读对应指南。卡片本身不提供工具。
- `exec` 取得一次引用，调用后释放。仍有其他引用时，`autoUnmounted` 可能为 `false`。
- `mount` 返回工具签名与上下文。`call` 可使用已挂载的工具。`status` 提供在用状态，`unmount` 释放引用。空闲回收时间由 `ttlMs` 配置。
- 工具返回 `queued`、`running` 或 `accepted` 时应按待完成理解。`failed` 与 `blocked` 的原因见回执。

旧部署中出现的 `cortico-world-hot-change` / `world_hot_change` 有独立入口。本仓库桥接包的 ID 是 `world-operator`，入口为 `world_operator`。旧组件名不自动映射到新工具。

## 组合与回退

工作区 4.1.0 单包内置算子，默认关闭。按需启用前核对独立桥已停用。离线组合包 `cortico-world-workspace-operator` 仍默认开启。两种包使用同一 `workspace` ID，只选一种。

有完整仓库时，执行 `node scripts/pack-workspace.mjs ./build/workspace-operator` 会在新目录生成可链接包和离线归档。保留原配置的副本，组合版沿用 `worlds.workspace` 的现有选项，独立版 `worlds.world-operator` 对应组合版 `worlds.workspace.operator`。旧包与组合包不能同时占用同一 World ID 或同名工具。替换后重启即可重新核对工具、目录和权限。回退可恢复独立包与原配置。组合包内 README 提供迁移命令。

## 副流与回执

`peer-stream` 使用鉴权回环地址。`dispatch` 分配任务，`steer` 更新指令，`cancel` 取消当前派单。独立部署需要可用的回调接收端，例如包中提供的 `deploy/callback-receiver.mjs`。控制面存活、模型可用和任务交付是不同状态。

派单帧包含 `assignmentRev`、`epoch`、`hop` 与 `nextReportSeq`。`peer_report` 默认兼容原参数。启用 `strictFence` 或使用 HTTP `POST /report` 时四个字段都必填，最后一个入参名为 `reportSeq`。同一四元组与内容的已提交报告支持幂等重放。过期指令可通过 `expected` 与 `got` 定位。

`done` 是副流自报。`accepted/pending` 表示回调接收，验收取决于约定的交付条件。`artifactCheck` 说明本机绝对路径的存在和非空检查覆盖量。相对路径与外部引用不会被当成本机已验证文件。超时或连接中断可能留下未知结果。`progress` 配合 `awaitingAsync=true` 可表达等待后台作业。

`deploy/worker-persona.mjs` 中的 `allowSelfPatch: false` 是独立副流模板的身份权限设置。`peer_report` 只处理派单，不决定其他事件的通知或工具选择。

## 可选集成

- 历史部署中的 `cortico-self-mem`、`cortico-self-evo` 与 `cortico-swarm-cli` 分别面向记忆、进化记录和多实例编排。本仓库的三个 World 不附带这些外部包，具体接口以安装版本为准。
- 本仓库的 `runtime-patches/` 含 `01-host-synergy.patch` 与 `02-incomplete-truncation-hint.patch`。第三份 `03-dynamic-reload-prefix-design.md` 是设计说明。使用补丁前可对照目标宿主版本和本机行为，标准 API 6 装载不依赖补丁。
- 同一模型可经不同供应商和传输路径调用。工具是否可用、`reasoning_text` 是否透传、上下文上限与错误行为均以当前端点和实测回执为准。

## Step 4 · 4.1.0

使用 `cortico-world-step4-advisory` 的 `step4_advise` 做只读复核。选择同一流、模型与目标的真实样本，固定比较窗口和撤回条件。检查对照是否完整，先看失败与未知结果，再决定保留做法还是继续观察。`peer_report` 表示汇报，独立验收需要另有依据。工作区和副流可以在没有建议工具的情况下运行。

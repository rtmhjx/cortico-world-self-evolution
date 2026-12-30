# Step 4 · 4.1.0

Node.js 24+ · Cortico World API 6 · Linux, macOS, Windows

## 选择一个安装位置

| 需要什么 | 选择 | 运行边界 |
|---|---|---|
| 本机文件和命令，可选内置算子 | `cortico-world-self-evolution@4.1.0` | 按实际授权提供工作区工具，终态由作业回执给出 |
| 独立副实例 | `cortico-world-peer-stream@4.1.0` | 在副实例启用，按派单修订汇报 |
| 独立按需算子 | `cortico-world-dynamic-operator@4.1.0` | `world_operator`，只登记可信 World |
| 既有热加载接口 | `cortico-world-hot-change@4.1.0` | `world_hot_change`，使用原接口和规则文件 |
| 本地记忆、提示和编排 | `cortico-self-mem@4.1.0`、`cortico-self-evo@4.1.0`、`cortico-swarm-cli@4.1.0` | 独立程序库和 CLI，按需引入 |
| 只读复核 | `cortico-world-step4-advisory@4.1.0` | 一个 `step4_advise` 工具，只处理显式传入的数据 |
| 手机端通道 | 手机控制 World 4.1.0（见离线套件） | 独立的宿主扩展，客户端另行配对 |

## 现有工作区只升级一个包

安装 `cortico-world-self-evolution@4.1.0`，沿用工作区配置。内置算子默认关闭。需要时启用 `worlds.workspace.operator.enabled`、重启，并确认 `world_operator` 只出现一次。[配置示例](../packages/cortico-world-self-evolution/README.md#可选算子和按需复核)包含按需调用只读建议的步骤。直接挂载顾问时单独配置 `worlds.step4.enabled`。工作区与副流不依赖它。

## 从 3.x、4.0.0 或单包迁移

先备份扩展清单、锁文件、持久化数据与自定义环境提示。复制到独立测试目录，安装需要的包并核对实际挂载的工具。桌面内置实例与同名独立包只选其一。已有热加载规则时保留原接口，切换到动态算子前单独核对配置。合包仅供离线使用，取代分装的工作区和算子，见[迁移说明](../scripts/public-readme.md)。

在副本上确认旧任务可恢复、自定义模板和权限未变，检查异步结果与显式失败。回退时停止新实例，用先前的清单、锁文件与对应备份恢复。保留新事件供核对。历史基线见[许可清单](../LICENSING.md)。

## Verification

Run `node scripts/verify_all.mjs` from the repository root. For a separate host, install the exact package versions you need. Verify tool availability in that host, record an independent outcome and compare only tasks in the same declared scope. Use the frozen extension manifest, lockfile and matching data backup to roll back. Use the workspace opt-in operator, the combined offline profile, or separate packages. Expose one operator per deployment.

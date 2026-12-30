# 工作区与按需算子验证

## 如何选择

- 只需要读写、执行和作业时，可单装 `cortico-world-self-evolution`。
- 只需要动态扩展时，可单装 `cortico-world-dynamic-operator`。
- 同时需要这两类能力时，4.1.0 工作区 npm 包可显式启用 `worlds.workspace.operator.enabled`，默认关闭。离线安装也可用[组合版](../scripts/workspace-profile/README.md)。它复用同一套源码与 API 6 处理器，只在装配时合并定义、配置界面和环境提示。组合版保持 `workspace` ID。单独的算子配置移到 `worlds.workspace.operator`。
- 主流派单通过独立的 `peer-stream` 到达副实例。回环鉴权、任务修订号和回调生命周期由副实例管理。没有派单的实例不需监听该端口。

原有工作区路径、文件前像、权限、用户配置的 `registryPath`、`rulesPath` 与自定义经验卡目录不变。原来两个提示各自有覆盖文件时，组合版只使用 `worlds.workspace.envPrompt`，旧算子覆盖内容需要自行核对。已有独立包仍能单独运行。切换方式和回退说明见[安装指南](../scripts/workspace-profile/README.md)。

## 回执语义

| 接口 | 说明 |
|---|---|
| `workspace_run` / `workspace_search` | 仍返回原有首行标记与后台 ID。`outcome=pending` 表明仍待结果。`workspace.job` 事件保留 `meta.state` 与退出码，并增加 `phase/outcome`。 |
| `world_operator` | `call` 与 `exec` 保留 `output`。子工具失败会传播至 API 6 的 `failed`。`exec` 释放本次引用，`autoUnmounted` 表示实例是否已移除。 |
| 设备工具 | 识别 `coodock_use`、`cua_*` 和 `pet_cua_*` 的结构化回执。预演、排队、领取和完成分开表达。子工具原始结果为混合文本或只含嵌套数据时，设备效果保持未知。`kind=observation` 标识观察。桌面动作缺少设备确认终态，不能仅凭适配器返回成功认定完成。 |
| `peer_report` / `POST /report` | `status` 是副流自报。`accepted/pending` 表示回调已接收。`artifactCheck` 说明非空本地路径的核对范围。过期、拒绝、超时与缺授权分别给出机器可读状态。 |

工具描述随授权与配置变化。运行中确认的事件仍按任务和作业记录。工作区只读开关不隔离命令执行或已授权的其他扩展。组合包不替代操作系统权限控制。

## 如何比较上下文

单包开启算子、兼容的离线合包与独立分装，在权限和配置相同时提供相同的七个工具。合并减少常驻 World 和提示标题数量，工具定义仍会占用上下文。当前构建的数据以离线套件 `verification.json` 的 `workspaceOptIn`、`profiles.minimal` 和 `profiles.split` 为准。三个字段分别报告单包开启、离线合包和分装。字段 `normalizedEnvBytes` 是环境正文，`normalizedSegmentBytes` 含宿主标题。默认关闭内置算子时，`profiles.workspace` 只列六工具。

4.1.0 在 Linux x64、Cortico 0.3.0-beta.0 上，经离线安装和空注册表验证。两种 Bot 的归一结果一致。

| 安装方式 | 常驻 World | 工具 | 环境正文（字节） | 含标题（字节） | 工具 JSON（字节） |
|---|---:|---:|---:|---:|---:|
| 工作区单包，算子关闭 | 1 | 6 | 294 | 308 | 4114 |
| 工作区单包，开启算子 | 1 | 7 | 397 | 411 | 4856 |
| 兼容的离线合包 | 1 | 7 | 397 | 411 | 4856 |
| 分装工作区和独立算子 | 2 | 7 | 397 | 429 | 4856 |

同等七工具下，合并只减少了 18 个标题字节。数据不包含后续调用的目录、签名或回执，不表示特定模型的计费或缓存收益。

## 历史本地对照

基线为 `142bde6`。使用 Linux x64、Node.js 24.19.0 和 Cortico 0.3.0-beta.0 源码中的 `loadExtensions`、`dryMountWorld`、`collectWorldContexts`。比较相同授权和空动态注册表，副流另加派单 World。目录统一显示为 `/data/workspace`。工具 JSON 只统计模型可见的 `name`、`description` 和 `parameters`。这里的字节数不代表任何供应商的计费 token。

| 角色与版本 | 常驻 World | 工具数 | 环境段 UTF-8 字节 | 工具 JSON 字节 |
|---|---:|---:|---:|---:|
| 主流基线 | 2 | 7 | 1382 | 6105 |
| 主流新版独立安装 | 2 | 7 | 386 | 4664 |
| 主流组合版 | 1 | 7 | 386 | 4664 |
| 副流基线 | 3 | 8 | 2760 | 8533 |
| 副流新版独立安装 | 3 | 8 | 608 | 5743 |
| 副流组合版 | 2 | 8 | 608 | 5743 |

下表记录主流的每次调用微秒数。每次实验预热 3 轮，交错测试 18 轮，分别取各批次均值的中位数。表中为 3 次独立实验中位数的中位数。生命周期测量在模块已加载后创建、启动和停止实例。上下文测量含环境段构建和工具 JSON 序列化。

| 项目 | 每轮调用 | 基线 | 新版独立安装 | 组合版 |
|---|---:|---:|---:|---:|
| 实例生命周期 | 8 | 1682.19 | 669.87 | 672.51 |
| 上下文构建 | 40 | 186.20 | 151.83 | 138.03 |
| 文件范围读取 | 20 | 457.85 | 391.50 | 427.66 |
| 空注册表目录查询 | 100 | 16.75 | 18.22 | 17.31 |

三次实验的组合版读取中位数为 285 至 704 微秒，系统负载和文件缓存会影响结果。目录查询比基线多 0.56 微秒。不能据此保证任意主机或任务无性能变化。没有请求真实模型或设备，未测量完整任务成功率、设备执行时延或供应商缓存命中率。

## 复现

完整仓库测试 `node scripts/verify_all.mjs` 含三个独立包、离线归档安装、真实本地临时文件、模拟设备回执、子进程 IPC、停止重启、工具冲突与配置迁移。对照脚本另需已安装依赖的 API 6 Cortico 源码和基线版本。

```bash
baseline="$(mktemp -d)"
git archive 142bde6 packages | tar -x -C "$baseline"
node scripts/pack-workspace.mjs ./build/workspace-operator
"$CORTICO_SOURCE/node_modules/.bin/tsx" scripts/compare-worlds.mjs \
  "$CORTICO_SOURCE" "$baseline" \
  ./build/workspace-operator/cortico-world-workspace-operator
```

对照脚本在临时目录使用宿主的测试上下文，验证中英文配置、资产、工具名和前缀。副流仅参与装载与环境渲染。派单收发由独立包的回环测试覆盖。

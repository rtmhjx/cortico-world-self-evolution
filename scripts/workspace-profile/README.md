# 工作区与按需算子

这个可选组合面向使用 Cortico World API 6 的 Coo 和 Cortico 用户。它以一个 `workspace` World 提供读、搜、编辑、写入、执行、作业六个工具，以及一个 `world_operator`。注册的扩展按需加载。角色之间的派单和回调仍由独立的 `peer-stream` 提供。

## 安装

4.1.0 起，在线用户只需 `npm install --save-exact cortico-world-self-evolution@4.1.0`，并显式设置 `worlds.workspace.operator.enabled=true`。独立工作区默认关闭算子。本页的离线组合包仍默认开启，入口和配置结构相同。两种方式选一种，独立算子不能同时启用。

在源码仓库执行 `node scripts/pack-workspace.mjs ./build/workspace-operator`，指定一个新的输出目录。需要 Node.js 24 或更新版本和 npm。构建过程离线完成。

- Cortico WebUI 的「扩展」里，选择本机目录 `build/workspace-operator/cortico-world-workspace-operator`。目录通过链接安装，使用期间保留该目录。也可在已经初始化的 Cortico `extensions` 工作区用 `corepack pnpm add /absolute/path/to/package.tgz` 安装同目录生成的归档。
- 新安装需要启用 `workspace`。已有独立版的实例应先保留配置，再停用并卸载独立 `cortico-world-self-evolution` 与 `cortico-world-dynamic-operator`，然后换装组合包并重启。不要同时注册两个 `workspace` 或两个 `world_operator`。涉及多实例共用扩展目录时，先协调各实例停机。
- 回退时使用原独立包和保存的配置。所有 `workspace` 存储路径沿用原值。动态规则沿用数据目录中的 `dynamic-operator-rules.json` 或用户指定的 `rulesPath`。构建脚本不会修改实例、配置、密钥或记忆。

## 配置

新装合包默认包含算子。迁移旧单工作区时转换器会显式写入 `operator.enabled=false`，保留已有的六个工具。要查找可能遮掉新说明的旧覆盖，可加 `--deployment <部署目录> --bot <Bot 包目录>`。命中时仅在标准错误中列出组件及来源层。宿主先读取部署，其次是 Bot 包，最后才使用 World 自带模板。

原 `worlds.workspace` 的根目录、权限与其他选项保持原位。把原 `worlds.world-operator` 的配置原样放入 `worlds.workspace.operator`。仓库提供 `node scripts/merge-workspace-config.mjs < config-copy.json > merged-copy.json` 生成独立副本。输入为已经备份的完整 JSON 配置，输出可能包含原配置里的敏感值，留在本机。两个已有配置不一致时脚本会停止。原有自定义提示仍受宿主覆盖规则影响，原算子提示需要在统一提示编辑器中核对。

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "root": "./work",
      "allowExecute": false,
      "operator": { "enabled": true, "registryPath": "./operators.json" }
    }
  }
}
```

在默认配置下，组合包启用后提供宿主进程权限范围内的读写和命令执行能力，`root` 是默认目录。权限开关决定公开的工作区工具。扩展可运行本机代码，子进程隔离不提供系统级沙箱，安装和注册前应确认来源可信。

设置 `operator.enabled: false` 可仅保留工作区。若仅需算子，可设 `permissions: []` 并启用 `operator`。`catalog` 可查注册项与参考卡，带卡片 ID 可查看具体经验。`exec` 结束时释放当次引用，其他引用可能仍在使用同一实例。子工具回执中的排队、失败和接收状态会保留。

## English

Build from the source repository using `node scripts/pack-workspace.mjs ./build/workspace-operator`. Link the generated package directory in Cortico or install its local archive in an initialized extensions workspace. The profile owns the existing `workspace` ID and `world_operator` tool. Back up the configuration and remove both standalone packages before installing this variant. Keep workspace settings in place and move the old `worlds.world-operator` section to `worlds.workspace.operator`. Restart and enable `workspace`. Peer reporting stays independent. Host tools and registered extensions run with the host account's privileges.

Licensed under AGPL-3.0-only or LicenseRef-rtmhjx-Commercial. The license texts are included with the package.

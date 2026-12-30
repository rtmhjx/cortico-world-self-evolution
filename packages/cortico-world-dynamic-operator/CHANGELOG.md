# Changelog

## 4.1.0 · Step 4

- 保留独立安装和原配置。与工作区内置版共享算子实现，阻止嵌套工作区或加载桥导致的重复注册。

## 4.0.0 · Step 4

- 将动态目录和参考卡分开，增加按 ID 查卡。子工具失败与异步状态跨调用保留。修正同一宿主保留工具句柄重启后仍指向已释放管理器的问题。

## 0.2.0

- 新增 Cortico WebUI 图形化面板（`dist/webui.js` + `dist/webui.css`）：
  - 「规矩与池化」（`rules`）：可视化设置全局默认空闲卸载时长、常驻 System 保护名单、本机已安装 World 三态分层（留在 System / 动态按需池 / 未纳管）与自定义模块入口。
  - 「实时挂载」（`runtime`）：实时查看活跃挂载子进程、剩余空闲倒计时、引用与调用次数，支持一键测试挂载、手动卸载与清理到期实例。
- 新增零依赖的 `npm run build:webui` 和 `npm run check:webui`，打包前自动校验 `webui/` 与 `dist/` 逐字节一致。
- 支持每个动态 World 独立的空闲超时 `ttlMs`（优先级：单次调用 `opts.ttlMs` > 条目独立 `ttlMs` > 全局 `defaultTtlMs`）。
- 新增规则持久化与零重启热重读（`src/rules-store.mjs`）：默认原子落盘至 `dataDir/dynamic-operator-rules.json`，面板修改或磁盘文件更新后无需重启 Cortico 即自动差量同步。
- 新增本机已安装 World 自动扫描器（`src/discovery.mjs`）：自动识别宿主 `extensions/` 下已安装的 API 6 World 扩展、工具清单与提示词文件，零修改宿主配置文件。

## 0.1.1

- 初始公开版本：实现 Cortico World API 6 单入口 `world_operator`（`catalog` / `mount` / `call` / `exec` / `unmount` / `status`）。
- 支持 JSON-RPC 2.0 子进程沙箱隔离（`ipc` / `stdio`）、跨平台进程树回收、在途调用保护与提前租约撤销。
- 内置 6 张蒸馏经验卡（Experience Cards）与三段式字符预算挂载回执，保持顶层 `tools[]` 与 `system[0]` 稳定。

# 社区曝光申请草稿（对齐 `Pal-AI-Lab/Cortico` `showcase.yml`）

> 对应 GitHub Issue 模板：`.github/ISSUE_TEMPLATE/showcase.yml`（Labels: `showcase`）

---

### Project name / 作品名称

`超级智能体？ / Super Agent?（cortico-world-self-evolution v2.6.0）`

### Link / 链接

- GitHub: https://github.com/rtmhjx/cortico-world-self-evolution
- npm: https://www.npmjs.com/package/cortico-world-self-evolution

### How to credit you / 署名

`@rtmhjx`

### What it is and how to use it / 是什么、怎么装、怎么用

**超级智能体？ / Super Agent?**（`cortico-world-self-evolution` v2.6.0，World API 6，Linux & Windows，Node.js 24+，AGPL-3.0-or-later）是面向 Cortico / Coopanion 的零第三方依赖工作区与 OS 沙箱底座 World，同时内置零依赖标准 MCP stdio Server（`cortico-wse mcp`），可直接跨宿主接入 AstrBot v4.30+ 等支持 stdio MCP 的客户端。刻意在展示名加上问号，用轻松的克制替代大而无当的口号——给你一套默认安全起步、权限清晰、沙箱与人工闸门都在明面上的底座。

默认以安全模式起步：支持 `read-only`（MCP）与默认 `workspace-write`（默认根 `<dataDir>/workspace`），默认仅开放 `workspace_read` / `workspace_write` / `workspace_edit` 3 个文件工具，开启部署与 Memory 读写护栏，并在受限模式、沙箱 `lane-runner` 与宿主 `ApplyGate` 三处统一拒绝多硬链接文件（`WORKSPACE_HARDLINK_DENIED`）；公开包在构建期锁定 `MAX_PROFILE = 'public'`，禁止通过工作区配置或环境变量提权。按需在 WebUI 手动开启 `allowExecute` 后解锁 `workspace_run` / `workspace_job`（SQLite 锁持久化后台作业与 `workspace.job` 完工唤醒），开启 `allowSubagent` 后可派发 Git worktree 或零凭据轻量 OS 沙箱支线（Podman / Docker / `bwrap` / `wsl-bwrap`），并支持可选本地沉淀技能（`allowSkills` + `requireSkillApproval` 双文件 SHA-256 审批，零新增工具）。

v2.6.0 重点补齐：
- **展示名统一与 100% 向后兼容**：对外展示名统一为「超级智能体？」（中文）/ `Super Agent?`（英文）；底层 npm 包名 `cortico-world-self-evolution`、CLI `cortico-wse` 与 World id `workspace` 保持不变，老用户从 v2.5.0 平滑升级零破坏。
- **零依赖 MCP stdio Server（`cortico-wse mcp`）与 AstrBot 跨宿主适配**：原生支持 JSON-RPC 2.0（NDJSON / `Content-Length` 帧）、`--subagent --sandbox-only`、`--max-wait-ms` 同步等待钳制（默认 `25000ms` 配合结构化轮询提示适配客户端超时）、绝不向模型暴露 `lane apply`；配套极薄管理员伴生插件 `astrbot_plugin_self_evolution_bridge` 提供 `/wse status|register|lanes|inspect|approve|discard`。
- **`bwrap` / `wsl-bwrap` 内置 `rlimit` 限额与 AppArmor 适配**：无 `systemd-run` cgroups 时自动经 `prlimit`（或纯 POSIX `ulimit` 回退）施加 `RLIMIT_CORE=0` / `CPU` / `FSIZE` / `NOFILE` / `NPROC` 硬限额并将实测状态写入 `evidence.json`；Linux AppArmor 限制 userns 的宿主可通过带外 `CORTICO_WSE_BWRAP_PATH` 指定获准的 `bwrap` 绝对路径。
- **诚实平台边界**：Windows 沙箱支线当前通过 `wsl-bwrap` 或 Podman / Docker 提供强隔离，原生 Windows AppContainer 留待后续版本；宿主机无可用强沙箱时默认报错拒启（`WORKSPACE_SANDBOX_UNAVAILABLE`），不会静默降级为弱隔离。

**安装与启用**：
- Cortico / Coopanion：在扩展市场搜索 `超级智能体？` / `Super Agent?` 或 `cortico-world-self-evolution`（或执行 `pnpm add cortico-world-self-evolution`），在 WebUI「World → 超级智能体？」启用 `worlds.workspace`。
- AstrBot / 其他 MCP 宿主：通过 `npx -y cortico-world-self-evolution mcp --root <dir> --data-dir <dir> --profile public --mode workspace-write --max-wait-ms 25000` 直连，或在 AstrBot 挂载伴生插件后由管理员执行 `/wse register`。

### Where / 想上哪个

`Either / 都行`

### Screenshots or video (optional) / 截图或视频(选填)

<!-- 提交 Issue 时可按需拖入以下脱敏素材（非必填）：
1. 扩展市场搜索「超级智能体？ / Super Agent?」卡片及 WebUI 声明式配置页截图
2. `cortico-wse sandbox probe` 与 `bwrap` 沙箱支线 `lane inspect`（含 `rlimit` 与 `bundleHash`）/ `lane apply` 终端实录
3. AstrBot 接入 `cortico-wse mcp` 与 `/wse status`、`/wse inspect`、`/wse approve` 脱敏实录
4. Linux `node --test` 回归测试输出
-->

### Permission / 授权

- [x] Pal AI may crop, edit and repost the material above. / 同意 Pal AI 剪辑、转载上面的素材。

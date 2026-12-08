# 社区曝光申请草稿（对齐 `Pal-AI-Lab/Cortico` `showcase.yml`）

> 对应 GitHub Issue 模板：`.github/ISSUE_TEMPLATE/showcase.yml`（Labels: `showcase`）

---

### Project name / 作品名称

`自我进化 / Self Evolution（cortico-world-self-evolution v2.5.0）`

### Link / 链接

- GitHub: https://github.com/rtmhjx/cortico-world-self-evolution
- npm: https://www.npmjs.com/package/cortico-world-self-evolution

### How to credit you / 署名

`@rtmhjx`

### What it is and how to use it / 是什么、怎么装、怎么用

**收起多余的零碎扩展，把注意力还给模型。** 让 Cortico / Coopanion 桌宠真正长出手脚、走向 Super Agent 的纯零依赖自我进化底座 World（Node.js 24+，AGPL-3.0-or-later，兼容 Linux 与 Windows）：默认以独立工作区（`workspace-write` + `<dataDir>/workspace`）和部署/Memory 读写护栏安全起步，内置编译期双 Profile 策略内核与敏感日志脱敏，开箱暴露 3 个工作区受限文件工具（`workspace_read` / `workspace_write` / `workspace_edit`）及防呆 `SKILL.md`；在 WebUI 按需手动开启 `allowExecute` 后解锁 `workspace_run` / `workspace_job`（SQLite 锁持久化异步后台作业与 `workspace.job` 完工唤醒），再开启 `allowSubagent` 可在独立 Git worktree 或零凭据分层 OS 沙箱支线（Podman / Docker / bwrap / WSL2 + 纯人工 `bundleHash` Apply Gate）中异步派发任务，同时支持可选本地沉淀技能（`allowSkills` + `requireSkillApproval` 双文件 SHA-256 审批，零新增工具）。

在扩展市场搜索 `cortico-world-self-evolution`（「自我进化」）或执行 `pnpm add cortico-world-self-evolution` 安装，在 WebUI「World → 自我进化」或 `config.json` 启用 `worlds.workspace` 即可使用。

### Where / 想上哪个

`Either / 都行`

### Screenshots or video (optional) / 截图或视频(选填)

<!-- 提交 Issue 时可按需拖入以下脱敏素材（非必填）：
1. 扩展市场搜索「自我进化 / Self Evolution」卡片及 WebUI 声明式配置页截图
2. 主对话通过 workspace_run(waitMs: 0) 与 workspace.job 完工唤醒的后台任务实录截图
3. 开启 workspace_subagent 后在独立 Git worktree 派发编码任务、回读交接摘要并清理的实录截图
4. Linux 与 Windows 双平台 node --test 全绿截图
-->

### Permission / 授权

- [x] Pal AI may crop, edit and repost the material above. / 同意 Pal AI 剪辑、转载上面的素材。

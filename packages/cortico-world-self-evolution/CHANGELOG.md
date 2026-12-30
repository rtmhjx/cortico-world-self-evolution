# Changelog

## 4.1.0 · Step 4

- 工作区 npm 包可显式开启内置按需算子。保持六工具默认值和原权限，兼容独立版与离线组合迁移。

- 启用执行权限后，脚本、常驻会话、整批步骤和搜索均遵守 `defaultWaitSec` 前台上限。请求更长等待时，后台回执会注明实际限制。作业硬超时与后续 `workspace_job` 等待保持独立。感谢 [HorizonCloudy 的场景反馈](https://github.com/rtmhjx/cortico-world-self-evolution/pull/1)。

## 4.0.0 · Step 4

- 按宿主授权和配置生成简短的能力说明与工具参数。移除模型名称推测和强制动作顺序。`workspace.job` 增加进程生命周期与退出结果。修正默认硬超时说明。

## 3.5.6-rc.0

- **范围尾锚点失配诊断与报错细化**：`workspace_edit` 在范围尾锚点失配预览中保留完整行哈希锚点，并明确编辑与等待作业的报错提示（`e75f706`）。
- **嵌套忽略规则与发包清单校验**：遵循嵌套忽略规则并校验发布清单一致性（`806aa43`）。
- **双授权与 CLA 切换**：自 `3.5.6-rc.0` 起新增部分采用 `AGPL-3.0-only OR LicenseRef-rtmhjx-Commercial` 双授权并附带贡献者 CLA；`3.5.5` 及更早版本保留原 MIT 许可（`4572cf6`）。
- **竞态修复与发包门禁**：修复 `jobs.mjs` dispose 竞态（`2c51f7a`）。

## 3.5.5

- **传输层伪造/损坏 URL 占位符拦截守卫**：新增 `src/io/wire-rewrite-guard.mjs`（零依赖检测占位哨兵、Google 搜索包裹与拼接改写，支持 `allowSelfRef` 自引边界抑制），并整合 `src/io/transport-guard.mjs` 的 `assertRunInputClean` / `assertWriteInputClean` / `assertEditInputClean` 去重检测。`workspace_run` 的 `script` / `steps[].script` 与代码/配置类扩展名写入前 fail-fast（`WORKSPACE_INPUT_REWRITTEN`，不启子进程、不落盘）；配置项 `invalidUrlGuard`（默认 `true`）可关闭该守卫；文档类扩展名放行。补齐 `test/io/wire-rewrite-guard.test.mjs`。
- **`workspace_job` tail 的空输出提示**：作业仍在运行且日志为 `0B` 时，`tail` 回执追加一行提示，建议改用 `workspace_job(action="wait", id=...)` 等待完成，而非反复轮询 `tail`；作业终态或已有输出时回执与旧版一致。
- **`wse changed` 自动探测宿主 `stateDir`**：未传 `--state-dir` 时新增 `--config <path>`、`./wse-state`、`$CORTICO_HOME` 以及从当前目录向上最多 5 层只读探测 `config.json` / `home/companion/config.json` 中 `worlds.workspace.stateDir`（兼容 UTF-8 BOM），并在空结果首行或非空 stderr 回显实际 `stateDir` 与来源。
- **`workspace_run` 后台作业生命周期提示**：同步更新 `src/specs.mjs`、`ENV_PROMPT.md`、`describe.json`、`README.md` 与 `skills/workspace/SKILL.md`，明示 Windows/macOS 后台与常驻 job 会随主实例退出而结束，独立守护进程应使用 Linux `systemd` 或 Windows 计划任务（`schtasks`）。
- **旧 2.x 配置项说明（`allowSkills` / `allowSubagent`）**：在 `src/config.mjs` 与 `README.md` 明确 `allowSkills` 仅保留于 `V2_KEYS` 用于一次性迁移提示、`allowSubagent` 已在 3.x 移除；并说明 `WARN core.persona: workspace 提交失败`（`git add -A`）归属 Cortico 宿主而非本插件包。

## 3.5.4

- **默认原则「重工程优先找现成 World」**: `skills/full-stack-setup/SKILL.md` 新增 0.5 节——先去 Cortico 扩展市场（`Pal-AI-Lab/cortico-extensions` 的 `catalog.json`，含 `schema` / `sticky` / `packages`）或 npm 搜现成 World，看能力覆盖 / 风险标签 / 维护状态，能用就用 `cortico-world-hot-change` 热挂载或拆解复用，别急着手搓；`skills/workspace/SKILL.md` 第 5 节与 README 组件关系、Highlights 同步。
- **ENV_PROMPT.md 一行薄提醒**: 加「重工程先查扩展市场或 npm 找现成 World 拆解热挂」（渲染后仍 ≤400 字符）；`node scripts/describe.mjs` 已同步 `describe.json`。
- **单测**: `test/skills-full-stack-setup.test.mjs` 新增 3.5.4 断言（扩展市场 / `catalog.json` / `sticky` / npm / 热挂载或拆解复用 / README 与 CHANGELOG 版本），`test/tools/world.test.mjs` 校验 ENV_PROMPT 新提醒。

## 3.5.3

- **上游传输改写前置守卫 (`WORKSPACE_INPUT_REWRITTEN`)**: 模型中转会静默把工具入参里的 URL 形态子串改写成占位哨兵，执行即 SyntaxError 或把损坏文本写进源码。新增 `src/io/transport-guard.mjs`：`workspace_run` 的 `script`/`steps[].script` 与 `workspace_write`/`workspace_edit` 的代码配置类扩展名（`.js/.mjs/.cjs/.ts/.mts/.cts/.py/.sh/.bash/.ps1/.json/.yaml/.yml/.toml`）写入前预检，命中即 fail-fast（不启子进程、不落盘），提示拆分 URL 拼接后重试；`.md/.txt/.log` 等文档类放行；配置项 `invalidUrlGuard`（默认 `true`）可关闭。

- **完全体配齐指南 (`skills/full-stack-setup/SKILL.md`)**: 新增按需冷技能，面向已挂载单包 `cortico-world-self-evolution` 的 bot，按步配齐 Step 1–3 六包全家桶（`cortico-world-peer-stream` / `cortico-world-hot-change` / `cortico-self-mem` / `cortico-self-evo` / `cortico-swarm-cli` + `runtime-patches/`），附跨平台装配自检、中/弱模型（DeepSeek / MiniMax / Qwen / 本地模型）适配清单与高频排障速查；`skills/workspace/SKILL.md` 与 README「组件关系」各加一句入口，零常驻 token 膨胀。

## 3.5.2

- **Windows 便携版 `pwsh.exe` 空回执修复**: `src/io/proc.mjs` 的 Windows `detached` 判定此前只豁免 `powershell.exe`，漏掉了 PowerShell 7+ 的 `pwsh.exe`（含带路径/大小写形式），导致 `workspace_run` 在便携版 `pwsh.exe` 下返回 `exit=0 / 0B`。新增 `isWindowsPowerShellBin()` / `shouldDetach()`，`powershell` 与 `pwsh` 一律不走 `detached: true`。
- **`workspace_run` `command` 空白守卫**: `command` 含空白且 `args` 为空（把整条 shell 行塞进 `command`）时抛 `TypeError`，提示改用 `script` 或拆成 `command` + `args`。
- **README 排障三节**: 补齐 World ID 撞名（与 super-agent 二选一）、`workspace_run` 30 分钟默认硬超时与常驻服务建议、Windows 副实例（peer-stream）说明；热加载扩展统一称 `cortico-world-hot-change`。

## 3.2–3.5.1（历史记录说明）

- 当前包内 `CHANGELOG.md` 未归档 `3.2.x`–`3.5.1` 历史发布明细；待上游仓库维护者按真实发布记录补齐。

## 3.1.1

- **Tool Surface Anti-Collision & Prefix Thinning**: Clarified host-file boundaries (`not memory notes`) and anti-Shell-Gravity guidance across `ENV_PROMPT.md`, `src/specs.mjs`, and `describe.json`, while reducing overall prompt/tool schema footprint.
- **Ergonomic `workspace_edit` `at` + `old` Handling**:
  - Kept flat `edits.items.properties` (`at`, `old`, `new` without `oneOf`/`anyOf`) and added concise field descriptions (`omit if using old` / `omit if using at`), removing `minLength: 1` from `at`/`old` so blank strings do not force dummy placeholders.
  - Treated empty or whitespace-only `at`/`old` values as omitted (still throws `requires at or old` when both are absent or blank).
  - Upgraded `at` (`N:hh` or `N:hh-M:hh`) + non-empty `old` to validate/relocate the anchor bounds first and then run the 3-level matcher (`literal` / `line` / `normalizedIndent`) inside that anchored window; mismatches emit `WORKSPACE_EDIT_NOT_FOUND` with fresh `N:hh|` anchors for the window.
  - Rejected `N:hh+` + `old` and non-blank invalid `at` + `old` (e.g., `"unused"`) with actionable guidance to omit `at` or `old` instead of `cannot combine at with old`.
